// The agent end to end on devnet, against a running agent (npm start):
//   [E2E_TOKENS=SYM,SYM] npx tsx scripts/e2e.ts <payer keypair json> [agent url]
// A fresh owner opens a vault with test USDC, signs a plan, hands trading to the agent, and waits for the
// agent's first trade. Then the owner pauses (the agent must stop) and takes trading back.
import fs from "node:fs";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction, type TransactionInstruction } from "@solana/web3.js";
import { configureIx, connection, depositIxs, faucetIxs, loadVault, openIxs, pauseIx, units, type Limits } from "@lumi/shared/vault";

const conn = connection();
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.argv[2], "utf8"))));
const API = process.argv[3] ?? "http://localhost:8787";
const owner = Keypair.generate();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(ok ? "PASS" : "FAIL", name, extra);
  if (!ok) fail++;
};
const send = (ixs: TransactionInstruction[], signers: Keypair[]) =>
  sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });

const info = (await (await fetch(`${API}/agent`)).json()) as { address: string };
const { PublicKey } = await import("@solana/web3.js");
const agent = new PublicKey(info.address);
console.log("agent", info.address);

await send([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 0.03 * LAMPORTS_PER_SOL })], [payer]);
await send(await faucetIxs(owner.publicKey, "USDC", units("USDC", 300)), [owner]);
// E2E_TOKENS=USELESS,MIHAO picks the tokens the vault allows (default SOL and JUP)
const picks = (process.env.E2E_TOKENS?.split(",") ?? ["SOL", "JUP"]) as Limits["allowed"];
const limits: Limits = { maxBuy: units("USDC", 40), dailyBuy: units("USDC", 100), maxSellBps: 5000n, allowed: ["USDC", ...picks] };
const state = Keypair.generate();
await send(await openIxs(conn, owner.publicKey, state, limits, owner.publicKey), [owner, state]);
let v = (await loadVault(conn, state.publicKey))!;
await send(depositIxs(owner.publicKey, v, "USDC", units("USDC", 200)), [owner]);
console.log("vault", state.publicKey.toBase58());

// a plan signed by someone else must be refused
const msg = (goal: string) => `Lumi plan\nvault: ${state.publicKey.toBase58()}\ngoal: ${goal}\ntime: ${Date.now()}`;
const post = async (m: string, kp: Keypair) =>
  fetch(`${API}/plans`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: m, signature: bs58.encode(nacl.sign.detached(new TextEncoder().encode(m), kp.secretKey)) }) });
check("a stranger can't set the plan", (await post(msg("bold"), Keypair.generate())).status === 403);
check("the owner sets the plan", (await post(msg("swing"), owner)).ok);

await send([configureIx(owner.publicKey, state.publicKey, limits, agent)], [owner]);
console.log("handed to the agent; waiting for its first trade…");
type Ev = { kind: string; sym: string; usd: number; sig: string; why: string };
let events: Ev[] = [];
for (let i = 0; i < 24 && !events.some((e) => e.kind === "buy"); i++) {
  await sleep(5000);
  events = ((await (await fetch(`${API}/vaults/${state.publicKey.toBase58()}/events`)).json()) as { events: Ev[] }).events;
}
const buy = events.find((e) => e.kind === "buy");
check("the agent bought within its limits", !!buy && buy.usd <= 40, buy ? `$${buy.usd.toFixed(2)} of ${buy.sym}: ${buy.why}` : "");
v = (await loadVault(conn, state.publicKey))!;
check("the vault counted it", v.spent > 0n && v.spent <= units("USDC", 40), `spent ${Number(v.spent) / 1e6}`);

await send([pauseIx(owner.publicKey, state.publicKey, true)], [owner]);
const before = events.length;
await sleep(Number(process.env.E2E_WAIT_MS ?? 35000)); // at least two of the agent's looks
events = ((await (await fetch(`${API}/vaults/${state.publicKey.toBase58()}/events`)).json()) as { events: Ev[] }).events;
check("paused: the agent stops", events.length === before);

await send([configureIx(owner.publicKey, state.publicKey, limits, owner.publicKey)], [owner]);
v = (await loadVault(conn, state.publicKey))!;
check("the owner takes trading back", v.agent.equals(owner.publicKey));
console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
