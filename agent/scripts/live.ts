// Does the live mainnet program answer as it should? Only simulates; signs and sends nothing.
//   SOLANA_RPC=<mainnet rpc> npx tsx scripts/live.ts <any funded wallet address>
import { Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { mainnet, type Limits } from "@lumi/shared/vault";

const { PROGRAM, FEE_OWNER, connection, units, openIxs, configureIx, pauseIx, ataFor } = mainnet;
const conn = connection();
const payer = new PublicKey(process.argv[2]);
const state = Keypair.generate();
const limits: Limits = { maxBuy: units("USDC", 7), dailyBuy: units("USDC", 16), maxSellBps: 5000n, allowed: ["USDC", "SOL", "JUP"] };
let bad = 0;
async function check(name: string, ixs: TransactionInstruction[], want: "ok" | "refused") {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer;
  const r = (await conn.simulateTransaction(tx)).value;
  const got = r.err ? "refused" : "ok";
  if (got !== want) bad++;
  const ran = (r.logs ?? []).some((l) => l.startsWith(`Program ${PROGRAM} invoke`));
  console.log(got === want && ran ? "PASS" : "FAIL", name, `(${got}${r.err ? " " + JSON.stringify(r.err) : ""}, ${r.unitsConsumed} units)`);
  if (!ran) bad++;
}
const open = await openIxs(conn, payer, state, limits, Keypair.generate().publicKey);
await check("open a vault", open, "ok");
await check("open it, then pause it", [...open, pauseIx(payer, state.publicKey, true)], "ok");
await check("a daily limit can be changed by the owner", [...open, configureIx(payer, state.publicKey, { ...limits, dailyBuy: units("USDC", 20) }, payer)], "ok");
await check("pausing a vault that isn't there", [pauseIx(payer, state.publicKey, true)], "refused");
console.log("fee wallet's USDC account:", (await conn.getAccountInfo(ataFor(FEE_OWNER, "USDC"))) ? "open" : "not open yet");
console.log(bad ? `${bad} failed` : "all passed");
process.exit(bad ? 1 : 0);
