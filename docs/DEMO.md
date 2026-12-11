# Demo script (3 min)

Run with the preprod deployment in `deployment.preprod.json`; frontend at `just frontend` (`?demo=1`).

1. Dashboard: "Ana borrowed against ADA" (1000 ADA collateral, 300 USDM debt, price 0.50).
2. **Crash price** (0.30) - the keeper liquidates. "In any DeFi protocol this is the end."
3. Grace Vaults (owner): countdown, strike, fees, what Ana receives.
4. **Recover price** (0.48) - banner shows "Buy back now: +$X vs walking away".
5. **Buy back** - collateral returns to Ana; the liquidator receives strike + 2%. "Both sides win."
6. Second loan: liquidate, do not buy back, wait for expiry - the liquidator claims. "Fair to lenders."
7. "Undo a sale": `just -f off-chain/Justfile regret-sell 500 150 10 600000` then buy back.
8. Close on the tests: Aiken checks (attack cases), Settings propose/apply delay, `is_authorized`.
