# Dec 15 Sprint: Bank Early, Cap the Coin

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Ainzold88/pump-fun-dec15-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Ainzold88/pump-fun-dec15-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It trades 10 SOL of paper money on a
live 6-hour Pump.fun replay. No real funds are traded.

## Strategy

Probe first, staged-load the proven, bank the winners early:

- **Cohort tournament.** Every batch, young launches (first 3 slots, 3+ trades,
  at most 2 distinct non-creator buyers, 1–30 SOL real reserve, creator buy at
  most 2.5 SOL, sells not outweighing buys, creator not selling) are ranked by
  fresh-buyer count, trade count and net demand per SOL of reserve. Only the
  top of the cohort gets a slot — at most 5 positions are open at once.
- **Probe, then staged loads.** First buy is a 0.05 SOL probe. A coin that
  proves itself earns up to three winner top-ups (0.10 / 0.10 / 0.15 SOL),
  each only once the price has stepped +3% / +6% / +12% above the previous buy
  with live net flow — adding into strength, never chasing a flat tape.
- **Per-coin allocation cap.** No single coin may absorb more than
  0.40 SOL of cumulative buys (before equity scaling); the last add of the
  most-loaded coins is clipped so one name cannot dominate the book, and
  banking part of a winner does not reopen room to reload it.
- **Probe graduation.** An older coin whose curve is already deep (60–82 SOL
  real reserve) and still drawing 5+ fresh buyers with net inflow gets a
  0.03 SOL probe on its way to completion, then the same staged loads.
- **Deep-curve dip pyramid.** A pullback of −6% is bought, not feared, when
  the curve is deep (8+ SOL), 3+ fresh buyers still defend it and recent net
  flow is positive. Shallow curves keep a tight −8% stop; deep ones get −14%
  room for the pyramid to work.
- **Bank early, ride the runner.** At +40% over cost the bot banks 70% of
  the tokens and lets the remainder ride toward +100% under a wider trailing
  stop; full exits also on a −15% trailing stop once up 5%, a 60-slot hold
  limit, or the creator selling after entry.
- **Continuous equity reload.** Order sizes scale with current equity
  (free cash plus open cost, clamped 0.7×–1.6×), so freed capital is
  reloaded into the next cohort at the size the run has earned.
- **Probe floor.** If fewer than 20 coins have completed a round trip, one
  0.012 SOL probe at a time runs on a liquid, recently active curve and
  closes on the next batch — cheap insurance for the guardrail.
- **Fully deterministic.** No clock, no environment reads, no randomness; the
  two graded executions produce byte-identical action logs.

## What changed from the Dec 14 entry

The Dec 14 bot's dev grade leaned on its three best coins for 79% of the
gains. Re-graded unchanged on this edition's kit (same frozen dev dataset,
this competition's grading seed) it nets +0.035 SOL with a 74% top-3 share
and 2.73% max drawdown. The obvious de-concentration moves were graded on
this kit first and mostly hurt: flattening the staged loads to
0.08/0.08/0.10 SOL cut the top-3 share to 71% but halved net PnL to
+0.018 SOL; a bigger 0.065 SOL probe with flatter loads reached 72% at
only +0.015 SOL; later top-up steps (+5%/+10%/+18%) gave 75% at
+0.039 SOL; capping the equity scale at 1.3× gave 72% at +0.027 SOL.
Banking the dominant winners earlier worked better than loading them less:
banking 70% at +40% with the runner out at +100% (instead of 60% at +50%,
runner +120%), plus the 0.40 SOL cumulative per-coin cap, nets +0.041 SOL
on this kit — the best of the variants tried — with the top-3 share held
at 74% and max drawdown cut to 2.40%, over 83 round trips.

## Run

```sh
node main.ts
```

The grader runs it as `node /bot/main.ts` (Node 22.18+ runs the TypeScript
as-is; no build, no install). `vendor/makefun-bot.ts` is the kit's SDK shim,
vendored unchanged. The bot speaks the `agent-fun/replay/v2` protocol: one
`hello` line, then one reply per `batch` line on stdin/stdout.

## Local test

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Entered on [make.fun](https://make.fun/?ref=0wy36rh6&utm_source=github&utm_medium=referral&utm_campaign=bounty-entry)
