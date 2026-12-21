// Day 0: a real Jupiter swap, signed by the vault's program address through the relay, on a surfpool
// mainnet fork. Nothing here touches mainnet: quotes come from Jupiter's public API, the transaction goes to
// the local fork only.
//
//   node swap.mjs <relay program id> <payer keypair.json> [maxAccounts] [lamports] [output mint]

import fs from "node:fs";
import {
  AddressLookupTableAccount, ComputeBudgetProgram, Connection, Keypair, PublicKey,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

const RPC = "http://127.0.0.1:8899";
const JUP_API = "https://lite-api.jup.ag/swap/v1";
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const [programArg, payerPath, maxAccountsArg, lamportsArg, outArg] = process.argv.slice(2);
const USDC = new PublicKey(outArg ?? USDC_MINT); // the output mint (USDC unless given)
const program = new PublicKey(programArg);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(payerPath, "utf8"))));
const maxAccounts = Number(maxAccountsArg ?? 30);
const amount = Number(lamportsArg ?? 10_000_000);
const conn = new Connection(RPC, "confirmed");

const [vault, bump] = PublicKey.findProgramAddressSync([Buffer.from("lumi")], program);
const vaultWsol = getAssociatedTokenAddressSync(WSOL, vault, true);
const vaultUsdc = getAssociatedTokenAddressSync(USDC, vault, true);

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}

async function tokenBalance(acc) {
  try { return BigInt((await conn.getTokenAccountBalance(acc)).value.amount); } catch { return 0n; }
}

// 1. The vault holds 1 wrapped SOL and an empty USDC account (surfpool cheatcodes).
await rpc("surfnet_setTokenAccount", [vault.toBase58(), WSOL.toBase58(), { amount: 1_000_000_000 }, TOKEN.toBase58()]);
await rpc("surfnet_setTokenAccount", [vault.toBase58(), USDC.toBase58(), { amount: 0 }, TOKEN.toBase58()]);

// 2. A real route from Jupiter, for the vault as the swapping wallet.
const quote = await fetch(
  `${JUP_API}/quote?inputMint=${WSOL}&outputMint=${USDC}&amount=${amount}&slippageBps=100&maxAccounts=${maxAccounts}`,
).then((r) => r.json());
if (!quote.outAmount) throw new Error("quote: " + JSON.stringify(quote));
const si = await fetch(`${JUP_API}/swap-instructions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({
    quoteResponse: quote, userPublicKey: vault.toBase58(), wrapAndUnwrapSol: false,
    skipUserAccountsRpcCalls: true, dynamicComputeUnitLimit: false,
  }),
}).then((r) => r.json());
if (!si.swapInstruction) throw new Error("swap-instructions: " + JSON.stringify(si));
const jup = si.swapInstruction;
const jupProgram = new PublicKey(jup.programId);
const route = quote.routePlan.map((p) => p.swapInfo.label).join(" > ");

// 3. Wrap it in the relay: unique accounts [vault, Jupiter, …], then (index, flags) for each of Jupiter's.
const keys = [vault.toBase58(), jupProgram.toBase58()];
const writable = [false, false];
const pairs = [];
for (const a of jup.accounts) {
  let i = keys.indexOf(a.pubkey);
  if (i < 0) { keys.push(a.pubkey); writable.push(false); i = keys.length - 1; }
  if (a.isWritable && i > 1) writable[i] = true;
  if (a.isSigner && i !== 0) throw new Error(`route needs another signer: ${a.pubkey}`);
  pairs.push(i, (a.isWritable ? 1 : 0) | (a.isSigner ? 2 : 0));
}
const jupData = Buffer.from(jup.data, "base64");
const data = Buffer.concat([Buffer.from([0, bump, jup.accounts.length]), Buffer.from(pairs), jupData]);
const relay = new TransactionInstruction({
  programId: program,
  keys: keys.map((k, i) => ({ pubkey: new PublicKey(k), isSigner: false, isWritable: writable[i] })),
  data,
});

const alts = [];
for (const addr of si.addressLookupTableAddresses ?? []) {
  const a = (await conn.getAddressLookupTable(new PublicKey(addr))).value;
  if (a) alts.push(a);
}
const { blockhash } = await conn.getLatestBlockhash();
const msg = new TransactionMessage({
  payerKey: payer.publicKey, recentBlockhash: blockhash,
  instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), relay],
}).compileToV0Message(alts);
const tx = new VersionedTransaction(msg);
tx.sign([payer]);
const size = tx.serialize().length;

const before = { wsol: await tokenBalance(vaultWsol), usdc: await tokenBalance(vaultUsdc) };
const sim = await conn.simulateTransaction(tx, { sigVerify: false });
let sig = null;
if (!sim.value.err) {
  sig = await conn.sendTransaction(tx, { skipPreflight: true });
  await conn.confirmTransaction(sig, "confirmed");
}
const after = { wsol: await tokenBalance(vaultWsol), usdc: await tokenBalance(vaultUsdc) };

console.log(JSON.stringify({
  route, maxAccounts, quotedOut: quote.outAmount,
  jupiterMetas: jup.accounts.length, relayAccounts: keys.length, relayDataBytes: data.length, txBytes: size,
  computeUnits: sim.value.unitsConsumed, error: sim.value.err,
  spentLamports: (before.wsol - after.wsol).toString(), gotUsdc: (after.usdc - before.usdc).toString(),
  logTail: sim.value.err ? sim.value.logs?.slice(-6) : undefined,
}, null, 2));
