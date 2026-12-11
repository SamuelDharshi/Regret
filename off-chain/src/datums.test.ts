import { deserializeDatum, mConStr0, resolveDataHash, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA,
  bpsCeil,
  decAddress,
  decodeMarketDatum,
  decodeOracleDatum,
  decodeVaultDatum,
  isUnhealthy,
  type LoanDatum,
  loanDatumData,
  marketLoanDatumData,
  oracleDatumData,
  poolDatumData,
  strikeOf,
  type VaultDatum,
  vaultDatumData,
  valueInQuote,
} from "./datums.js";
import { deriveScripts, type Deployment, ORACLE_NAME_HEX } from "./scripts.js";
import { getBundledValidators } from "./blueprint.js";
import { addressToData } from "@contracts-library/meshjs";

// Two real preprod-format addresses (bech32), network id 0.
const OWNER = "addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz";
const TAKER = "addr_test1qpu5vlrf4xkxv2qpwngf6cjhtw542ayty80v8dyr49rf5ewvxwdrt70qlcpeeagscasafhffqsxy36t90ldv06wqrk2qum8x5w";

const cbor = (d: unknown) => serializeData(d as never);

describe("datum round-trips (TS encode -> CBOR -> TS decode)", () => {
  const vault: VaultDatum = {
    kind: "Liquidation",
    rightHolder: { kind: "key", hash: "aa".repeat(28) },
    rightPayout: OWNER,
    taker: TAKER,
    takerCred: { kind: "key", hash: "bb".repeat(28) },
    lockedAsset: ADA,
    lockedQty: 1_000_000_000n,
    strikeAsset: { policy: "01".repeat(28), name: "5553444d" },
    strikeQty: 420_000_000n,
    feeQty: 8_400_000n,
    protocolFeeQty: 840_000n,
    opensAt: 1_700_000_000_000,
    expiresAt: 1_700_003_600_000,
    vaultId: "cd".repeat(32),
  };

  it("VaultDatum", () => {
    const back = decodeVaultDatum(cbor(vaultDatumData(vault)), 0);
    expect(back.kind).toBe("Liquidation");
    expect(back.rightPayout).toBe(OWNER);
    expect(back.taker).toBe(TAKER);
    expect(back.strikeQty).toBe(vault.strikeQty);
    expect(back.expiresAt).toBe(vault.expiresAt);
    expect(back.vaultId).toBe(vault.vaultId);
    expect(back.strikeAsset).toEqual(vault.strikeAsset);
  });

  it("OracleDatum", () => {
    const o = { asset: ADA, quote: vault.strikeAsset, priceNum: 500_000n, priceDen: 1_000_000n, updatedAt: 42 };
    expect(decodeOracleDatum(cbor(oracleDatumData(o)))).toEqual(o);
  });

  it("MarketDatum (Pool and Loan)", () => {
    expect(decodeMarketDatum(cbor(poolDatumData()), 0)).toEqual({ kind: "Pool" });
    const loan: LoanDatum = {
      owner: { kind: "key", hash: "aa".repeat(28) },
      ownerAddr: OWNER,
      collateralLovelace: 5_000_000n,
      debtUsdm: 1_000_000n,
      liqThresholdBps: 8000n,
      loanId: "ee".repeat(32),
    };
    const back = decodeMarketDatum(cbor(marketLoanDatumData(loan)), 0);
    expect(back).toEqual({ kind: "Loan", loan });
    expect(cbor(loanDatumData(loan))).not.toEqual(cbor(marketLoanDatumData(loan)));
  });

  it("Address encoding agrees with the contracts-library encoder", () => {
    const j = deserializeDatum<any>(cbor(addressToData(TAKER)));
    expect(decAddress(j, 0)).toBe(TAKER);
  });
});

describe("math parity with on-chain/lib/gb/math.ak", () => {
  it("strike and fee round up in the taker's favour", () => {
    expect(strikeOf(1_000_001n, 500n)).toBe(1_050_002n); // same constant as Aiken test strike_rounds_up
    expect(bpsCeil(1n, 200n)).toBe(1n); // fee_rounds_up
  });
  it("health boundary", () => {
    expect(isUnhealthy(80n, 100n, 8000n)).toBe(false);
    expect(isUnhealthy(81n, 100n, 8000n)).toBe(true);
  });
  it("collateral value", () => {
    expect(valueInQuote(1_000_000_000n, 300_000n, 1_000_000n)).toBe(300_000_000n);
  });
});

describe("on/off-chain id derivation", () => {
  it("matches the Aiken golden value (test id_matches_offchain_derivation)", () => {
    expect(resolveDataHash(mConStr0(["00".repeat(32), 0]))).toBe(
      "a2e5e227858e84f1a8f9b0c1246e6cbc9336d707d43ba43d0e1cb7c51c45f4c9",
    );
  });
});

describe("script derivation", () => {
  const d: Deployment = {
    network: "preprod",
    settings: { seedUtxo: { txHash: "11".repeat(32), outputIndex: 0 }, authKeyHash: "aa".repeat(28), applyDelay: 3_600_000 },
    adminKeyHash: "aa".repeat(28),
    oracle: { seedUtxo: { txHash: "22".repeat(32), outputIndex: 1 }, tokenName: ORACLE_NAME_HEX },
    liqThresholdBps: 8000,
    windowMs: 3_600_000,
  };

  it("derives every script and is deterministic", () => {
    const a = deriveScripts(d, 0);
    const b = deriveScripts(d, 0);
    expect(a.market!.hash).toBe(b.market!.hash);
    expect(a.vault.address.startsWith("addr_test")).toBe(true);
    const hashes = [a.vault.hash, a.market!.hash, a.oracle!.hash, a.right.hash, a.usdm.hash, a.oracle!.nft.hash];
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("market scripts depend on the oracle and on the window", () => {
    const a = deriveScripts(d, 0).market!.hash;
    expect(deriveScripts({ ...d, windowMs: 60_000 }, 0).market!.hash).not.toBe(a);
    expect(deriveScripts({ ...d, oracle: { ...d.oracle!, tokenName: "00" } }, 0).market!.hash).not.toBe(a);
  });

  it("bundled blueprint has all six validators", () => {
    expect(Object.keys(getBundledValidators()).sort()).toEqual(
      ["buybackRight", "buybackVault", "lendingMarket", "priceOracle", "uniqueNft", "usdmToken"],
    );
  });
});

