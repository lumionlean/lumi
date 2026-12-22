/** Settings, all from the environment (Railway variables in production, a .env-free shell locally). */
import fs from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

function agentKey(): Keypair {
  const raw = process.env.AGENT_KEY ?? (process.env.AGENT_KEY_FILE ? fs.readFileSync(process.env.AGENT_KEY_FILE, "utf8") : "");
  if (!raw.trim()) throw new Error("Set AGENT_KEY (a JSON byte array or base58) or AGENT_KEY_FILE.");
  const s = raw.trim();
  return Keypair.fromSecretKey(s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s));
}

export const config = {
  agent: agentKey(),
  /** Which vaults this copy trades. Devnet and mainnet run as two services with two keys, never as one. */
  mainnet: process.env.LUMI_NETWORK === "mainnet",
  /** Wallets the mainnet agent trades for without Pro, for our own testing. Comma separated. */
  proAllow: (process.env.PRO_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  /** Postgres in production; an embedded Postgres in agent/.data when unset. */
  databaseUrl: process.env.DATABASE_URL ?? "",
  port: Number(process.env.PORT ?? 8787),
  /** The site's origin(s), comma separated, for the browser API. */
  allowOrigin: (process.env.ALLOW_ORIGIN ?? "http://localhost:5210").split(",").map((s) => s.trim()),
  tickMs: Number(process.env.TICK_MS ?? 15000),
  /** Set to "1" to decide and log without sending trades. */
  dryRun: process.env.DRY_RUN === "1",
};
