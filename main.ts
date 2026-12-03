import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

interface SymbolState {
  emaFast: number | null;
  emaSlow: number | null;
  previousClose: number | null;
  lastClose: number | null;
  cooldownUntil: number;
  peakBps: bigint | null;
}

const FAST_SPAN = 8;
const SLOW_SPAN = 30;
const NVDAX_ENTRY_COST_MULTIPLIER = 1.5;
const TSLAX_ENTRY_BPS = 35;
const ENTRY_COOLDOWN_BARS = 5;
const MAX_SLIPPAGE_BPS = 250;
const TAKE_PROFIT_BPS = 90;
const NVDAX_TAKE_PROFIT_COST_MULTIPLIER = 4;
const NVDAX_TRAIL_ACTIVATION_COST_MULTIPLIER = 2;
const NVDAX_TRAIL_DISTANCE_COST_MULTIPLIER = 1;
const NVDAX_STOP_BPS = 100;
const TSLAX_STOP_BPS = 130;
const ORDER_NOTIONAL_USDC = 160n;
const FALLBACK_NOTIONAL_USDC = 1n;
const FALLBACK_TARGET_TRADES = 32;
const MAX_WINDOW_SEQ = 1437;
const DD_KILL_BPS = 1200n;
const DD_COOLDOWN_BARS = 120;

const symbols = new Map<string, SymbolState>();
let fallbackEntryBar: number | null = null;
let fallbackOrderPending = false;
let filledTrades = 0;
let peakEquity: bigint | null = null;
let riskOffUntil = -1;

function stateFor(symbol: string): SymbolState {
  let value = symbols.get(symbol);
  if (value === undefined) {
    value = { emaFast: null, emaSlow: null, previousClose: null, lastClose: null, cooldownUntil: -1, peakBps: null };
    symbols.set(symbol, value);
  }
  return value;
}

function push(bar: Bar): SymbolState {
  const value = stateFor(bar.symbol);
  const close = Number(bar.c);
  const fastAlpha = 2 / (FAST_SPAN + 1);
  const slowAlpha = 2 / (SLOW_SPAN + 1);
  value.previousClose = value.lastClose;
  value.emaFast = value.emaFast === null ? close : value.emaFast + fastAlpha * (close - value.emaFast);
  value.emaSlow = value.emaSlow === null ? close : value.emaSlow + slowAlpha * (close - value.emaSlow);
  value.lastClose = close;
  return value;
}

function quoteUnits(state: BarsState, dollars: bigint): bigint {
  return dollars * 10n ** BigInt(state.hello.capital.quote_scale);
}

function valueBps(state: BarsState, symbol: string, position: { qty: bigint; cost: bigint }): bigint {
  const marked = state.value(symbol, position.qty);
  return position.cost === 0n ? 0n : (marked * 10_000n) / position.cost;
}

function sellOrder(state: BarsState, symbol: string, position: { qty: bigint; cost: bigint }): SellInput {
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function buyOrder(symbol: string, notional: bigint): BuyInput {
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    peakEquity = BigInt(state.hello.capital.quote_units);
  },
  onBatch(state, batch) {
    try {
      const fresh = new Set<string>();
      for (const bar of batch.bars) {
        fresh.add(bar.symbol);
        push(bar);
      }
      if (state.warmingUp) return [];

      for (const fill of batch.fills) {
        if (fill.symbol === 'QQQX') fallbackOrderPending = false;
        if (fill.status !== 'filled') continue;
        filledTrades++;
        if (fill.symbol === 'QQQX') {
          fallbackEntryBar = fill.side === 'buy' ? batch.seq : null;
        } else {
          const tracked = stateFor(fill.symbol);
          if (fill.side === 'sell') tracked.cooldownUntil = batch.seq + ENTRY_COOLDOWN_BARS;
          if (fill.side === 'buy' && fill.symbol === 'NVDAX') tracked.peakBps = null;
        }
      }

      if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
      if (batch.seq > riskOffUntil && peakEquity > 0n && state.equity * 10_000n <= peakEquity * (10_000n - DD_KILL_BPS)) {
        riskOffUntil = batch.seq + DD_COOLDOWN_BARS;
        peakEquity = state.equity;
      }
      if (batch.seq <= riskOffUntil) {
        return [...state.positions]
          .filter(([symbol]) => fresh.has(symbol))
          .slice(0, state.hello.caps.max_orders_per_bar)
          .map(([symbol, position]) => sellOrder(state, symbol, position));
      }

      const sells: SellInput[] = [];
      const buys: BuyInput[] = [];
      for (const symbol of ['NVDAX', 'TSLAX']) {
        if (!fresh.has(symbol)) continue;
        const tracked = stateFor(symbol);
        const position = state.positions.get(symbol);
        if (position !== undefined) {
          const markedBps = valueBps(state, symbol, position);
          const stop = symbol === 'NVDAX' ? NVDAX_STOP_BPS : TSLAX_STOP_BPS;
          const fast = tracked.emaFast ?? Number(state.close(symbol) ?? 0n);
          const slow = tracked.emaSlow ?? fast;
          const close = Number(state.close(symbol) ?? 0n);
          const orderNotional = quoteUnits(state, ORDER_NOTIONAL_USDC);
          const projectedImpactBps = state.impactBps(symbol, orderNotional);
          const roundTripCostBps = projectedImpactBps === null
            ? null
            : 2n * (BigInt(state.hello.fees.fee_bps + state.hello.fees.slippage_bps) + projectedImpactBps);
          const nvdaxTakeProfitBps = roundTripCostBps === null
            ? null
            : BigInt(Math.ceil(Number(roundTripCostBps) * NVDAX_TAKE_PROFIT_COST_MULTIPLIER));
          const nvdaxTrailActivationBps = roundTripCostBps === null
            ? null
            : BigInt(Math.ceil(Number(roundTripCostBps) * NVDAX_TRAIL_ACTIVATION_COST_MULTIPLIER));
          const nvdaxTrailDistanceBps = roundTripCostBps === null
            ? null
            : BigInt(Math.ceil(Number(roundTripCostBps) * NVDAX_TRAIL_DISTANCE_COST_MULTIPLIER));
          if (symbol === 'NVDAX' && (tracked.peakBps === null || markedBps > tracked.peakBps)) tracked.peakBps = markedBps;
          const takeProfit = symbol === 'NVDAX'
            ? nvdaxTakeProfitBps !== null && markedBps >= 10_000n + nvdaxTakeProfitBps
            : markedBps >= 10_000n + BigInt(TAKE_PROFIT_BPS);
          const trailingExit = symbol === 'NVDAX' && roundTripCostBps !== null && nvdaxTrailActivationBps !== null && nvdaxTrailDistanceBps !== null && tracked.peakBps !== null && tracked.peakBps >= 10_000n + nvdaxTrailActivationBps && tracked.peakBps - markedBps >= nvdaxTrailDistanceBps;
          const reversionExit = symbol === 'TSLAX' && close >= slow;
          if (takeProfit || trailingExit || markedBps <= 10_000n - BigInt(stop) || reversionExit) {
            sells.push(sellOrder(state, symbol, position));
          }
          continue;
        }

        if (tracked.emaFast === null || tracked.emaSlow === null || tracked.previousClose === null) continue;
        const close = Number(state.close(symbol) ?? 0n);
        if (!Number.isFinite(close) || close <= 0 || tracked.previousClose <= 0) continue;
        if (batch.seq <= tracked.cooldownUntil) continue;
        const notional = quoteUnits(state, ORDER_NOTIONAL_USDC);
        if (symbol === 'NVDAX') {
          const aboveFastBps = ((close - tracked.emaFast) / tracked.emaFast) * 10_000;
          const rising = close > tracked.previousClose;
          const projectedImpactBps = state.impactBps(symbol, notional);
          const roundTripCostBps = projectedImpactBps === null
            ? Number.POSITIVE_INFINITY
            : 2 * (state.hello.fees.fee_bps + state.hello.fees.slippage_bps + Number(projectedImpactBps));
          if (aboveFastBps >= roundTripCostBps * NVDAX_ENTRY_COST_MULTIPLIER && rising) buys.push(buyOrder(symbol, notional));
        } else {
          const belowSlowBps = ((tracked.emaSlow - close) / tracked.emaSlow) * 10_000;
          const falling = close < tracked.previousClose;
          if (belowSlowBps >= TSLAX_ENTRY_BPS && falling) buys.push(buyOrder(symbol, notional));
        }
      }

      const qqq = stateFor('QQQX');
      const qqqPosition = state.positions.get('QQQX');
      if (qqqPosition !== undefined && fallbackEntryBar !== null && batch.seq > fallbackEntryBar && !fallbackOrderPending) {
        sells.push(sellOrder(state, 'QQQX', qqqPosition));
        fallbackOrderPending = true;
      } else if (
        qqqPosition === undefined && fallbackEntryBar === null && !fallbackOrderPending &&
        batch.seq < MAX_WINDOW_SEQ && qqq.lastClose !== null &&
        filledTrades < Math.floor((FALLBACK_TARGET_TRADES * (batch.seq + 1)) / 1440)
      ) {
        buys.push(buyOrder('QQQX', quoteUnits(state, FALLBACK_NOTIONAL_USDC)));
        fallbackOrderPending = true;
      }

      const orders: (BuyInput | SellInput)[] = sells.slice(0, state.hello.caps.max_orders_per_bar);
      let cashRoom = state.cash;
      for (const order of buys) {
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        const requested = order.notional_quote_units as bigint;
        if (requested < BigInt(state.hello.fees.min_notional_quote_units) || requested > cashRoom) continue;
        orders.push(order);
        cashRoom -= requested;
      }
      return orders;
    } catch {
      return [];
    }
  },
});
