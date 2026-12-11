# Regret - "Undo for selling"

After a liquidation or a panic sale, the owner gets a short, exclusive window to buy the asset back
at the price it was taken at. The taker still profits (strike + bonus + fee); if the window lapses the
taker claims the asset. One vault validator + one adapter, protocol-agnostic.

Stack: Aiken v1.1.24 (Plutus V3) · contracts-library (Settings + authorization) · MeshJS 2 · Vite/React.

## Components

| Path | What |
|---|---|
| `on-chain/validators/buyback_vault.ak` | Core primitive: Exercise / ClaimExpired / Extend |
| `on-chain/validators/lending_market.ak` | ADA/USDM lending pool + loans; Liquidate routes collateral into a vault |
| `on-chain/validators/price_oracle.ak` | Operator-signed price feed (NFT-identified UTxO); self-operated, not a decentralized oracle |
| `on-chain/validators/buyback_right.ak` | Informational receipt NFT |
| `on-chain/validators/usdm_token.ak`, `unique_nft.ak` | Testnet USDM (key-gated mint), one-shot NFT policy |
| `off-chain/` | TypeScript library (`Grace` class), CLI, keeper bot |
| `frontend/` | Vite + React + CIP-30 wallet |

Every action is a real transaction validated by the node. There are no mocked chain calls anywhere.
The testnet USDM and the oracle are real on-chain contracts, operated by the deployer's key.

## Run

```
just build && just test           # blueprint + Aiken tests + vitest (+ devnet e2e when a devnet is up)
cp off-chain/.env.example off-chain/.env.local   # add mnemonics + BLOCKFROST_PROJECT_ID
just -f off-chain/Justfile settings-init 3600000 --window 3600000
just -f off-chain/Justfile usdm-mint 100000
just -f off-chain/Justfile oracle-init 0.50
just -f off-chain/Justfile pool-init 10000
just -f off-chain/Justfile send borrower 200 2000 && just -f off-chain/Justfile send liquidator 200 2000
just -f off-chain/Justfile borrow 1000 300         # borrower
just -f off-chain/Justfile oracle-set 0.30         # crash
just -f off-chain/Justfile keeper                  # liquidator: liquidates, later claims expired vaults
just -f off-chain/Justfile vaults
just -f off-chain/Justfile exercise <txhash#ix>    # borrower buys back
just frontend                                       # copy deployment.preprod.json to frontend/public/ first
```

## Status

| Item | State |
|---|---|
| Aiken validators + 40+ unit/property tests (attack cases included) | done, passing |
| Off-chain library, CLI, keeper, encoders (11 vitest tests, on/off-chain hash parity) | done, passing |
| Frontend (dashboard, loans, vaults owner/taker, protocol) | builds; not run against a chain |
| Devnet e2e (`off-chain/src/e2e.integration.test.ts`) | written; NOT yet run (Yaci DevKit needs Linux/macOS) |
| Transaction builders against a live chain | NOT yet exercised |
| Preprod deployment + addresses table | NOT done (needs funded wallet + provider key) |
| `regret_sale` voluntary-sale flow (P1): `off-chain/src/regret.ts`, `regret-sell` recipe | built; not run on a chain |
| Pitch deck | `pitch/Regret-Pitch.pdf` (source `pitch/index.html`) |
| Adapter spec, demo script, competitor log | `docs/ADAPTER.md`, `docs/DEMO.md`, `COMPETITORS.md` (log empty until the hackathon starts) |
| Reference-script publishing, surplus-collateral return (P1) | NOT built; scripts are attached inline, all collateral is locked |

## Deployed contracts (preprod)

_To be filled by `just -f off-chain/Justfile status` after deployment._

## Third-party code

cardano-init template, aiken-lang/stdlib, aiken-lang/fuzz, input-output-hk/contracts-library-aiken,
@meshsdk/core, @contracts-library/meshjs, React, Vite.
