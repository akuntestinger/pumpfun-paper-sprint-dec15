# Sweep summary

Selection was by median 6-hour slice net (four cold-start slices of the
24-hour dev window) subject to coin-count, drawdown and ex-best-coin checks,
not by maximum dev net. Variants were evaluated with a local approximate
simulator calibrated against the kit grader (initial parameters: simulator
-0.286 SOL / 55 coins / 125 fills vs grader -0.264 SOL / 55 coins / 125
fills); final numbers below are from the kit's `grade-local`.

Baselines on the same dev window (grade-local): hold-cash 0 SOL / 0 coins;
equal-weight -0.019 SOL / 5 coins; pilot momentum -9.388 SOL, pilot
reversion -3.950 SOL, pilot sniper -0.461 SOL.

| Variant | Dev net (SOL) | Median 6h slice | Worst-slice coins | Max DD |
|---|---:|---:|---:|---:|
| Initial parameters | -0.264 (grader) | -0.102 | 34 | 5.3% |
| sellDecayMax 0.3 / 0.5 | -0.242 / -0.333 | -0.103 / -0.097 | 34 | 5.0% / 5.9% |
| drawdownLow 0.25 / 0.35 | -0.764 / -0.341 | -0.170 / -0.103 | 34 | 10.2% / 6.0% |
| flowMinSol 0.15 / 0.4 | -0.286 / -0.278 | -0.102 / -0.098 | 34 | 5.4% / 5.3% |
| tp1 0.22 / 0.35 | -0.280 / -0.268 | -0.102 / -0.102 | 34 | 5.4% |
| stopLoss 0.09 / 0.14 | -0.279 / -0.279 | -0.095 / -0.083 | 34 | 5.0% / 5.3% |
| trancheSol 0.12 / 0.28 | -0.227 / -0.311 | -0.085 / -0.110 | 34 | 4.2% / 6.1% |
| sellDecayMax 0.15 / 0.18 / 0.22 | -0.110 / -0.065 / -0.156 | -0.048 / -0.012 / -0.077 | 34 | 3.6% / 3.1% / 4.1% |
| + minBuyers 8, drawdownHigh 0.45, flowMinSol 0.4 | +0.043 | -0.001 | 34 | 1.9% |
| Final: above + fallback shrink (tranche 0.12, max position 0.35, max exposure 1.0) | +0.037 (grader) | -0.015 | 34 | 1.3% |

The stricter exhaustion filter (sellDecayMax 0.4 -> 0.2) was the one
consistent direction: 0.3 already improved dev net, and 0.18-0.2 formed the
best region, while 0.12 and 0.24+ both fell back. Because no variant reached
ex-best-coin >= -0.05 SOL (final: -0.140 SOL without the top 3 coins,
-0.106 SOL without the best coin in the simulator), core sizing was shrunk
per the pre-registered fallback instead of chasing the dev champion at
tranche 0.20.

Final grade-local (run twice, identical): net +0.036968 SOL, 42 counted
coins, 45 counted round trips, max drawdown 1.31%, 96 fills, 3 rejected,
1 failed, fees 0.0715 SOL, net at 2x fees -0.0444 SOL,
action_log_sha256 6eef3dd6b6196535dd08b1e43417bb38ce76aba5658d29cf68e99701b48fd47a.
Every 6-hour slice counted exactly 34 coins (probe pacing target), slice
nets -0.081 / -0.016 / -0.013 / +0.101 SOL (simulator).
