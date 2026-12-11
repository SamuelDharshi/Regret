import { MeshWallet, output } from "@meshsdk/core";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { config as loadDotenv } from "dotenv";

import { Grace } from "./grace.js";
import { createProvider, resolveNetwork, topupOnDevnet, waitForTx, waitUntil } from "./node.js";
import { type Deployment, ORACLE_NAME_HEX } from "./scripts.js";
import { launchSettings } from "./settings.js";

// End-to-end flow of PRD §9.4 against a real chain: a Yaci devnet (INDEXER_URL
// in ../.env, written by `just -f devnet/Justfile dev`). Every step is a real
// transaction validated by the real node; nothing is simulated. Skips when no
// devnet is configured.
if (existsSync("../.env")) loadDotenv({ path: "../.env" });
const INDEXER_URL = (process.env.INDEXER_URL ?? "").trim();
const ADMIN_URL = (process.env.YACI_ADMIN_URL ?? "").trim() || undefined;

const U = (x: number) => BigInt(Math.round(x * 1_000_000));

describe.skipIf(!INDEXER_URL)("grace buyback e2e (devnet)", () => {
  it(
    "liquidate -> buy back; liquidate -> expire -> claim; exercise after expiry fails",
    async () => {
      const provider = createProvider({ kind: "yaci", url: INDEXER_URL, adminUrl: ADMIN_URL });
      const mk = async () => {
        const w = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
        });
        await w.init();
        return w;
      };
      const [op, borrower, liq] = [await mk(), await mk(), await mk()];
      const addr = async (w: MeshWallet) => w.getChangeAddress();
      for (const w of [op, borrower, liq]) await topupOnDevnet(provider, await addr(w), "10000");
      await new Promise((r) => setTimeout(r, 5000));
      const network = await resolveNetwork({ network: "preview", networkId: 0, provider: { kind: "yaci", url: INDEXER_URL }, mnemonic: [] }, provider);
      const go = async (b: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }, w: MeshWallet) => {
        await b.sign();
        await b.submit();
        await waitForTx(provider, b.txHash, await addr(w));
      };

      // 1. settings -> oracle (1 ADA = 0.50 USDM) -> usdm -> pool -> borrow
      const params = {
        pauseProtocol: false, minWindowMs: 30_000, maxWindowMs: 3_600_000, liqBonusBps: 500, buybackFeeBps: 200,
        protocolFeeBps: 20, treasury: await addr(op), maxOracleAgeMs: 300_000,
      };
      const { built, deployment: settings } = await launchSettings({ provider, wallet: op, network, applyDelay: 0, params });
      await go(built, op);
      const base: Deployment = { network: "devnet", settings, adminKeyHash: settings.authKeyHash, liqThresholdBps: 8000, windowMs: 60_000 };
      const seed = (await provider.fetchAddressUTxOs(await addr(op))).find((u) => u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) > 50_000_000n)!;
      const { built: ob, deployment } = await Grace.initOracle({ provider, network, wallet: op, deployment: base, seedUtxo: seed, tokenName: ORACLE_NAME_HEX, priceMicroUsdmPerAda: 500_000n });
      await go(ob, op);

      const gOp = new Grace({ provider, network, wallet: op, deployment });
      const gB = new Grace({ provider, network, wallet: borrower, deployment });
      const gL = new Grace({ provider, network, wallet: liq, deployment });

      await go(await gOp.mintUsdm(U(100_000)), op);
      await go(await gOp.poolInit(U(10_000)), op);
      // Liquidator needs USDM to repay debt; borrower needs USDM to buy back.
      const usdm = gOp.scripts.usdm.unit;
      await go(await gOp.builder.build([output({ address: await addr(liq), value: { lovelace: U(5), [usdm]: U(2_000) } })], { payer: op }), op);
      await go(await gOp.builder.build([output({ address: await addr(borrower), value: { lovelace: U(5), [usdm]: U(2_000) } })], { payer: op }), op);

      const open = async (ada: number, debt: number) => {
        await go(await gB.borrow(U(ada), U(debt)), borrower);
        const loans = await gB.listLoans();
        return loans[loans.length - 1];
      };
      const loan1 = await open(1000, 300); // 1000 ADA * 0.50 = 500 USDM; 300/500 = 60% < 70%

      // 2. crash price -> liquidate -> vault exists
      await go(await gOp.setPrice(300_000n), op);
      const { built: lb } = await gL.liquidate((await gL.listLoans()).find((l) => l.datum.loanId === loan1.datum.loanId)!.utxo);
      await go(lb, liq);
      let vaults = await gB.listVaults();
      expect(vaults).toHaveLength(1);
      expect(vaults[0].datum.strikeQty).toBeGreaterThan(U(300));

      // 3. recover price -> owner exercises -> collateral back, taker paid strike + fee
      await go(await gOp.setPrice(480_000n), op);
      const takerUsdmBefore = BigInt((await provider.fetchAddressUTxOs(await addr(liq))).flatMap((u) => u.output.amount).filter((a) => a.unit === usdm).reduce((s, a) => s + BigInt(a.quantity), 0n));
      await go(await gB.exercise(vaults[0].utxo), borrower);
      expect(await gB.listVaults()).toHaveLength(0);
      const takerUsdmAfter = BigInt((await provider.fetchAddressUTxOs(await addr(liq))).flatMap((u) => u.output.amount).filter((a) => a.unit === usdm).reduce((s, a) => s + BigInt(a.quantity), 0n));
      expect(takerUsdmAfter - takerUsdmBefore).toBe(vaults[0].datum.strikeQty + vaults[0].datum.feeQty);

      // 4. second loan: liquidate -> wait past expiry -> taker claims
      await go(await gOp.setPrice(500_000n), op);
      const loan2 = await open(1000, 300);
      await go(await gOp.setPrice(300_000n), op);
      const { built: lb2 } = await gL.liquidate((await gL.listLoans()).find((l) => l.datum.loanId === loan2.datum.loanId)!.utxo);
      await go(lb2, liq);
      vaults = await gB.listVaults();
      const v2 = vaults[0];
      await waitUntil(provider, v2.datum.expiresAt + 3000);

      // 5. negative: owner's exercise after expiry must fail (fails at build: script evaluation / window check)
      await expect(gB.exercise(v2.utxo)).rejects.toThrow();
      await go(await gL.claim(v2.utxo), liq);
      expect(await gB.listVaults()).toHaveLength(0);
    },
    30 * 60_000,
  );
});
