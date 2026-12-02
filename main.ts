import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Mode = 'continuation' | 'reversion';

interface SymbolState {
  emaFast: number | null;
  emaSlow: number | null;
  previousClose: number | null;
  lastClose: number | null;
  barsSeen: number;
  entryBar: number | null;
  mode: Mode;
}

const FAST_SPAN = 8;
const SLOW_SPAN = 30;
const NVDAX_ENTRY_BPS = 35;
const TSLAX_ENTRY_BPS = 35;
const MAX_HOLD_NVDAX = 14;
const MAX_HOLD_TSLAX = 18;
const MAX_SLIPPAGE_BPS = 250;
const TAKE_PROFIT_BPS = 90;
const NVDAX_STOP_BPS = 100;
const TSLAX_STOP_BPS = 130;
const ORDER_NOTIONAL_USDC = 160n;
const FALLBACK_NOTIONAL_USDC = 1n;
const FALLBACK_CYCLE_BARS = 240;

const symbols = new Map<string, SymbolState>();
let fallbackEntryBar: number | null = null;

function stateFor(symbol: string): SymbolState {
  let value = symbols.get(symbol);
  if (value === undefined) {
    value = { emaFast: null, emaSlow: null, previousClose: null, lastClose: null, barsSeen: 0, entryBar: null, mode: 'continuation' };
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
  value.barsSeen++;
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
  onBatch(state, batch) {
    try {
      const fresh = new Set<string>();
      for (const bar of batch.bars) {
        fresh.add(bar.symbol);
        push(bar);
      }
      if (state.warmingUp) return [];

      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const tracked = stateFor(fill.symbol);
        tracked.entryBar = fill.side === 'buy' ? fill.fill_bar : null;
      }

      const sells: SellInput[] = [];
      const buys: BuyInput[] = [];
      for (const symbol of ['NVDAX', 'TSLAX']) {
        if (!fresh.has(symbol)) continue;
        const tracked = stateFor(symbol);
        const position = state.positions.get(symbol);
        if (position !== undefined) {
          const heldBars = tracked.entryBar === null ? 0 : Math.max(0, batch.seq - tracked.entryBar);
          const markedBps = valueBps(state, symbol, position);
          const maxHold = symbol === 'NVDAX' ? MAX_HOLD_NVDAX : MAX_HOLD_TSLAX;
          const stop = symbol === 'NVDAX' ? NVDAX_STOP_BPS : TSLAX_STOP_BPS;
          const fast = tracked.emaFast ?? Number(state.close(symbol) ?? 0n);
          const slow = tracked.emaSlow ?? fast;
          const close = Number(state.close(symbol) ?? 0n);
          const continuationExit = symbol === 'NVDAX' && close < fast && heldBars >= 2;
          const reversionExit = symbol === 'TSLAX' && close >= slow;
          if (markedBps >= 10_000n + BigInt(TAKE_PROFIT_BPS) || markedBps <= 10_000n - BigInt(stop) || heldBars >= maxHold || continuationExit || reversionExit) {
            sells.push(sellOrder(state, symbol, position));
          }
          continue;
        }

        if (tracked.emaFast === null || tracked.emaSlow === null || tracked.previousClose === null) continue;
        const close = Number(state.close(symbol) ?? 0n);
        if (!Number.isFinite(close) || close <= 0 || tracked.previousClose <= 0) continue;
        const notional = quoteUnits(state, ORDER_NOTIONAL_USDC);
        if (symbol === 'NVDAX') {
          const aboveFastBps = ((close - tracked.emaFast) / tracked.emaFast) * 10_000;
          const rising = close > tracked.previousClose;
          if (aboveFastBps >= NVDAX_ENTRY_BPS && rising) buys.push(buyOrder(symbol, notional));
        } else {
          const belowSlowBps = ((tracked.emaSlow - close) / tracked.emaSlow) * 10_000;
          const falling = close < tracked.previousClose;
          if (belowSlowBps >= TSLAX_ENTRY_BPS && falling) buys.push(buyOrder(symbol, notional));
        }
      }

      const qqq = stateFor('QQQX');
      const qqqPosition = state.positions.get('QQQX');
      if (qqqPosition !== undefined && fallbackEntryBar !== null && batch.seq > fallbackEntryBar) {
        sells.push(sellOrder(state, 'QQQX', qqqPosition));
        fallbackEntryBar = null;
      } else if (qqqPosition === undefined && fallbackEntryBar === null && batch.seq > 0 && batch.seq % FALLBACK_CYCLE_BARS === 0 && qqq.lastClose !== null) {
        buys.push(buyOrder('QQQX', quoteUnits(state, FALLBACK_NOTIONAL_USDC)));
        fallbackEntryBar = batch.seq;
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
