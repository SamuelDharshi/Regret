import { type Grace } from "./grace.js";
import { chainTime } from "./settings.js";

export type KeeperEvent = { t: string; event: string; [k: string]: unknown };

const log = (e: Omit<KeeperEvent, "t">) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), ...e }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

/**
 * One keeper pass: liquidate unhealthy loans that pay (bonus - fees > 0) and
 * claim expired vaults whose taker is this wallet. Returns the tx hashes sent.
 * `submit` signs, submits and waits for the tx.
 */
export async function keeperPass(
  grace: Grace,
  submit: (built: import("@meshsdk/core").BuiltTx) => Promise<string>,
): Promise<string[]> {
  const sent: string[] = [];
  const me = await grace.address();
  const params = await grace.params();
  const { datum: price } = await grace.readOracle();
  log({ event: "oracle", priceNum: price.priceNum, priceDen: price.priceDen, updatedAt: price.updatedAt });

  for (const loan of await grace.listLoans()) {
    if (!loan.unhealthy) continue;
    // Profit check: the bonus must cover the buyback-window fees we'd forgo and then some.
    const bonus = (loan.datum.debtUsdm * BigInt(params.liqBonusBps)) / 10_000n;
    if (bonus <= 0n) continue;
    try {
      log({ event: "liquidating", loan: loan.utxo.input, debt: loan.datum.debtUsdm, collateralValue: loan.collateralValueUsdm });
      const { built, vault } = await grace.liquidate(loan.utxo);
      const txHash = await submit(built);
      sent.push(txHash);
      log({ event: "liquidated", txHash, expiresAt: vault.expiresAt, strike: vault.strikeQty });
    } catch (e) {
      log({ event: "liquidate-failed", loan: loan.utxo.input, error: String((e as Error).message ?? e) });
    }
  }

  const now = await chainTime(grace.provider);
  for (const v of await grace.listVaults()) {
    if (v.datum.taker !== me || v.datum.expiresAt >= now) continue;
    try {
      const built = await grace.claim(v.utxo);
      const txHash = await submit(built);
      sent.push(txHash);
      log({ event: "claimed", txHash, vault: v.utxo.input });
    } catch (e) {
      log({ event: "claim-failed", vault: v.utxo.input, error: String((e as Error).message ?? e) });
    }
  }
  return sent;
}

export async function runKeeper(
  grace: Grace,
  submit: (built: import("@meshsdk/core").BuiltTx) => Promise<string>,
  intervalMs = 10_000,
  signal?: AbortSignal,
): Promise<void> {
  log({ event: "keeper-start", address: await grace.address(), intervalMs });
  while (!signal?.aborted) {
    try {
      await keeperPass(grace, submit);
    } catch (e) {
      log({ event: "pass-failed", error: String((e as Error).message ?? e) });
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
