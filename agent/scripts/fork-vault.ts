// The whole vault against real Jupiter routes, on a local surfpool fork of mainnet. Nothing is sent to mainnet.
//   surfpool start --no-tui --rpc-url <mainnet rpc>   then   npx tsx scripts/fork-vault.ts <lumi-mainnet.so> <fee owner>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount } from "@solana/web3.js";
import { TOKEN, TOKEN_2022, ataOf, openAtaIx, vaultSwap, type Mint } from "@lumi/shared/jupiter";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8899";
const [so, feeArg] = process.argv.slice(2);
const feeOwner = new PublicKey(feeArg);
const conn = new Connection(RPC, { commitment: "confirmed", wsEndpoint: RPC.replace("http", "ws").replace(/\d+$/, (p) => String(p === "8899" ? 8900 : Number(p) + 50)) });
const pk = (s: string) => new PublicKey(s);
const T: Record<string, Mint> = {
  USDC: { mint: pk("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), program: TOKEN },
  SOL: { mint: pk("So11111111111111111111111111111111111111112"), program: TOKEN },
  JUP: { mint: pk("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"), program: TOKEN },
  USELESS: { mint: pk("Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk"), program: TOKEN },
  MIHAO: { mint: pk("4CxjZyMNoF1p6eXHXHv1TWpS2X47CuUmLwtGe18spump"), program: TOKEN_2022 },
  LAMPORT: { mint: pk("D4CzGsZgusVj2K8R1its5H8WWdo9mazbDwBc6qvsmfun"), program: TOKEN_2022 },
  INSTAR: { mint: pk("9pxxZhzPLxn8ANm5oYd5zeMMBnW6K6uLWqHTTwGCpump"), program: TOKEN_2022 },
  SOLC: { mint: pk("9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC"), program: TOKEN_2022 },
};
// market makers that price from live feeds: a frozen fork makes their quotes stale
const LIVE_PRICED = "BisonFi,Scorch,HumidiFi,SolFi V2,TesseraV,ZeroFi,GoonFi V2,AlphaQ,Aquifer,Quantum,Kipseli,Archer,Obsidian,Denali,BinaryFi,Flint,Hadron,Quay,Riptide,WhaleStreet,JupiterRfqV2,Deriverse,TaurusFi";
let fails = 0;
const check = (n: string, ok: boolean, x = "") => { console.log(ok ? "PASS" : "FAIL", n, x); if (!ok) fails++; };
async function rpc(method: string, params: unknown[]) {
  const r = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const bal = async (a: PublicKey) => { const i = await conn.getAccountInfo(a); return i ? i.data.readBigUInt64LE(64) : 0n; };

async function send(ixs: TransactionInstruction[], signers: Keypair[], tables: AddressLookupTableAccount[] = []) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signers[0].publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs] }).compileToV0Message(tables));
  tx.sign(signers);
  const bytes = tx.serialize().length;
  const sim = await conn.simulateTransaction(tx);
  if (sim.value.err) return { err: JSON.stringify(sim.value.err), cu: sim.value.unitsConsumed, bytes, logs: sim.value.logs ?? [] };
  const sig = await conn.sendTransaction(tx, { skipPreflight: true });
  const r = await conn.confirmTransaction(sig, "confirmed");
  return { err: r.value.err ? JSON.stringify(r.value.err) : null, cu: sim.value.unitsConsumed, bytes, logs: [] as string[] };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumi-fork-"));
  const [owner, agent, prog, state] = [0, 0, 0, 0].map(() => Keypair.generate());
  for (const k of [owner, agent]) await rpc("surfnet_setAccount", [k.publicKey.toBase58(), { lamports: 20_000_000_000 }]);
  fs.writeFileSync(`${dir}/o.json`, JSON.stringify([...owner.secretKey]));
  fs.writeFileSync(`${dir}/p.json`, JSON.stringify([...prog.secretKey]));
  execFileSync(process.env.SOLANA_BIN ?? "solana", ["program", "deploy", so, "--url", RPC, "--keypair", `${dir}/o.json`, "--program-id", `${dir}/p.json`, "--use-rpc"], { stdio: "pipe" });
  const program = prog.publicKey;
  const [authority, bump] = PublicKey.findProgramAddressSync([Buffer.from("lumi"), state.publicKey.toBuffer()], program);
  const names = Object.keys(T);
  const limits = Buffer.concat([u64(50_000_000n), u64(1_000_000_000n), u64(5000n), agent.publicKey.toBuffer(), ...names.map((n) => T[n].mint.toBuffer())]);
  const o = await send([
    SystemProgram.createAccount({ fromPubkey: owner.publicKey, newAccountPubkey: state.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(432), space: 432, programId: program }),
    openAtaIx(owner.publicKey, authority, T.USDC),
    new TransactionInstruction({ programId: program, data: Buffer.concat([Buffer.from([0, bump, names.length, 0, 0, 0, 0, 0]), limits]), keys: [
      { pubkey: owner.publicKey, isSigner: true, isWritable: true }, { pubkey: state.publicKey, isSigner: true, isWritable: true },
      { pubkey: authority, isSigner: false, isWritable: false }, { pubkey: T.USDC.mint, isSigner: false, isWritable: false },
      { pubkey: ataOf(authority, T.USDC), isSigner: false, isWritable: true }, { pubkey: TOKEN, isSigner: false, isWritable: false } ] }),
    openAtaIx(owner.publicKey, feeOwner, T.USDC),
  ], [owner, state]);
  check("open a vault with 8 tokens", !o.err, o.err ?? `${o.bytes} bytes`);
  await rpc("surfnet_setTokenAccount", [authority.toBase58(), T.USDC.mint.toBase58(), { amount: 500_000_000 }, TOKEN.toBase58()]);

  const trade = async (a: string, b: string, amount: bigint) => {
    const s = await vaultSwap(conn, { program, agent: agent.publicKey, state: state.publicKey, authority, input: T[a], output: T[b], base: T.USDC, feeOwner, amount, slippageBps: 300, excludeDexes: LIVE_PRICED });
    const r = await send([openAtaIx(agent.publicKey, authority, T[b]), s.ix], [agent], s.tables);
    return { ...s, ...r };
  };
  const usdc = ataOf(authority, T.USDC);
  const fee = ataOf(feeOwner, T.USDC);
  const code = (r: { err: string | null }) => Number(r.err?.match(/"Custom":(\d+)/)?.[1] ?? -1);

  // TEST_TOKENS=SOL,JUP trades only those: every local trade moves the fork away from the live quotes
  const testing = (process.env.TEST_TOKENS ?? names.slice(1).join(",")).split(",");
  const caps = async () => {
    const over = await trade("USDC", "SOL", 60_000_000n);
    check("a $60 buy is refused by the $50 cap", code(over) === 7, over.err ?? "went through");
    const first = await trade("USDC", "SOL", 25_000_000n);
    check("buy SOL", !first.err, first.err ?? first.route);
    const much = await trade("SOL", "USDC", ((await bal(ataOf(authority, T.SOL))) * 9n) / 10n);
    check("selling 90% is refused by the 50% cap", code(much) === 9, much.err ?? "went through");
  };
  await caps();
  for (const n of testing) {
    for (const side of ["buy", "sell"] as const) {
      try {
        const tok = ataOf(authority, T[n]);
        const [u0, f0, t0] = [await bal(usdc), await bal(fee), await bal(tok)];
        const r = side === "buy" ? await trade("USDC", n, 25_000_000n) : await trade(n, "USDC", t0 / 2n);
        const [u1, f1, t1] = [await bal(usdc), await bal(fee), await bal(tok)];
        const f = f1 - f0;
        const ok = !r.err && (side === "buy" ? u0 - u1 === 25_050_000n && f === 50_000n && t1 > t0 : t0 - t1 === t0 / 2n && u1 > u0 && f === ((u1 - u0 + f) * 20n) / 10000n);
        check(`${side} ${n}`, ok, `${r.route} | ${r.accounts} accounts, ${r.bytes} bytes, ${r.cu} CU${r.err ? " | " + r.err + " " + r.logs.slice(-3).join(" / ") : ""}`);
      } catch (e) { check(`${side} ${n}`, false, String((e as Error).message).slice(0, 200)); }
    }
  }
  const pause = (p: number) => new TransactionInstruction({ programId: program, data: Buffer.from([2, p]), keys: [{ pubkey: owner.publicKey, isSigner: true, isWritable: false }, { pubkey: state.publicKey, isSigner: false, isWritable: true }] });
  await send([pause(1)], [owner]);
  const paused = await trade("USDC", "SOL", 10_000_000n);
  check("a paused vault refuses to trade", code(paused) === 3, paused.err ?? "went through");
  for (const n of new Set(["USDC", "SOL", ...testing])) {
    const from = ataOf(authority, T[n]);
    const a = await bal(from);
    const r = await send([openAtaIx(owner.publicKey, owner.publicKey, T[n]), new TransactionInstruction({ programId: program, data: Buffer.concat([Buffer.from([3, 0, 0, 0, 0, 0, 0, 0]), u64(a)]), keys: [
      { pubkey: owner.publicKey, isSigner: true, isWritable: false }, { pubkey: state.publicKey, isSigner: false, isWritable: false }, { pubkey: authority, isSigner: false, isWritable: false },
      { pubkey: T[n].mint, isSigner: false, isWritable: false }, { pubkey: from, isSigner: false, isWritable: true }, { pubkey: ataOf(owner.publicKey, T[n]), isSigner: false, isWritable: true }, { pubkey: T[n].program, isSigner: false, isWritable: false } ] })], [owner]);
    check(`the owner withdraws all ${n}, while paused`, !r.err && a > 0n && (await bal(from)) === 0n && (await bal(ataOf(owner.publicKey, T[n]))) === a, r.err ?? "");
  }
  fs.rmSync(dir, { recursive: true });
  console.log(fails ? `${fails} failed` : "all passed");
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.error(e.stderr?.toString() ?? e); process.exit(1); });
