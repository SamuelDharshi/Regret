import {
  type BuiltTx,
  type Signer,
  deserializeAddress,
  guard,
  mConStr0,
  output,
  resolveDataHash,
  spend,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import { ADA, bpsCeil, type VaultDatum, vaultDatumData } from "./datums.js";
import type { Grace } from "./grace.js";
import { USDM_NAME_HEX } from "./scripts.js";
import { chainTime } from "./settings.js";

const MIN_UTXO = 2_000_000n;

const unitQty = (u: UTxO, unit: string): bigint => BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

/**
 * "Undo a sale" (PRD §6.8, P1): a voluntary sale of ADA for USDM with a
 * buyback right. One transaction, signed by both parties (the quote is agreed
 * off-chain, RFQ style):
 *
 *   - the seller's `qtyLovelace` of ADA is locked in a Buyback Vault
 *     (kind RegretSale, right-holder = seller, taker = market maker);
 *   - the market maker pays the seller `priceUsdm - premiumUsdm` USDM, i.e. the
 *     price net of the premium it keeps for writing the option;
 *   - the seller may buy the ADA back for `priceUsdm` (+ protocol fee) until
 *     the window ends; afterwards the market maker claims it.
 *
 * Vault creation is trusted to the two signing parties (no registry policy in
 * this version); the vault validators guarantee everything after creation.
 * `seller` is `grace.wallet`; `mm` is the market maker's wallet.
 */
export async function regretSell(
  grace: Grace,
  mm: TxWallet,
  args: { qtyLovelace: bigint; priceUsdm: bigint; premiumUsdm: bigint; windowMs: number },
): Promise<{ built: BuiltTx; vault: VaultDatum }> {
  if (args.premiumUsdm >= args.priceUsdm) throw new Error("premium must be below the price");
  const params = await grace.params();
  if (args.windowMs < params.minWindowMs || args.windowMs > params.maxWindowMs) {
    throw new Error(`window must be within [${params.minWindowMs}, ${params.maxWindowMs}] ms (Settings)`);
  }
  const usdmUnit = grace.scripts.usdm.unit;
  const sellerAddr = await grace.wallet.getChangeAddress();
  const mmAddr = await mm.getChangeAddress();
  const sellerKey = deserializeAddress(sellerAddr).pubKeyHash;
  const mmKey = deserializeAddress(mmAddr).pubKeyHash;
  const net = args.priceUsdm - args.premiumUsdm; // paid to the seller now

  const sellerUtxos = await grace.provider.fetchAddressUTxOs(sellerAddr);
  const seed = sellerUtxos.find((u) => u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) >= args.qtyLovelace + 3n * MIN_UTXO);
  if (!seed) throw new Error("seller needs a pure-ADA UTxO covering the sale quantity + fees");
  const mmUtxo = (await grace.provider.fetchAddressUTxOs(mmAddr)).find((u) => unitQty(u, usdmUnit) >= net);
  if (!mmUtxo) throw new Error("market maker has no UTxO with enough USDM");

  const now = await grace.now();
  const vault: VaultDatum = {
    kind: "RegretSale",
    rightHolder: { kind: "key", hash: sellerKey },
    rightPayout: sellerAddr,
    taker: mmAddr,
    takerCred: { kind: "key", hash: mmKey },
    lockedAsset: ADA,
    lockedQty: args.qtyLovelace,
    strikeAsset: { policy: grace.scripts.usdm.policyId, name: USDM_NAME_HEX },
    strikeQty: args.priceUsdm,
    feeQty: 0n, // premium is prepaid
    protocolFeeQty: bpsCeil(args.priceUsdm, BigInt(params.protocolFeeBps)),
    opensAt: now,
    expiresAt: now + args.windowMs,
    vaultId: resolveDataHash(mConStr0([seed.input.txHash, seed.input.outputIndex])),
  };

  // The market maker's UTxO is spent explicitly; everything it holds comes back
  // as change minus what it pays the seller.
  const mmChange: Record<string, bigint> = {};
  for (const a of mmUtxo.output.amount) mmChange[a.unit] = BigInt(a.quantity);
  mmChange[usdmUnit] -= net;
  if (mmChange[usdmUnit] === 0n) delete mmChange[usdmUnit];

  const built = await grace.builder.build(
    [
      spend.pubKey({ utxo: seed, label: "seed" }),
      spend.pubKey({ utxo: mmUtxo, label: "mm" }),
      output({ address: grace.scripts.vault.address, value: { lovelace: args.qtyLovelace }, datum: { type: "inline", data: vaultDatumData(vault) }, label: "vault" }),
      output({ address: sellerAddr, value: { lovelace: MIN_UTXO, [usdmUnit]: net }, label: "sellerProceeds" }),
      output({ address: mmAddr, value: mmChange, label: "mmChange" }),
      guard.pubKey({ keyHash: sellerKey }),
      guard.pubKey({ keyHash: mmKey }),
    ],
    { payer: grace.wallet },
  );
  void chainTime;
  return { built, vault };
}

/** Sign with both parties, then submit. */
export async function signBoth(built: BuiltTx, seller: Signer, mm: Signer): Promise<void> {
  await built.sign({ signers: [seller, mm] });
  await built.submit();
}
