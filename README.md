# Launch Radar v5 — token-radar-01

[![make.fun](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01) [![rank](https://make.fun/badge/token-radar-01/prosky1/token-radar-01-entry-growth-weighted/rank.svg)](https://make.fun/bounty/token-radar-01) [![reward](https://make.fun/badge/token-radar-01/prosky1/token-radar-01-entry-growth-weighted/reward.svg)](https://make.fun/bounty/token-radar-01)

Launch Radar v5 ranks pre-token protocols by implied value = value-if-it-launches × token odds. Both halves are fitted on the sealed snapshot's own records, and every term is kept only if it improves two held-out tests (leave-one-out and walk-forward). Bands come from held-out residuals with measured coverage, 100 seeded bootstrap refits give each row a rank range, farm verdicts net a modelled drop against gas fees and a T-bill benchmark per hands-on hour, and all 758 protocols are accounted for in exactly one group. The page recomputes the board from the published coefficients and shows the integrity strip.

Run locally: `MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>`
