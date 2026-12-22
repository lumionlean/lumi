// The mainnet launch, rehearsed on a local surfpool fork of mainnet. Nothing is sent to mainnet.
//   FORK_RPC=http://127.0.0.1:9101 npx tsx scripts/rehearse.ts <agent|tokens|desk> <lumi-mainnet.so> <key dir> [SYM,SYM | wallets]
// `agent`: deploy with the real keys, then run the real agent for a customer with Pro and one without.
// `tokens`: buy and sell each token through the agent's own trading code.
// `desk`: deploy, give each wallet 1 SOL and $300, and keep an agent on port 8797 for trying the site by hand. Only the
//   first wallet has Pro. Point the site at it with VITE_MAINNET_RPC=$FORK_RPC VITE_MAINNET_AGENT_URL=http://localhost:8797.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { mainnet, type Limits, type Sym } from "@lumi/shared/vault";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8899";
if (!/^http:\/\/127\.0\.0\.1:/.test(RPC)) throw new Error("Only against a local fork.");
const [mode, so, keys, only] = process.argv.slice(2);
const { PROGRAM, FEE_OWNER, SYMS, ataFor, openAta, units, whole, balances, findVaults, loadVault, openIxs, depositIxs, withdrawIxs, configureIx, pauseIx, authorityOf, tok, mintOf, programOf, explain } = mainnet;
const conn = new Connection(RPC, "confirmed");
const load = (n: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(keys, `${n}.json`), "utf8"))));
const [deployer, program, agent] = [load("deployer"), load("program"), load("agent")];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (n: string, ok: boolean, x = "") => { console.log(ok ? "PASS" : "FAIL", n, x); if (!ok) fails++; };
async function rpc(method: string, params: unknown[]) {
  const r = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}
async function send(ixs: TransactionInstruction[], signers: Keypair[]) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw);
  for (let i = 0; i < 40; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(JSON.stringify(st.err));
    if (st) return raw.length;
    await sleep(300);
  }
  throw new Error("didn't confirm");
}
const sol = async (k: PublicKey) => (await conn.getBalance(k)) / LAMPORTS_PER_SOL;
const give = async (who: PublicKey, solAmount: number, usdc: number) => {
  await rpc("surfnet_setAccount", [who.toBase58(), { lamports: solAmount * LAMPORTS_PER_SOL }]);
  if (usdc) await rpc("surfnet_setTokenAccount", [who.toBase58(), mintOf("USDC").toBase58(), { amount: usdc * 1e6 }, programOf("USDC").toBase58()]);
};

/** Market prices. The free price API turns callers away when they're too quick, so ask again a few times. */
async function prices(list: Sym[]): Promise<Record<string, number>> {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${list.map((s) => mintOf(s)).join(",")}`);
    const d = (await r.json().catch(() => ({}))) as Record<string, { usdPrice: number } | undefined>;
    if (list.every((s) => d[mintOf(s).toBase58()]?.usdPrice)) return Object.fromEntries(list.map((s) => [s, d[mintOf(s).toBase58()]!.usdPrice]));
    if (i >= 6) throw new Error(`No market prices (HTTP ${r.status}).`);
    await sleep(2500);
  }
}

async function deploy() {
  if (!PROGRAM.equals(program.publicKey)) throw new Error("program.json isn't the program in mainnet.json");
  await give(deployer.publicKey, 0.2, 0);
  execFileSync(process.env.SOLANA_BIN ?? "solana", ["program", "deploy", so, "--url", RPC, "--keypair", path.join(keys, "deployer.json"), "--program-id", path.join(keys, "program.json"), "--use-rpc"], { stdio: "pipe" });
  await send([openAta(deployer.publicKey, FEE_OWNER, "USDC")], [deployer]);
  const info = await conn.getAccountInfo(PROGRAM);
  const left = await sol(deployer.publicKey);
  check("the program is live at its real address", !!info?.executable, `cost ${(0.2 - left).toFixed(4)} SOL, fee account included`);
}

async function open(owner: Keypair, allowed: Sym[], usdc: number) {
  const limits: Limits = { maxBuy: units("USDC", 40), dailyBuy: units("USDC", 400), maxSellBps: 5000n, allowed };
  const state = Keypair.generate();
  const before = await sol(owner.publicKey);
  const [authority] = authorityOf(state.publicKey);
  const size = await send([...(await openIxs(conn, owner.publicKey, state, limits, agent.publicKey)), ...depositIxs(owner.publicKey, { authority }, "USDC", units("USDC", usdc))], [owner, state]);
  return { v: (await loadVault(conn, state.publicKey))!, limits, size, cost: before - (await sol(owner.publicKey)) };
}

async function runAgent() {
  const [pro, free] = [Keypair.generate(), Keypair.generate()];
  await give(pro.publicKey, 1, 300);
  await give(free.publicKey, 1, 300);
  await give(agent.publicKey, 0.1, 0);
  const a = await open(pro, ["USDC", "SOL", "JitoSOL", "JUP", "RAY", "PYTH", "USELESS", "MIHAO"], 200);
  check("open a vault with 8 tokens and $200, in one transaction", a.size <= 1232, `${a.size} of 1232 bytes, ${a.cost.toFixed(4)} SOL`);
  const b = await open(free, ["USDC", "SOL"], 100);
  check("the site finds the vault by its owner", (await findVaults(conn, pro.publicKey))[0]?.address.equals(a.v.address) ?? false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumi-reh-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const API = `http://127.0.0.1:${port}`;
  const child = spawn("npx", ["tsx", "src/main.ts"], {
    detached: true,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LUMI_NETWORK: "mainnet", LUMI_FORK: "1", SOLANA_RPC: RPC, PORT: String(port), TICK_MS: "4000", PGLITE_DIR: dir, AGENT_KEY_FILE: path.join(keys, "agent.json"), PRO_ALLOW: pro.publicKey.toBase58(), JUP_EXCLUDE: process.env.JUP_EXCLUDE ?? "", JUP_SLIPPAGE_BPS: "300" },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  try {
    for (let i = 0; i < 40 && !(await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)); i++) await sleep(500);
    const info = await (await fetch(`${API}/agent`)).json();
    check("the agent says it's on mainnet", info.network === "mainnet" && info.program === PROGRAM.toBase58() && info.address === agent.publicKey.toBase58());
    check("it knows who has Pro", (await (await fetch(`${API}/pro/${pro.publicKey}`)).json()).pro === true && (await (await fetch(`${API}/pro/${free.publicKey}`)).json()).pro === false);
    type Ev = { kind: string; sym: string; usd: number; qty: number; price: number; why: string };
    const events = async (v: PublicKey) => ((await (await fetch(`${API}/vaults/${v}/events`)).json()) as { events: Ev[] }).events;
    const plan = async (v: PublicKey, k: Keypair) => {
      const m = `Lumi plan\nvault: ${v}\ngoal: swing\ntime: ${Date.now()}`;
      return (await fetch(`${API}/plans`, { method: "POST", body: JSON.stringify({ message: m, signature: bs58.encode(nacl.sign.detached(new TextEncoder().encode(m), k.secretKey)) }) })).status;
    };
    await sleep(9000);
    check("no trades before the owner signs a plan", (await events(a.v.address)).length === 0);
    check("a stranger can't sign it", (await plan(a.v.address, free)) === 403);
    const fee0 = (await balances(conn, FEE_OWNER)).USDC;
    check("the owner signs a plan", (await plan(a.v.address, pro)) === 200 && (await plan(b.v.address, free)) === 200);
    let buy: Ev | undefined;
    for (let i = 0; i < 25 && !buy; i++) {
      await sleep(1500);
      buy = (await events(a.v.address)).find((e) => e.kind === "buy" || e.kind === "error");
    }
    const [v, bal, fee1] = [(await loadVault(conn, a.v.address))!, await balances(conn, a.v.authority), (await balances(conn, FEE_OWNER)).USDC];
    const market = (await prices(["SOL"])).SOL;
    // the plan is "swing", so at most a tenth of the $200 vault
    check("the agent bought through Jupiter, inside the limits and a tenth of the vault", buy?.kind === "buy" && buy.usd <= 40 && buy.usd <= 20.01, buy ? `${buy.kind}: $${buy.usd?.toFixed(2)} of ${buy.sym}: ${buy.why}` : out.slice(-600));
    if (buy?.kind === "buy") {
      check("what it wrote down is what the vault holds", Math.abs(buy.qty - whole(buy.sym as Sym, bal[buy.sym as Sym])) < 1e-9 && Math.abs(buy.usd - whole("USDC", v.spent)) < 1e-6, `${buy.qty} ${buy.sym}`);
      check("at the market price", Math.abs(buy.price / market - 1) < 0.02, `$${buy.price.toFixed(2)} against $${market.toFixed(2)}`);
      check("0.2% went to the fee wallet", fee1 - fee0 === (v.spent * 20n) / 10000n, `$${whole("USDC", fee1 - fee0)}`);
    }
    check("the vault without Pro was left alone", (await balances(conn, b.v.authority)).USDC === units("USDC", 100) && !(await events(b.v.address)).some((e) => e.kind === "buy"));
    check("and its owner is told why", (await events(b.v.address)).some((e) => e.why.startsWith("This wallet doesn't have Pro")));

    await send([pauseIx(pro.publicKey, a.v.address, true)], [pro]);
    const n = (await events(a.v.address)).length;
    await sleep(9000);
    check("paused: the agent stops", (await events(a.v.address)).length === n);
    // the owner adds plain SOL, then takes everything out while paused
    await send(depositIxs(pro.publicKey, v, "SOL", units("SOL", 0.25)), [pro]);
    const withSol = await balances(conn, v.authority);
    check("plain SOL goes in wrapped", withSol.SOL === bal.SOL + units("SOL", 0.25));
    const sol0 = await sol(pro.publicKey);
    for (const s of SYMS) if (withSol[s] > 0n) await send(withdrawIxs(pro.publicKey, v, s, withSol[s]), [pro]);
    const [end, wallet, sol1] = [await balances(conn, v.authority), await balances(conn, pro.publicKey, true), await sol(pro.publicKey)];
    check("the owner takes everything out, while paused", SYMS.every((s) => end[s] === 0n) && wallet.USDC > units("USDC", 250), `wallet: $${whole("USDC", wallet.USDC).toFixed(2)} USDC`);
    check("and gets plain SOL back", Math.abs(sol1 - sol0 - whole("SOL", withSol.SOL)) < 0.001, `+${(sol1 - sol0).toFixed(4)} SOL`);
    await send([configureIx(pro.publicKey, v.address, a.limits, pro.publicKey)], [pro]);
    check("the owner takes trading back", (await loadVault(conn, v.address))!.agent.equals(pro.publicKey));
    const refused = await send(withdrawIxs(pro.publicKey, b.v, "USDC", 1_000_000n), [pro]).then(() => "went through", (e) => explain(e));
    check("a stranger can't withdraw from another vault", refused !== "went through", refused.slice(0, 90));
  } finally {
    process.kill(-child.pid!);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runTokens() {
  const { tradeOnMainnet, poolCost } = await import("../src/trade");
  const owner = Keypair.generate();
  await give(owner.publicKey, 1, 500);
  await give(agent.publicKey, 0.1, 0);
  const list = only.split(",") as Sym[];
  const { v } = await open(owner, ["USDC", ...list], 400);
  const now = await prices(list);
  for (const sym of list) {
    const price = now[sym];
    const pool = (await poolCost(sym)) + Number(process.env.POOL_ROOM ?? 0);
    for (const side of ["buy", "sell"] as const) {
      const before = await balances(conn, v.authority);
      const amount = side === "buy" ? units("USDC", 25) : before[sym] / 2n;
      try {
        const f = await tradeOnMainnet(conn, agent, v, { side, sym, amount, price, pool });
        const after = await balances(conn, v.authority);
        const moved = whole(sym, side === "buy" ? after[sym] - before[sym] : before[sym] - after[sym]);
        const usdc = whole("USDC", side === "buy" ? before.USDC - after.USDC : after.USDC - before.USDC);
        check(`${side} ${sym}`, Math.abs(moved / f.qty - 1) < 1e-9 && Math.abs(f.dollars * (side === "buy" ? 1.002 : 0.998) - usdc) < 1e-4, `${f.qty.toPrecision(6)} for $${f.dollars.toFixed(3)}, ${((f.dollars / f.qty / price - 1) * 100).toFixed(2)}% from market, exchanges take ${pool.toFixed(2)}% each way`);
      } catch (e) {
        check(`${side} ${sym}`, false, explain(e) + " " + ((e as { logs?: string[] }).logs ?? []).slice(-3).join(" / ").slice(0, 300));
      }
    }
  }
}

async function runDesk() {
  const wallets = only.split(",").map((w) => new PublicKey(w));
  for (const w of wallets) await give(w, 1, 300);
  await give(agent.publicKey, 0.1, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumi-desk-"));
  const child = spawn("npx", ["tsx", "src/main.ts"], {
    detached: true,
    stdio: "inherit",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LUMI_NETWORK: "mainnet", LUMI_FORK: "1", SOLANA_RPC: RPC, PORT: "8797", TICK_MS: "4000", PGLITE_DIR: dir, ALLOW_ORIGIN: "http://localhost:5211", AGENT_KEY_FILE: path.join(keys, "agent.json"), PRO_ALLOW: wallets[0].toBase58(), JUP_EXCLUDE: process.env.JUP_EXCLUDE ?? "", JUP_SLIPPAGE_BPS: "300" },
  });
  await new Promise<void>((done) => {
    for (const s of ["SIGTERM", "SIGINT"] as const) process.once(s, () => done());
    child.once("exit", () => done());
  });
  try {
    process.kill(-child.pid!);
  } catch {
    // it had already stopped
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
  await deploy();
  await (mode === "tokens" ? runTokens() : mode === "desk" ? runDesk() : runAgent());
  console.log(fails ? `${fails} failed` : "all passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e.stderr?.toString() ?? e); process.exit(1); });
