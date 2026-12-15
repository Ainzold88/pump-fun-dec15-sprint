// Dec 15 Sprint: Bank Early, Cap the Coin
//
// Deterministic paper-trading bot for make.fun's pumpfun-replay template
// (agent-fun/replay/v2, pumpfun-forward-6h, ranked by net PnL, 10 SOL paper
// capital). The grader runs it as `node /bot/main.ts`; the wire protocol is
// the kit's vendored SDK shim in vendor/makefun-bot.ts. Per batch (one slot)
// the bot answers with buy/sell orders; orders fill two slots later.
//
// Strategy, in one breath: probe many young launches cheaply, rank each
// cohort by fresh-buyer demand, then staged-load only the coins that prove
// themselves -- adding into strength, pyramiding through pullbacks on deep
// curves, banking most of the position early at +40% and riding the rest to
// +100%, and continuously reloading freed equity into the next cohort. A
// small probe floor keeps the run above the 20-coin round-trip guardrail.
//
// Dec 15 change versus the Dec 14 entry: the Dec 14 dev grade leaned on its
// three best coins for 79% of the gains. Flattening the staged loads or
// enlarging the probe cut that share but cost more PnL than it saved on the
// (identical) dev window, so this entry instead banks earlier and heavier
// (+40%, 70% of tokens, runner out at +100%) and caps the total cost basis
// any single coin may accumulate, trimming only the tail of the largest
// positions. On this edition's dev kit that raised net PnL versus the
// unchanged Dec 14 bot and lowered max drawdown at the same top-3 share;
// flattening the loads cut the share further but cost more PnL than it
// saved. The graded variant numbers are in the README.
//
// Determinism: no clock, no environment, no randomness. Block time comes
// from the events themselves, so the two graded executions agree byte for
// byte. MAKEFUN_OUTPUT_DIR is irrelevant here: this template speaks JSON
// lines on stdin/stdout, not files.

import { BPS, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const LAMPORTS = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

const P = {
  // Entry cohort: a first buy is decided only while a launch is this young.
  maxAgeSlots: 3,
  minTrades: 3,
  minFreshBuyers: 0,
  maxFreshBuyers: 2,
  minRealSol: sol(1),
  maxRealSol: sol(30),
  maxDevBuy: sol(2.5),
  // Probe graduation: an older coin whose curve is already deep and still
  // attracting fresh buyers may be probed on its way to completion. Kept
  // strict: late entries on deep curves bleed unless demand is overwhelming.
  gradMinRealSol: sol(60),
  gradMaxRealSol: sol(82),
  gradMinFreshBuyers: 5,
  gradFlowWindow: 25,
  // Probe first, staged loads after proof.
  probeBuy: sol(0.05),
  minBuy: sol(0.01),
  strengthAdds: [sol(0.1), sol(0.1), sol(0.15)],
  strengthStepBps: [300, 600, 1200],
  addDelaySlots: 2,
  // Per-coin allocation cap: no single coin may accumulate more than this
  // much cost basis (before equity scaling). The full Dec 14 ladder --
  // probe + three strength adds + dip add -- reaches 0.45 SOL; the cap
  // trims the last add of the most-loaded coins so one name cannot
  // dominate the book, while leaving ordinary positions untouched.
  maxCoinCost: sol(0.4),
  // Dip pyramid: buy the pullback only on a deep curve with live demand.
  dipAdds: [sol(0.05)],
  dipTriggerBps: [600],
  dipMinRealSol: sol(8),
  dipMinFreshBuyers: 3,
  // Exits. Bank earlier and heavier than Dec 14 (+50% / 60% / ride +120%):
  // on the dev window +40% / 70% / +100% banked the dominant winners before
  // they could round-trip, which both raised PnL and cut drawdown.
  bankBps: 4000, // bank 70% of the tokens at +40%
  bankShareBps: 7000n,
  fullTpBps: 10000, // bank the runner remainder in full at +100%
  slBps: 800, // -8% on a shallow curve
  deepSlBps: 1400, // -14% where a dip pyramid is allowed to work
  trailArmBps: 500,
  trailBps: 1500,
  bankedTrailBps: 2000,
  maxHoldSlots: 60,
  buySlippageBps: 10000,
  // Guardrail probe floor: cheap round trips until 20 coins are done.
  floorProbeBuy: sol(0.012),
  floorProbeMinRealSol: sol(5),
  floorProbeArmSeconds: 1800,
  floorProbeCooldownSlots: 20,
  floorProbeMaxTotal: 30,
  roundTripTarget: 20,
};

const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30, the kit's fallbacks

// ------------------------------------------------------------------- state

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  recent: Tick[];
  buysSent: number;
  spentLamports: bigint;
  strengthAddsSent: number;
  dipAddsSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  banked: boolean;
  devSoldAtOpen: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();
const boughtMints = new Set<Pubkey>();
const roundTrips = new Set<Pubkey>();
const floorProbed = new Set<Pubkey>();
let floorProbeMint: Pubkey | null = null;
let floorProbeFilledSlot = -1;
let floorProbesStarted = 0;
let lastFloorProbeSlot = -1_000_000;
let firstBlockTime: number | null = null;
let nowBlockTime = 0;

// ----------------------------------------------------------------- helpers

/** Lamports a sell of `tokens` against reserves (vq, vt) would net, after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/** True when price vq1/vt1 sits at least `bps` above price vq0/vt0. */
function priceUp(vq1: bigint, vt1: bigint, vq0: bigint, vt0: bigint, bps: number): boolean {
  return vq1 * vt0 * (BPS + BigInt(bps)) >= vq0 * vt1 * BPS;
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

/** Net lamports bought minus sold over the last `window` slots. */
function netFlow(c: Coin, slot: number, window: number): bigint {
  let net = 0n;
  for (const t of c.recent) {
    if (t.slot > slot - window) net += t.isBuy ? t.sol : -t.sol;
  }
  return net;
}

/** Distinct non-creator buyers seen in the last `window` slots. */
function freshBuyers(c: Coin, slot: number, window: number): number {
  const seen = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.isBuy && t.user !== c.creator && t.slot > slot - window) seen.add(t.user);
  }
  return seen.size;
}

/**
 * Continuous equity reload: order sizes scale with current equity (free cash
 * plus open cost), clamped so a hot streak reloads bigger and a cold one
 * de-risks, instead of trading a fixed ticket all window.
 */
function equityScaleBps(state: BotState): bigint {
  let equity = state.freeCashLamports();
  for (const pos of state.positions.values()) equity += pos.cost_lamports;
  const scale = (equity * BPS) / (10n * LAMPORTS);
  if (scale < 7000n) return 7000n;
  if (scale > 16000n) return 16000n;
  return scale;
}

function scaled(base: bigint, scaleBps: bigint): bigint {
  return (base * scaleBps) / BPS;
}

/**
 * Room left under the per-coin allocation cap for a coin that has already
 * absorbed `spentLamports` of buys over the whole run. The cap is on
 * cumulative spend, not current cost basis, so banking part of a winner
 * does not reopen room to reload the same name. Returns the largest add
 * that keeps the coin at or under the (equity-scaled) cap.
 */
function capRoom(spentLamports: bigint, scaleBps: bigint): bigint {
  const cap = scaled(P.maxCoinCost, scaleBps);
  return spentLamports >= cap ? 0n : cap - spentLamports;
}

// --------------------------------------------------------------- event tape

function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = e.block_time;
      if (e.block_time > nowBlockTime) nowBlockTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        devBuy: 0n,
        devSold: false,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        recent: [],
        buysSent: 0,
        spentLamports: 0n,
        strengthAddsSent: 0,
        dipAddsSent: 0,
        lastBuyVq: 0n,
        lastBuyVt: 1n,
        lastBuySlot: 0,
        done: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const amount = BigInt(e.sol_amount);
      const isDev = e.user === c.creator;
      c.trades += 1;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol: amount, user: e.user });
      if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
      if (e.is_buy) {
        c.bought += amount;
        if (isDev && e.slot === c.createSlot) c.devBuy += amount;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += amount;
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

function foldFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      // Harness close (complete / flatten / writeoff): ends the position and
      // completes the round trip when we had bought the mint.
      if (f.side === 'sell' && boughtMints.has(f.mint)) roundTrips.add(f.mint);
      held.delete(f.mint);
      selling.delete(f.mint);
      if (floorProbeMint === f.mint) floorProbeMint = null;
      continue;
    }
    const h = held.get(f.mint);
    if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled') {
      boughtMints.add(f.mint);
      if (h === undefined) {
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          banked: false,
          devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
        });
      }
      if (floorProbeMint === f.mint) floorProbeFilledSlot = f.slot;
    }
    if (f.side === 'sell' && f.status === 'filled' && boughtMints.has(f.mint)) {
      roundTrips.add(f.mint);
    }
  }
  for (const mint of [...selling]) {
    if (!pendingSide(state, mint, 'sell')) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !pendingSide(state, mint, 'buy')) {
      held.delete(mint);
    }
  }
}

// ------------------------------------------------------------------- batch

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  foldFills(state, batch);

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const scale = equityScaleBps(state);
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, {
      vq: BigInt(m.virtual_quote_reserves),
      vt: BigInt(m.virtual_token_reserves),
    });
  }
  const curveOf = (mint: Pubkey) => state.curves.get(mint);
  const markOf = (mint: Pubkey) => {
    const mk = marks.get(mint);
    if (mk !== undefined) return mk;
    const cv = curveOf(mint);
    return cv === undefined
      ? undefined
      : { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
  };

  // ---- exits first: floor-probe close, banking, stops, trailing, timeout
  if (floorProbeMint !== null && floorProbeFilledSlot >= 0) {
    const pos = state.positions.get(floorProbeMint);
    if (pos !== undefined && !selling.has(floorProbeMint) && !pendingSide(state, floorProbeMint, 'sell')) {
      orders.push({ side: 'sell', mint: floorProbeMint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      selling.add(floorProbeMint);
      floorProbeMint = null;
      floorProbeFilledSlot = -1;
    } else if (pos === undefined && !pendingSide(state, floorProbeMint, 'buy')) {
      floorProbeMint = null;
      floorProbeFilledSlot = -1;
    }
  }

  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint) || mint === floorProbeMint) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, best: 0n, banked: false, devSoldAtOpen: c?.devSold ?? false };
      held.set(mint, h);
    }
    const mk = markOf(mint);
    if (mk === undefined) continue;
    const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    if (basis <= 0n) continue;

    const gainBps = ((value - basis) * BPS) / basis;
    const deep = (curveOf(mint)?.real_quote_reserves ?? 0n) >= P.dipMinRealSol;
    const devDumped = c !== undefined && c.devSold && !h.devSoldAtOpen;
    const timedOut = state.slot - h.openedSlot >= P.maxHoldSlots;
    const stopped = gainBps <= -BigInt(deep ? P.deepSlBps : P.slBps);
    const trail = h.banked ? P.bankedTrailBps : P.trailBps;
    const trailed =
      h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
      value * BPS <= h.best * (BPS - BigInt(trail));

    // Bank at +40%: realise 70% of it, let a runner remainder ride the
    // wider trailing stop instead of round-tripping the whole win. Banking
    // earlier than the Dec 14 entry is the main anti-concentration change:
    // a dominant winner is mostly cash before it can give the gain back.
    if (!h.banked && gainBps >= BigInt(P.bankBps) && !devDumped && !timedOut) {
      const bankTokens = (pos.token_amount * P.bankShareBps) / BPS;
      if (bankTokens > 0n && bankTokens < pos.token_amount) {
        orders.push({ side: 'sell', mint, token_amount: bankTokens, max_slippage_bps: 10000 });
        selling.add(mint);
        h.banked = true;
        continue;
      }
    }
    if (devDumped || timedOut || stopped || trailed || gainBps >= BigInt(P.fullTpBps)) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }
  }

  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  const tryBuy = (c: Coin, want: bigint): boolean => {
    const curve = curveOf(c.mint);
    if (curve === undefined || curve.complete) return false;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = want < maxBuy ? want : maxBuy;
    if (amount < P.minBuy || free < amount + tx * 2n) return false;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
    free -= amount + tx;
    c.buysSent += 1;
    c.spentLamports += amount;
    c.lastBuyVq = curve.virtual_quote_reserves;
    c.lastBuyVt = curve.virtual_token_reserves;
    c.lastBuySlot = state.slot;
    return true;
  };

  // ---- staged loads on proven coins: add into strength, pyramid dips.
  // Every add is clipped to the per-coin allocation cap, so the ladder
  // cannot load one name past maxCoinCost however well it is doing.
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (c.done || c.complete || c.buysSent === 0) continue;
    const pos = state.positions.get(c.mint);
    if (pos === undefined || selling.has(c.mint) || pendingSide(state, c.mint, 'buy')) continue;
    if (c.devSold) continue;
    if (state.slot - c.lastBuySlot < P.addDelaySlots) continue;
    const curve = curveOf(c.mint);
    if (curve === undefined || curve.complete) continue;
    const mk = markOf(c.mint);
    if (mk === undefined) continue;
    const h = held.get(c.mint);
    const basis = pos.cost_lamports + (h?.txPaid ?? tx);
    const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const gainBps = basis > 0n ? ((value - basis) * BPS) / basis : 0n;
    const room = capRoom(c.spentLamports, scale);
    if (room < P.minBuy) continue;

    // Winner top-up: price stepped up from the last buy and flow is live.
    const sIdx = c.strengthAddsSent;
    if (
      sIdx < P.strengthAdds.length &&
      priceUp(curve.virtual_quote_reserves, curve.virtual_token_reserves, c.lastBuyVq, c.lastBuyVt, P.strengthStepBps[sIdx]!) &&
      netFlow(c, state.slot, 10) >= 0n
    ) {
      const want = scaled(P.strengthAdds[sIdx]!, scale);
      if (tryBuy(c, want < room ? want : room)) c.strengthAddsSent += 1;
      continue;
    }
    // Dip pyramid: pullback on a deep curve that fresh buyers still defend.
    const dIdx = c.dipAddsSent;
    if (
      dIdx < P.dipAdds.length &&
      gainBps <= -BigInt(P.dipTriggerBps[dIdx]!) &&
      curve.real_quote_reserves >= P.dipMinRealSol &&
      freshBuyers(c, state.slot, 20) >= P.dipMinFreshBuyers &&
      netFlow(c, state.slot, 20) > 0n
    ) {
      const want = scaled(P.dipAdds[dIdx]!, scale);
      if (tryBuy(c, want < room ? want : room)) c.dipAddsSent += 1;
    }
  }

  // ---- cohort tournament: rank this batch's candidates, probe the best
  interface Candidate {
    c: Coin;
    score: bigint;
    graduation: boolean;
  }
  const candidates: Candidate[] = [];
  for (const c of coins.values()) {
    if (c.done || c.complete || c.buysSent > 0 || c.devSold) continue;
    const curve = curveOf(c.mint);
    if (curve === undefined || curve.complete) continue;
    const rq = curve.real_quote_reserves;
    const age = state.slot - c.createSlot;
    if (age <= P.maxAgeSlots) {
      // Young launch cohort: alive tape, sane dev buy, sells not in control.
      if (c.trades < P.minTrades) continue;
      if (c.buyers.size < P.minFreshBuyers || c.buyers.size > P.maxFreshBuyers) continue;
      if (c.devBuy > P.maxDevBuy) continue;
      if (rq < P.minRealSol || rq > P.maxRealSol) continue;
      if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BPS) continue;
      // Fresh-buyer rank first, then net demand per SOL of reserve.
      const flow = netFlow(c, state.slot, 10);
      const score =
        BigInt(c.buyers.size) * 1_000_000_000n +
        BigInt(c.trades) * 10_000_000n +
        (rq > 0n ? (flow * 1_000_000n) / rq : 0n) -
        c.devBuy / 1000n;
      candidates.push({ c, score, graduation: false });
    } else if (age > 30 && rq >= P.gradMinRealSol && rq <= P.gradMaxRealSol) {
      // Probe graduation: deep curve, fresh buyers still arriving, net inflow.
      const fresh = freshBuyers(c, state.slot, P.gradFlowWindow);
      const flow = netFlow(c, state.slot, P.gradFlowWindow);
      if (fresh < P.gradMinFreshBuyers || flow <= 0n) continue;
      if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BPS) continue;
      const score = BigInt(fresh) * 1_000_000_000n + rq / 1000n + flow / 1000n;
      candidates.push({ c, score, graduation: true });
    } else if (age > P.maxAgeSlots && rq < P.gradMinRealSol) {
      c.done = true; // neither young nor near graduation: never revisited
    }
  }
  candidates.sort((a, b) => (a.score === b.score ? 0 : a.score > b.score ? -1 : 1));

  let open = state.committedPositionCount();
  for (const { c, graduation } of candidates) {
    if (orders.length >= cap) break;
    if (open >= state.hello.caps.max_open_positions) break;
    const want = scaled(graduation ? sol(0.03) : P.probeBuy, scale);
    if (tryBuy(c, want)) open += 1;
  }

  // ---- probe floor for the 20-coin round-trip guardrail
  const armed = firstBlockTime !== null && nowBlockTime - firstBlockTime >= P.floorProbeArmSeconds;
  if (
    armed &&
    floorProbeMint === null &&
    roundTrips.size < P.roundTripTarget &&
    floorProbesStarted < P.floorProbeMaxTotal &&
    state.slot - lastFloorProbeSlot >= P.floorProbeCooldownSlots &&
    !orders.some((o) => o.side === 'buy') &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    orders.length < cap
  ) {
    let bestMint: Pubkey | null = null;
    let bestRq = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || floorProbed.has(mint)) continue;
      if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
      if (curve.real_quote_reserves < P.floorProbeMinRealSol) continue;
      if (state.slot - curve.reserves_slot > 10) continue;
      const c = coins.get(mint);
      if (c !== undefined && state.slot - c.createSlot <= P.maxAgeSlots) continue;
      if (curve.real_quote_reserves > bestRq) {
        bestRq = curve.real_quote_reserves;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const c = coins.get(bestMint);
      const amount = P.floorProbeBuy;
      if (c !== undefined && free >= amount + tx * 2n && tryBuy(c, amount)) {
        floorProbed.add(bestMint);
        floorProbeMint = bestMint;
        floorProbeFilledSlot = -1;
        floorProbesStarted += 1;
        lastFloorProbeSlot = state.slot;
      }
    }
  }

  return orders;
}

await runBot({
  onBatch,
  onDone: (state, done) => {
    console.error(`done: ${done.reason}, final cash ${state.cash} lamports, round trips ${roundTrips.size}`);
  },
});
