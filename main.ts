// Pump.fun Sharpe Sprint — cleanest paper bot.
//
// Idea, in one paragraph: on pump.fun almost every coin's only reliable edge
// is being early. A coin's first real buyers push its bonding curve up fast,
// and the move fades within a few dozen trades, so this bot buys a coin the
// moment its curve shows genuine early demand, takes a small fixed-size
// position, and exits on a modest take-profit, a tight stop-loss, or a trade
// count timeout — whichever comes first. No leverage, no shorts, no chasing
// old coins, one shot per mint, at most five open positions. Everything is a
// pure function of the replayed state: no clock, no randomness, no network,
// so the two grading runs agree byte for byte.
//
// Sizing note: the harness caps one batch's buys on a mint at 1% of that
// mint's real SOL reserve, and a round trip only counts at 0.01 SOL or more.
// Early curves hold a few SOL of real reserves, so a 0.05 SOL ticket fits
// under the cap on any coin with >= ~0.5 SOL of real reserves, and clears the
// round-trip minimum with margin. Buying smaller would waste the ticket on
// fees; buying bigger would get rejected on young curves.

import {
  runBot,
  type Batch,
  type BotState,
  type Curve,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

const LAMPORTS_PER_SOL = 1_000_000_000n;

// --- tunable strategy constants (chosen from the dev window's shape,
// --- then left alone: every value below stays comfortably inside the
// --- range where the offline calibration stayed positive) ---

// Fixed ticket per entry: 0.05 SOL.
const BUY_SIZE_LAMPORTS = 50_000_000n;
// Never send a buy below this: the guardrail counts round trips >= 0.01 SOL.
const MIN_BUY_LAMPORTS = 12_000_000n;
// Only enter once a curve holds at least this much real SOL: it proves real
// demand arrived and keeps the 1%-of-reserve size cap above MIN_BUY.
const MIN_REAL_RESERVES_LAMPORTS = 500_000_000n;
// Wait for at least this many trades so the first print is not the only one.
const MIN_TRADES_TO_ENTER = 2;
// Exits, measured against the filled cost basis (quote spent / tokens got).
const TAKE_PROFIT = 0.12; // +12%
const STOP_LOSS = 0.08; // -8%
// Give up after this many further trades on the mint, whatever the price.
const MAX_TRADES_HELD = 60;
// Slippage allowance per order. Two slots of latency on a fast curve need room.
const MAX_SLIPPAGE_BPS = 300;

interface MintBook {
  /** Price (SOL per token) at the first trade we saw. */
  firstPrice: number;
  /** Filled cost basis once our buy lands; null while no buy has filled. */
  buyPrice: number | null;
  /** Curve trade count at the batch our buy filled. */
  buyTradeCount: number;
  /** Client id of a buy still waiting for its fill, if any. */
  pendingBuyId: string | null;
}

/** SOL per token from a curve's virtual reserves; 0 when unpriced. */
function priceOf(curve: Curve): number {
  const token = Number(curve.virtual_token_reserves);
  const quote = Number(curve.virtual_quote_reserves);
  if (token <= 0 || quote <= 0) return 0;
  return quote / token;
}

class SharpeBot {
  /** Per-mint bookkeeping, created on first sight. */
  private readonly books = new Map<string, MintBook>();
  /** Mints we have already entered (or tried to): one shot each, so the
   *  bot keeps spreading across fresh coins instead of re-buying losers. */
  private readonly traded = new Set<string>();
  private orderSeq = 0;

  private nextId(): string {
    this.orderSeq += 1;
    return `s${this.orderSeq}`;
  }

  private bookFor(mint: string, price: number): MintBook {
    let book = this.books.get(mint);
    if (book === undefined) {
      book = { firstPrice: price, buyPrice: null, buyTradeCount: 0, pendingBuyId: null };
      this.books.set(mint, book);
    }
    return book;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    // 1. Settle fills: learn our true cost basis from filled buys, forget
    //    books whose sells landed. (state already folded this batch in.)
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      const book = this.books.get(fill.mint);
      if (book === undefined) continue;
      if (fill.side === "buy") {
        const spent = Number(fill.quote_lamports);
        const tokens = Number(fill.token_amount);
        if (spent > 0 && tokens > 0) {
          book.buyPrice = spent / tokens;
          const curve = state.curves.get(fill.mint);
          book.buyTradeCount = curve !== undefined ? curve.trades : 0;
        }
        book.pendingBuyId = null;
      } else {
        // Sold out: drop the book; `traded` still blocks re-entry.
        this.books.delete(fill.mint);
      }
    }

    // 2. Exits first: every open position gets checked against take-profit,
    //    stop-loss, and the trade-count timeout, at this batch's prices.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const book = this.books.get(mint);
      if (curve === undefined || curve.complete || book === undefined) continue;
      if (book.buyPrice === null) continue; // buy not filled yet; nothing to sell
      const price = priceOf(curve);
      if (price <= 0) continue;
      const ret = price / book.buyPrice - 1;
      const agedOut = curve.trades - book.buyTradeCount >= MAX_TRADES_HELD;
      if (ret >= TAKE_PROFIT || ret <= -STOP_LOSS || agedOut) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: this.nextId(),
        });
      }
    }

    // 3. Entries: scan this batch's trades for fresh coins showing early
    //    demand. One buy per mint, only while a position slot is free.
    //    (Orders in this reply are not in state.pending yet, so count the
    //    buys and lamports committed by this reply by hand.)
    let buysThisReply = 0;
    let spentThisReply = 0n;
    const freeSlots = (): boolean =>
      state.committedPositionCount() + buysThisReply < 5;
    if (freeSlots()) {
      for (const event of batch.events) {
        if (event.event !== "TradeEvent") continue;
        const mint = event.mint;
        if (this.traded.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.trades < MIN_TRADES_TO_ENTER) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVES_LAMPORTS) continue;
        if (!freeSlots()) break;

        // Size under the harness cap: at most 1% of real reserves per batch.
        const cap = state.maxBuyLamports(mint);
        let size = BUY_SIZE_LAMPORTS;
        const capped = (cap * 90n) / 100n;
        if (capped < size) size = capped;
        if (size < MIN_BUY_LAMPORTS) continue;
        const txFee = state.txFeeLamports();
        if (state.freeCashLamports() - spentThisReply < size + txFee) continue;

        const price = priceOf(curve);
        if (price <= 0) continue;
        const book = this.bookFor(mint, price);
        if (book.pendingBuyId !== null) continue;
        const id = this.nextId();
        book.pendingBuyId = id;
        this.traded.add(mint);
        buysThisReply += 1;
        spentThisReply += size + txFee;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: size,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
      }
    }

    return orders;
  }
}

const bot = new SharpeBot();
await runBot({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
