# Adapter spec: plugging a lending / CDP / perps venue into Regret

A venue integrates by routing the *collateral output of its liquidation transaction* into a
`buyback_vault` UTxO instead of paying it straight to the liquidator. Nothing else changes.

## Contract between venue and vault

The venue's liquidation validator must, in the same transaction:

1. Require exactly one output at the vault script (`Script(vault_hash)` payment credential) holding
   the full collateral (or the portion it chooses to protect).
2. Require that output's inline `VaultDatum` to satisfy:
   - `kind = Liquidation`, `right_holder` = the borrower's credential, `right_payout` = their address;
   - `taker` / `taker_cred` = the liquidator (who must sign);
   - `strike_qty` = debt repaid + bonus, `fee_qty` / `protocol_fee_qty` computed with ceiling rounding
     from the Settings parameters (`gb/math.ak`);
   - `opens_at` = validity lower bound, `expires_at` = `opens_at + window`, window within Settings
     `[min_window_ms, max_window_ms]`;
   - `vault_id = blake2b_256(cbor(consumed loan OutputReference))`.
3. Bound the validity range width (the reference market uses 5 minutes) so the lower bound cannot lag
   real time and shorten the borrower's window.

`on-chain/validators/lending_market.ak` (`liquidate`) is the reference implementation.

## Per venue

| Venue | Where the hook goes | Notes |
|---|---|---|
| Liqwid | its liquidation action's collateral payout | collateral is a market token (qToken); `locked_asset` is that asset class |
| Indigo | CDP liquidation (stability pool absorb) | taker is the stability pool script; use a `Script` `taker_cred` with withdraw-0 authorization |
| Strike | perps close / liquidation payout | strike asset = the margin asset |

These are design notes, not integrations: no live mainnet protocol is touched by this repository.
A script taker or right-holder is authorised through `contracts_library/authorization.is_authorized`
(withdraw-0), so multisigs, DAOs and smart wallets work unchanged.
