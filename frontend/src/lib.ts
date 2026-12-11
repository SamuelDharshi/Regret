// Single import point for the browser-safe off-chain package root.
export * from "regret-off-chain";
export type BuiltTxLike = { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string };
