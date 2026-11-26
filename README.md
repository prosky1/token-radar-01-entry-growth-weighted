# Launch Radar — growth-weighted edition

[![make.fun bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/prosky1/token-radar-01-entry-growth-weighted/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/prosky1/token-radar-01-entry-growth-weighted/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for make.fun's `token-radar-01`: it reads a sealed snapshot of
every protocol DefiLlama tracks, finds the ones that still record no token, and ranks
them by what their launch would be worth — pricing where each protocol's TVL is
*heading*, not just where it sits today. The board ships with a static dashboard
(board, per-protocol detail views, filters, and a Method tab that shows the model's
backtests) and a concrete farm plan per protocol.

## The model

Implied value is priced off the snapshot's own priced tokens, in four steps, all
recomputed from the snapshot on every run:

1. **Size curve.** log10(mcap) = a + b · log10(TVL), least squares over the priced
   tokens that are launches of their own (wrapped, staked, bridged and exchange
   tokens are left out — their caps price someone else's token).
2. **Category factor.** Each category shifts the curve by the median residual of its
   priced tokens, shrunk toward 1 by n / (n + 5) so one token cannot bend a category.
3. **Growth-weighted TVL.** TVL_eff = TVL · (1 + 0.5 · clamp(change_7d, −25, +60) / 100)^13 —
   one quarter at half the snapshot's own seven-day pace. The pace is halved because
   the priced tokens say spikes mean-revert; the clamp keeps one wild week from
   pricing a launch. A mid-size protocol compounding at +30% a week is priced on
   roughly six times its TVL: that is the hidden-gem term.
4. **Maturity.** 0.8 rising to 1.0 over the first year listed.

    implied = round(10 ^ (a + b · log10(TVL_eff)) · category · maturity)

The static value (the same formula on today's TVL) is carried beside it, so every
row's momentum lift is stated, not hidden.

## Running it

Node 22, standard library only. No clock, no randomness, no network — the same
snapshot in gives the same bytes out, twice.

    mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

In the grader it reads `/input/snapshot.json` and writes `/output/board.json`,
`/output/data.js`, `/output/dashboard/`, `/output/screenshots/` and
`/output/dossier.json` (built last, with the vendored make.fun library, so the
scorer's rebuild matches byte for byte).

## License

MIT — see LICENSE.
