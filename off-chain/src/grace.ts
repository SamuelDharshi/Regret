import {
  type BuiltTx,
  guard,
  mConStr0,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  referenceInput,
  resolveDataHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  deserializeAddress,
} from "@meshsdk/core";
import { addressToData, slotStart } from "@contracts-library/meshjs";

import type { ChainProvider } from "./blueprint.js";
import {
  ADA,
  addCollateralRedeemer,
  borrowRedeemer,
  claimRedeemer,
  decodeMarketDatum,
  decodeOracleDatum,
  decodeVaultDatum,
  exerciseRedeemer,
  extendRedeemer,
  type GraceParams,
  isUnhealthy,
  liquidateRedeemer,
  type LoanDatum,
  loanDatumData,
  marketLoanDatumData,
  oracleDatumData,
  type OracleDatum,
  oracleUpdateRedeemer,
  poolDatumData,
  repayRedeemer,
  bpsCeil,
  strikeOf,
  type VaultDatum,
  vaultDatumData,
  valueInQuote,
  withdrawRedeemer,
} from "./datums.js";
import { LANGUAGE_VERSION } from "./blueprint.js";
import { type Deployment, type Scripts, USDM_NAME_HEX, deriveScripts } from "./scripts.js";
import { chainTime, findSettingsUtxo, ProtocolSettings } from "./settings.js";

/** Longest validity range a market tx may use (the validators cap it at 5 min). */
export const TX_TTL_MS = 120_000;
const MIN_UTXO = 2_000_000n;

export type VaultView = {
  utxo: UTxO;
  datum: VaultDatum;
  state: "open" | "expired";
  msLeft: number;
};

export type LoanView = {
  utxo: UTxO;
  datum: LoanDatum;
  collateralValueUsdm: bigint;
  unhealthy: boolean;
};

const qty = (u: UTxO, unit: string): bigint =>
  BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

export type GraceInput = {
  provider: ChainProvider;
  network: NetworkInput;
  wallet: TxWallet;
  deployment: Deployment;
};

/** Typed access to one Regret deployment: oracle, lending market, vaults. */
export class Grace {
  readonly provider: ChainProvider;
  readonly wallet: TxWallet;
  readonly deployment: Deployment;
  readonly scripts: Scripts;
  readonly builder: TxBuilder;
  readonly settings: ProtocolSettings;
  readonly networkId: number;
  private readonly network: NetworkInput;

  constructor(i: GraceInput) {
    this.provider = i.provider;
    this.wallet = i.wallet;
    this.deployment = i.deployment;
    this.network = i.network;
    this.networkId = networkConfig(i.network).networkId;
    this.scripts = deriveScripts(i.deployment, this.networkId);
    this.builder = new TxBuilder({ network: i.network, provider: i.provider });
    this.settings = new ProtocolSettings({ provider: i.provider, wallet: i.wallet, network: i.network, deployment: i.deployment.settings });
  }

  // ------------------------------------------------------------ helpers

  private get market() {
    if (!this.scripts.market) throw new Error("No oracle yet: run `oracle-init` first.");
    return this.scripts.market;
  }
  private get oracle() {
    if (!this.scripts.oracle) throw new Error("No oracle yet: run `oracle-init` first.");
    return this.scripts.oracle;
  }

  async address(): Promise<string> {
    return this.wallet.getChangeAddress();
  }

  async keyHash(): Promise<string> {
    const { pubKeyHash } = deserializeAddress(await this.address());
    return pubKeyHash;
  }

  async now(): Promise<number> {
    return slotStart(this.builder, await chainTime(this.provider));
  }

  async params(): Promise<GraceParams> {
    return (await this.settings.read()).params;
  }

  async findOracleUtxo(): Promise<UTxO> {
    const o = this.oracle;
    const utxos = await this.provider.fetchAddressUTxOs(o.address, o.nft.unit);
    const u = utxos.find((x) => x.output.plutusData);
    if (!u) throw new Error(`Oracle UTxO not found at ${o.address}`);
    return u;
  }

  async readOracle(): Promise<{ utxo: UTxO; datum: OracleDatum }> {
    const utxo = await this.findOracleUtxo();
    return { utxo, datum: decodeOracleDatum(utxo.output.plutusData!) };
  }

  private async settingsUtxo(): Promise<UTxO> {
    const u = await findSettingsUtxo(this.provider, this.settings.ref);
    if (!u) throw new Error("Settings UTxO not found");
    return u;
  }

  // ------------------------------------------------------------ USDM + oracle + pool

  /** Mint `amount` (6-decimals units) of the testnet USDM to this wallet. Operator only. */
  async mintUsdm(amount: bigint): Promise<BuiltTx> {
    const u = this.scripts.usdm;
    return this.builder.build(
      [
        mint.plutus({ script: { code: u.code, version: LANGUAGE_VERSION }, redeemer: { data: mConStr0([]) }, assets: { [USDM_NAME_HEX]: amount } }),
        guard.pubKey({ keyHash: await this.keyHash() }),
      ],
      { payer: this.wallet },
    );
  }

  /** Create the oracle NFT and lock it with the first price (micro-USDM per ADA). */
  static async initOracle(args: {
    provider: ChainProvider;
    network: NetworkInput;
    wallet: TxWallet;
    deployment: Deployment;
    seedUtxo: UTxO;
    tokenName: string;
    priceMicroUsdmPerAda: bigint;
  }): Promise<{ built: BuiltTx; deployment: Deployment }> {
    const deployment: Deployment = {
      ...args.deployment,
      oracle: { seedUtxo: { txHash: args.seedUtxo.input.txHash, outputIndex: args.seedUtxo.input.outputIndex }, tokenName: args.tokenName },
    };
    const g = new Grace({ provider: args.provider, network: args.network, wallet: args.wallet, deployment });
    const o = g.oracle;
    const updatedAt = await g.now();
    const built = await g.builder.build(
      [
        spend.pubKey({ utxo: args.seedUtxo, label: "seed" }),
        mint.plutus({ script: { code: o.nft.code, version: LANGUAGE_VERSION }, redeemer: { data: 0 }, assets: { [args.tokenName]: 1n } }),
        output({
          address: o.address,
          value: { lovelace: 3_000_000n, [o.nft.unit]: 1n },
          datum: {
            type: "inline",
            data: oracleDatumData({ asset: ADA, quote: { policy: g.scripts.usdm.policyId, name: USDM_NAME_HEX }, priceNum: args.priceMicroUsdmPerAda, priceDen: 1_000_000n, updatedAt }),
          },
          label: "oracle",
        }),
      ],
      { payer: args.wallet },
    );
    return { built, deployment };
  }

  /** Set a new price (micro-USDM per ADA). Operator only. */
  async setPrice(priceMicroUsdmPerAda: bigint): Promise<BuiltTx> {
    const o = this.oracle;
    const { utxo, datum } = await this.readOracle();
    const from = await this.now();
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: { code: o.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => oracleUpdateRedeemer(tx.output("oracle")) },
          label: "oracleIn",
        }),
        output({
          address: o.address,
          value: { lovelace: BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity), [o.nft.unit]: 1n },
          datum: { type: "inline", data: oracleDatumData({ ...datum, priceNum: priceMicroUsdmPerAda, updatedAt: from }) },
          label: "oracle",
        }),
        guard.pubKey({ keyHash: await this.keyHash() }),
        validity({ from, until: from + TX_TTL_MS }),
      ],
      { payer: this.wallet },
    );
  }

  /** Seed the lending pool with `usdm` of liquidity. */
  async poolInit(usdm: bigint): Promise<BuiltTx> {
    return this.builder.build(
      [
        output({
          address: this.market.address,
          value: { lovelace: MIN_UTXO, [this.scripts.usdm.unit]: usdm },
          datum: { type: "inline", data: poolDatumData() },
          label: "pool",
        }),
      ],
      { payer: this.wallet },
    );
  }

  // ------------------------------------------------------------ lending

  private async marketUtxos(): Promise<UTxO[]> {
    return (await this.provider.fetchAddressUTxOs(this.market.address)).filter((u) => u.output.plutusData);
  }

  async listPools(): Promise<UTxO[]> {
    return (await this.marketUtxos()).filter((u) => decodeMarketDatum(u.output.plutusData!, this.networkId).kind === "Pool");
  }

  async listLoans(): Promise<LoanView[]> {
    const { datum: price } = await this.readOracle();
    const out: LoanView[] = [];
    for (const u of await this.marketUtxos()) {
      const d = decodeMarketDatum(u.output.plutusData!, this.networkId);
      if (d.kind !== "Loan") continue;
      const cv = valueInQuote(d.loan.collateralLovelace, price.priceNum, price.priceDen);
      out.push({ utxo: u, datum: d.loan, collateralValueUsdm: cv, unhealthy: isUnhealthy(d.loan.debtUsdm, cv, BigInt(this.deployment.liqThresholdBps)) });
    }
    return out;
  }

  /** Open a loan: lock `collateralLovelace` and borrow `debtUsdm` from the pool. */
  async borrow(collateralLovelace: bigint, debtUsdm: bigint): Promise<BuiltTx> {
    const unit = this.scripts.usdm.unit;
    const pool = (await this.listPools()).find((u) => qty(u, unit) >= debtUsdm);
    if (!pool) throw new Error("No pool UTxO has enough USDM liquidity (run `pool-init`).");
    const addr = await this.address();
    const keyHash = await this.keyHash();
    const ref = { txHash: pool.input.txHash, outputIndex: pool.input.outputIndex };
    const loan: LoanDatum = {
      owner: { kind: "key", hash: keyHash },
      ownerAddr: addr,
      collateralLovelace,
      debtUsdm,
      liqThresholdBps: BigInt(this.deployment.liqThresholdBps),
      loanId: resolveDataHash(mConStr0([ref.txHash, ref.outputIndex])),
    };
    const from = await this.now();
    return this.builder.build(
      [
        spend.plutus({
          utxo: pool,
          script: { code: this.market.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => borrowRedeemer(tx.output("pool"), tx.output("loan")) },
          label: "poolIn",
        }),
        output({
          address: this.market.address,
          value: { lovelace: BigInt(pool.output.amount.find((a) => a.unit === "lovelace")!.quantity), [unit]: qty(pool, unit) - debtUsdm },
          datum: { type: "inline", data: poolDatumData() },
          label: "pool",
        }),
        output({
          address: this.market.address,
          value: { lovelace: collateralLovelace },
          datum: { type: "inline", data: marketLoanDatumData(loan) },
          label: "loan",
        }),
        output({ address: addr, value: { lovelace: MIN_UTXO, [unit]: debtUsdm }, label: "borrowed" }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        referenceInput({ utxo: await this.findOracleUtxo(), label: "oracle" }),
        guard.pubKey({ keyHash }),
        validity({ from, until: from + TX_TTL_MS }),
      ],
      { payer: this.wallet },
    );
  }

  /** Repay the loan in full and take the collateral back. */
  async repay(loanUtxo: UTxO): Promise<BuiltTx> {
    const d = decodeMarketDatum(loanUtxo.output.plutusData!, this.networkId);
    if (d.kind !== "Loan") throw new Error("not a loan UTxO");
    const keyHash = await this.keyHash();
    return this.builder.build(
      [
        spend.plutus({
          utxo: loanUtxo,
          script: { code: this.market.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => repayRedeemer(tx.output("pool"), tx.output("owner")) },
          label: "loan",
        }),
        output({
          address: this.market.address,
          value: { lovelace: MIN_UTXO, [this.scripts.usdm.unit]: d.loan.debtUsdm },
          datum: { type: "inline", data: poolDatumData() },
          label: "pool",
        }),
        output({ address: d.loan.ownerAddr, value: { lovelace: d.loan.collateralLovelace }, label: "owner" }),
        guard.pubKey({ keyHash }),
      ],
      { payer: this.wallet },
    );
  }

  /** Top up a loan's collateral (anyone may). */
  async addCollateral(loanUtxo: UTxO, extraLovelace: bigint): Promise<BuiltTx> {
    const d = decodeMarketDatum(loanUtxo.output.plutusData!, this.networkId);
    if (d.kind !== "Loan") throw new Error("not a loan UTxO");
    const next: LoanDatum = { ...d.loan, collateralLovelace: d.loan.collateralLovelace + extraLovelace };
    return this.builder.build(
      [
        spend.plutus({
          utxo: loanUtxo,
          script: { code: this.market.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => addCollateralRedeemer(tx.output("loan")) },
          label: "loanIn",
        }),
        output({ address: this.market.address, value: { lovelace: next.collateralLovelace }, datum: { type: "inline", data: marketLoanDatumData(next) }, label: "loan" }),
      ],
      { payer: this.wallet },
    );
  }

  /**
   * Liquidate an unhealthy loan: pay its debt into the pool and move the whole
   * collateral into a Buyback Vault whose right-holder is the borrower.
   */
  async liquidate(loanUtxo: UTxO): Promise<{ built: BuiltTx; vault: VaultDatum }> {
    const d = decodeMarketDatum(loanUtxo.output.plutusData!, this.networkId);
    if (d.kind !== "Loan") throw new Error("not a loan UTxO");
    const loan = d.loan;
    const params = await this.params();
    const taker = await this.address();
    const takerHash = await this.keyHash();
    const from = await this.now();
    const strike = strikeOf(loan.debtUsdm, BigInt(params.liqBonusBps));
    const usdm = { policy: this.scripts.usdm.policyId, name: USDM_NAME_HEX };
    const vaultId = resolveDataHash(mConStr0([loanUtxo.input.txHash, loanUtxo.input.outputIndex]));
    const vault: VaultDatum = {
      kind: "Liquidation",
      rightHolder: loan.owner,
      rightPayout: loan.ownerAddr,
      taker,
      takerCred: { kind: "key", hash: takerHash },
      lockedAsset: ADA,
      lockedQty: loan.collateralLovelace,
      strikeAsset: usdm,
      strikeQty: strike,
      feeQty: bpsCeil(strike, BigInt(params.buybackFeeBps)),
      protocolFeeQty: bpsCeil(strike, BigInt(params.protocolFeeBps)),
      opensAt: from,
      expiresAt: from + this.deployment.windowMs,
      vaultId,
    };
    const right = this.scripts.right;
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: loanUtxo,
          script: { code: this.market.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => liquidateRedeemer(tx.output("vault"), tx.output("pool")) },
          label: "loan",
        }),
        output({ address: this.scripts.vault.address, value: { lovelace: loan.collateralLovelace }, datum: { type: "inline", data: vaultDatumData(vault) }, label: "vault" }),
        output({ address: this.market.address, value: { lovelace: MIN_UTXO, [this.scripts.usdm.unit]: loan.debtUsdm }, datum: { type: "inline", data: poolDatumData() }, label: "pool" }),
        // Informational receipt NFT for the borrower's wallet.
        mint.plutus({ script: { code: right.code, version: LANGUAGE_VERSION }, redeemer: { data: 0 }, assets: { [vaultId]: 1n } }),
        output({ address: loan.ownerAddr, value: { lovelace: MIN_UTXO, [right.policyId + vaultId]: 1n }, label: "right" }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        referenceInput({ utxo: await this.findOracleUtxo(), label: "oracle" }),
        guard.pubKey({ keyHash: takerHash }),
        validity({ from, until: from + TX_TTL_MS }),
      ],
      { payer: this.wallet },
    );
    return { built, vault };
  }

  // ------------------------------------------------------------ vaults

  async listVaults(): Promise<VaultView[]> {
    const now = await chainTime(this.provider);
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.vault.address);
    return utxos
      .filter((u) => u.output.plutusData)
      .map((utxo) => {
        const datum = decodeVaultDatum(utxo.output.plutusData!, this.networkId);
        return { utxo, datum, state: now < datum.expiresAt ? ("open" as const) : ("expired" as const), msLeft: datum.expiresAt - now };
      });
  }

  /** The right-holder buys the asset back: pays strike + fees, receives the locked asset. */
  async exercise(vaultUtxo: UTxO): Promise<BuiltTx> {
    const vd = decodeVaultDatum(vaultUtxo.output.plutusData!, this.networkId);
    const params = await this.params();
    const keyHash = await this.keyHash();
    const from = Math.max(await this.now(), vd.opensAt + 1);
    const until = Math.min(from + TX_TTL_MS, vd.expiresAt);
    if (until <= from) throw new Error("The grace window has expired.");
    const strikeUnit = vd.strikeAsset.policy + vd.strikeAsset.name || "lovelace";
    const lockedUnit = vd.lockedAsset.policy + vd.lockedAsset.name || "lovelace";
    const parts: any[] = [
      spend.plutus({
        utxo: vaultUtxo,
        script: { code: this.scripts.vault.code, version: LANGUAGE_VERSION },
        redeemer: { data: (tx) => exerciseRedeemer(tx.output("asset")) },
        label: "vault",
      }),
      output({ address: vd.rightPayout, value: lockedUnit === "lovelace" ? { lovelace: vd.lockedQty } : { [lockedUnit]: vd.lockedQty }, label: "asset" }),
      output({
        address: vd.taker,
        value: strikeUnit === "lovelace" ? { lovelace: vd.strikeQty + vd.feeQty } : { lovelace: MIN_UTXO, [strikeUnit]: vd.strikeQty + vd.feeQty },
        datum: { type: "inline", data: vd.vaultId },
        label: "taker",
      }),
      referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
      guard.pubKey({ keyHash }),
      validity({ from, until }),
    ];
    if (vd.protocolFeeQty > 0n) {
      parts.push(
        output({
          address: params.treasury,
          value: strikeUnit === "lovelace" ? { lovelace: vd.protocolFeeQty } : { lovelace: MIN_UTXO, [strikeUnit]: vd.protocolFeeQty },
          label: "treasury",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  }

  /** The taker claims the asset of an expired vault. */
  async claim(vaultUtxo: UTxO): Promise<BuiltTx> {
    const vd = decodeVaultDatum(vaultUtxo.output.plutusData!, this.networkId);
    const keyHash = await this.keyHash();
    const from = Math.max(await this.now(), vd.expiresAt + 1);
    const lockedUnit = vd.lockedAsset.policy + vd.lockedAsset.name || "lovelace";
    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.scripts.vault.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => claimRedeemer(tx.output("asset")) },
          label: "vault",
        }),
        output({ address: vd.taker, value: lockedUnit === "lovelace" ? { lovelace: vd.lockedQty } : { lovelace: MIN_UTXO, [lockedUnit]: vd.lockedQty }, label: "asset" }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash }),
        validity({ from, until: from + TX_TTL_MS }),
      ],
      { payer: this.wallet },
    );
  }

  /** The taker voluntarily lengthens the window (never past opens_at + max_window). */
  async extend(vaultUtxo: UTxO, newExpiry: number): Promise<BuiltTx> {
    const vd = decodeVaultDatum(vaultUtxo.output.plutusData!, this.networkId);
    const keyHash = await this.keyHash();
    const from = await this.now();
    const until = Math.min(from + TX_TTL_MS, vd.expiresAt);
    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.scripts.vault.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => extendRedeemer(tx.output("vault"), newExpiry) },
          label: "vaultIn",
        }),
        output({
          address: this.scripts.vault.address,
          value: Object.fromEntries(vaultUtxo.output.amount.map((a) => [a.unit, BigInt(a.quantity)])),
          datum: { type: "inline", data: vaultDatumData({ ...vd, expiresAt: newExpiry }) },
          label: "vault",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash }),
        validity({ from, until }),
      ],
      { payer: this.wallet },
    );
  }
}

export { addressToData };
export { withdrawRedeemer };
