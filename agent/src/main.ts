/**
 * Lumi's agent. Every tick it reads live prices, finds every vault whose agent is this key (an owner hands
 * trading over by setting it, on chain), decides what to do for each, and trades through the vault. Every
 * trade, skip and error is stored with its reason; the site reads them from the API below.
 */
import http from "node:http";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { BASE, devnet, mainnet, type Sym, type VaultState } from "@lumi/shared/vault";
import { config } from "./config";
import { openDb, type Db } from "./db";
import { rules, type Decider, type Goal } from "./strategy";
import type { Market } from "@lumi/shared/quant";
import { aiReady, allow, explainTrade, marketFacts, writeDesk, type TradeFacts } from "./ai";
import { Skip, Unsure, poolCost, tradeOnDevnet, tradeOnMainnet, type Fill, type Order } from "./trade";
import { PRO, MAINNET_GENESIS, confirm as proConfirm, quote as proQuote, setup as openCheckout, status as proStatus, type ProSetup } from "./pro";

// Pro checkout, on its own network; null while it is closed (set in main)
let proSetup: ProSetup | null = null;
const proNetwork = config.mainnet || process.env.PRO_NETWORK === "mainnet" ? "mainnet" : "devnet";

const { NETWORK, PROGRAM, SYMS, balances, decodeState, connection, explain, loadVault, units, whole } = config.mainnet ? mainnet : devnet;
const conn = connection();
const agent = config.agent;
const decide: Decider = rules; // an AI model plugs in here later
const GOALS: Goal[] = ["steady", "yield", "swing", "bold"];
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- prices: live mainnet prices (for the test tokens too), with a short history ----------

const MAINNET: Record<string, string> = Object.fromEntries(Object.entries(mainnet.NETWORK.tokens).filter(([s]) => s !== BASE).map(([s, t]) => [s, t.mint]));
const usd: Record<string, number> = { USDC: 1 };
/** each token's pool liquidity and last hour's order flow, from Jupiter, refreshed every minute */
const market: Record<string, Market> = {};
let marketAt = 0;

async function readMarket() {
  if (Date.now() - marketAt < 60_000) return;
  marketAt = Date.now();
  try {
    const r = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${Object.values(MAINNET).join(",")}`, { signal: AbortSignal.timeout(8000) });
    const list = (await r.json()) as { id: string; liquidity?: number; stats1h?: { numBuys?: number; numSells?: number } }[];
    for (const [sym, mint] of Object.entries(MAINNET)) {
      const t = list.find((x) => x.id === mint);
      if (!t) continue;
      const b = t.stats1h?.numBuys ?? 0;
      const s = t.stats1h?.numSells ?? 0;
      market[sym] = { ...market[sym], liquidity: t.liquidity, buyShare1h: b + s > 0 ? b / (b + s) : undefined };
    }
  } catch (e) {
    log("market stats failed:", explain(e));
  }
}

/** What the exchanges take on each token, from live quotes, one token every 30 seconds. Every desk decides with these. */
let costTurn = 0;
let costAt = 0;
async function readCosts() {
  if (Date.now() - costAt < 30_000) return;
  costAt = Date.now();
  const list = Object.keys(MAINNET);
  // the first round reads them all, slowly; after that, one each time in turn
  const due = costTurn === 0 ? list : [list[costTurn % list.length]];
  costTurn++;
  for (const sym of due) {
    try {
      market[sym] = { ...market[sym], pool: Math.round((await poolCost(sym as Sym)) * 1000) / 1000 };
    } catch (e) {
      log("no cost for", sym, explain(e));
    }
    // Jupiter's free API allows about 100 quotes in ten seconds (prices: 5), and trades need some of them
    if (due.length > 1) await new Promise((r) => setTimeout(r, 1000));
  }
}
const history: Record<string, number[]> = {};

async function readPrices() {
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${Object.values(MAINNET).join(",")}`);
  if (!r.ok) throw new Error(`prices: ${r.status}`);
  const d = (await r.json()) as Record<string, { usdPrice: number }>;
  for (const [sym, mint] of Object.entries(MAINNET)) {
    const p = d[mint]?.usdPrice;
    if (!p) continue;
    usd[sym] = p;
    history[sym] = [...(history[sym] ?? []), p].slice(-60);
  }
}

// ---------- the vaults handed to this agent ----------

async function managedVaults(): Promise<VaultState[]> {
  const res = await conn.getProgramAccounts(PROGRAM, {
    filters: [{ dataSize: 432 }, { memcmp: { offset: 40, bytes: agent.publicKey.toBase58() } }],
  });
  return res.map((r) => decodeState(r.pubkey, r.account.data)).filter((v): v is VaultState => !!v && v.agent.equals(agent.publicKey));
}

// ---------- one vault, one tick ----------

/** The plans in the site's words. */
const GOAL_NAME: Record<Goal, string> = { steady: "grow slowly", yield: "earn while you wait", swing: "catch the moves", bold: "take big swings" };

const lastTrade: Record<string, Record<string, number>> = {};
const lastSkip: Record<string, number> = {};

async function record(db: Db, vault: string, e: { kind: string; sym?: string; usd?: number; qty?: number; price?: number; sig?: string; why: string }) {
  await db.query(
    "insert into events (vault, at, kind, sym, usd, qty, price, sig, why) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [vault, Date.now(), e.kind, e.sym ?? null, e.usd ?? null, e.qty ?? null, e.price ?? null, e.sig ?? null, e.why],
  );
}

async function tickVault(db: Db, v: VaultState) {
  const key = v.address.toBase58();
  if (v.paused) return;
  if (config.mainnet && !(await hasPro(db, v.owner.toBase58()))) {
    // said once, at the end of the vault's list; said again only if something else has happened since
    const why = "This wallet doesn't have Pro right now, so Lumi isn't trading. Your tokens are still in your vault, and you can withdraw them any time.";
    const last = (await db.query<{ why: string }>("select why from events where vault = $1 order by at desc limit 1", [key]))[0];
    if (last && last.why !== why) await record(db, key, { kind: "note", why });
    return;
  }
  const plan = (await db.query<{ goal: string }>("select goal from plans where vault = $1", [key]))[0];
  // real money waits until the owner has signed a plan
  if (config.mainnet && !plan) return;
  const goal = (GOALS.includes(plan?.goal as Goal) ? plan!.goal : "steady") as Goal;
  const bal = await balances(conn, v.authority);
  const held: Record<string, number> = {};
  for (const s of SYMS) held[s] = whole(s, bal[s]);
  const paid: Record<string, number> = {};
  for (const r of await db.query<{ sym: string; qty: number; cost: number }>("select sym, qty, cost from basis where vault = $1", [key])) {
    if (r.qty > 0) paid[r.sym] = r.cost / r.qty;
  }
  const today = BigInt(Math.floor(Date.now() / 86_400_000));
  const spent = v.day === today ? v.spent : 0n;
  const now = Date.now();

  const d = decide({
    goal,
    base: BASE,
    allowed: v.limits.allowed,
    usd,
    history,
    held,
    paid,
    maxBuy: whole("USDC", v.limits.maxBuy),
    dailyLeft: whole("USDC", v.limits.dailyBuy - spent),
    maxSellShare: Number(v.limits.maxSellBps) / 10000,
    lastTrade: lastTrade[key] ?? {},
    now,
    market,
  });
  if (!d) return;

  if (d.kind === "skip") {
    const k = `${key}:${d.sym}`;
    if ((lastSkip[k] ?? 0) > now - 30 * 60_000) return;
    lastSkip[k] = now;
    await record(db, key, { kind: "skip", sym: d.sym, why: d.why });
    log(key.slice(0, 6), "skip", d.why);
    return;
  }

  const sym = d.sym as Sym;
  const price = usd[sym];
  let amount: bigint;
  if (d.kind === "buy") amount = units(BASE, Math.floor(d.usd * 100) / 100);
  else {
    // stay a hair under the vault's sale cap, in whole units
    const capUnits = (bal[sym] * v.limits.maxSellBps) / 10000n;
    const wantUnits = units(sym, d.qty);
    amount = wantUnits < capUnits ? wantUnits : capUnits;
  }
  const order: Order = { side: d.kind, sym, amount, price, pool: market[sym]?.pool };

  if (config.dryRun) {
    log(key.slice(0, 6), "dry run", d.kind, sym, whole(d.kind === "buy" ? BASE : sym, amount), d.why);
    return;
  }
  let fill: Fill;
  try {
    fill = config.mainnet ? await tradeOnMainnet(conn, agent, v, order) : await tradeOnDevnet(conn, agent, v, order, units, whole);
  } catch (e) {
    (lastTrade[key] ??= {})[sym] = now; // don't retry the same thing every tick
    if (e instanceof Skip) {
      const k = `${key}:${sym}:route`;
      if ((lastSkip[k] ?? 0) > now - 30 * 60_000) return;
      lastSkip[k] = now;
      await record(db, key, { kind: "skip", sym, why: e.message });
      log(key.slice(0, 6), "skip", e.message);
      return;
    }
    const why = explain(e);
    await record(db, key, { kind: "error", sym, why: e instanceof Unsure ? e.message : `Tried to ${d.kind} ${sym}, but it didn't go through: ${why}` });
    log(key.slice(0, 6), "failed", d.kind, sym, why);
    return;
  }
  const { sig, qty, dollars } = fill;
  try {
    (lastTrade[key] ??= {})[sym] = now;
    await record(db, key, { kind: d.kind, sym, usd: dollars, qty, price: dollars / qty, sig, why: d.why });
    if (aiReady()) {
      // the note comes a few seconds later; the rule's own line stands until then, or for good if this fails
      const h = history[sym] ?? [];
      const recent = h.slice(-9, -1);
      const avg = recent.length ? recent.reduce((x, y) => x + y, 0) / recent.length : 0;
      const facts: TradeFacts = {
        kind: d.kind, sym, usd: dollars, price, why: d.why, goal, costPct: d.cost,
        move: avg ? ((price - avg) / avg) * 100 : undefined,
        gain: paid[sym] ? ((price - paid[sym]) / paid[sym]) * 100 : undefined,
        spentToday: whole("USDC", spent) + (d.kind === "buy" ? dollars : 0),
        dailyBuy: whole("USDC", v.limits.dailyBuy),
        maxBuy: whole("USDC", v.limits.maxBuy),
      };
      marketFacts(MAINNET[sym as keyof typeof MAINNET] ?? "")
        .then((m) => explainTrade({ ...facts, ...m }))
        .then((note) => db.query("update events set note = $1 where sig = $2", [note, sig]))
        .catch((e) => log(key.slice(0, 6), "no trade note:", explain(e)));
    }
    // what the agent paid, for taking profit later
    const b = (await db.query<{ qty: number; cost: number }>("select qty, cost from basis where vault = $1 and sym = $2", [key, sym]))[0] ?? { qty: 0, cost: 0 };
    const next = d.kind === "buy" ? { qty: b.qty + qty, cost: b.cost + dollars } : { qty: Math.max(0, b.qty - qty), cost: b.qty > 0 ? b.cost * Math.max(0, 1 - qty / b.qty) : 0 };
    await db.query(
      "insert into basis (vault, sym, qty, cost) values ($1,$2,$3,$4) on conflict (vault, sym) do update set qty = $3, cost = $4",
      [key, sym, next.qty, next.cost],
    );
    log(key.slice(0, 6), d.kind, sym, `$${dollars.toFixed(2)}`, sig.slice(0, 10));
  } catch (e) {
    // the trade itself landed; only the bookkeeping failed
    log(key.slice(0, 6), "traded, but couldn't save it:", sig, explain(e));
  }
}

const hasPro = async (db: Db, wallet: string) => config.proAllow.includes(wallet) || (await proStatus(db, "mainnet", wallet)).pro;

// ---------- the API the site reads ----------

function api(db: Db) {
  const send = (res: http.ServerResponse, origin: string | undefined, code: number, body: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (origin && config.allowOrigin.includes(origin)) {
      headers["access-control-allow-origin"] = origin;
      headers["access-control-allow-headers"] = "content-type";
      headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
      headers["vary"] = "origin";
    }
    res.writeHead(code, headers);
    res.end(JSON.stringify(body));
  };

  return http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (req.method === "OPTIONS") return send(res, origin, 204, null);
      if (req.method === "GET" && url.pathname === "/health") return send(res, origin, 200, { ok: true });
      if (req.method === "GET" && url.pathname === "/agent") {
        return send(res, origin, 200, { address: agent.publicKey.toBase58(), network: NETWORK.network, program: NETWORK.lumi, goals: GOALS });
      }
      const m = url.pathname.match(/^\/vaults\/([1-9A-HJ-NP-Za-km-z]{32,44})\/events$/);
      if (req.method === "GET" && m) {
        const rows = await db.query("select at, kind, sym, usd, qty, price, sig, why, note from events where vault = $1 order by at desc limit 100", [m[1]]);
        const plan = (await db.query("select goal, updated_at from plans where vault = $1", [m[1]]))[0] ?? null;
        return send(res, origin, 200, { plan, events: rows });
      }
      // what the exchanges take each way on each token, in %, for the paper desk
      if (req.method === "GET" && url.pathname === "/costs") return send(res, origin, 200, Object.fromEntries(Object.entries(market).filter(([, m]) => m.pool !== undefined).map(([k, m]) => [k, m.pool])));
      if (req.method === "GET" && url.pathname === "/desk") return send(res, origin, 200, { ai: aiReady() });
      const pm = url.pathname.match(/^\/pro\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
      if (req.method === "GET" && pm) {
        const st = await proStatus(db, proNetwork, pm[1]);
        return send(res, origin, 200, { ...st, pro: st.pro || (config.mainnet && config.proAllow.includes(pm[1])), checkout: !!proSetup, network: proNetwork });
      }
      if (req.method === "GET" && url.pathname === "/pro") return send(res, origin, 200, { ...PRO, checkout: !!proSetup, network: proNetwork });
      if (req.method === "POST" && (url.pathname === "/pro/quote" || url.pathname === "/pro/confirm")) {
        if (!proSetup) return send(res, origin, 503, { error: "Checkout isn't open yet." });
        if (!origin || !config.allowOrigin.includes(origin)) return send(res, origin, 403, { error: "Not from the site." });
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 1024) return send(res, origin, 413, { error: "Too large." });
        }
        const b = JSON.parse(raw) as { wallet?: string; currency?: string; reference?: string; sig?: string };
        if (url.pathname === "/pro/quote") {
          try {
            return send(res, origin, 200, await proQuote(db, proSetup, String(b.wallet ?? ""), String(b.currency ?? "")));
          } catch (e) {
            return send(res, origin, 400, { error: String((e as Error).message).slice(0, 160) });
          }
        }
        if (typeof b.reference !== "string") return send(res, origin, 400, { error: "Which payment?" });
        return send(res, origin, 200, await proConfirm(db, proSetup, b.reference, typeof b.sig === "string" ? b.sig : undefined));
      }
      if (req.method === "POST" && url.pathname === "/desk") {
        // the interview's AI writer; the site keeps its own plan if this says no
        if (!aiReady()) return send(res, origin, 503, { error: "No AI set up." });
        if (!origin || !config.allowOrigin.includes(origin)) return send(res, origin, 403, { error: "Not from the site." });
        const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return send(res, origin, 413, { error: "Too large." });
        }
        if (!allow(ip)) return send(res, origin, 429, { error: "Lumi has written a lot of plans just now. Try again later." });
        const { answers, note, start } = JSON.parse(raw) as { answers?: Record<string, unknown>; note?: string; start?: { tokens?: unknown; tools?: unknown } };
        const desk = await writeDesk(answers ?? {}, typeof note === "string" ? note : "", start ?? {});
        return send(res, origin, 200, desk);
      }
      if (req.method === "POST" && url.pathname === "/explain") {
        // a plain-words note for a paper-desk trade
        if (!aiReady()) return send(res, origin, 503, { error: "No AI set up." });
        if (!origin || !config.allowOrigin.includes(origin)) return send(res, origin, 403, { error: "Not from the site." });
        const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 2048) return send(res, origin, 413, { error: "Too large." });
        }
        const t = JSON.parse(raw) as TradeFacts;
        if ((t.kind !== "buy" && t.kind !== "sell") || typeof t.sym !== "string" || !(t.usd > 0) || !(t.price > 0)) {
          return send(res, origin, 400, { error: "That isn't a trade." });
        }
        if (!allow(ip, "explain")) return send(res, origin, 429, { error: "Too many notes just now." });
        return send(res, origin, 200, { note: await explainTrade({ ...t, paper: true }) });
      }
      if (req.method === "POST" && url.pathname === "/plans") {
        // the owner signs a short message with their wallet; only then is the plan stored
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return send(res, origin, 413, { error: "Too large." });
        }
        const { message, signature } = JSON.parse(raw) as { message: string; signature: string };
        const fields = Object.fromEntries(message.split("\n").slice(1).map((l) => l.split(": ")));
        if (!message.startsWith("Lumi plan\n") || !fields.vault || !GOALS.includes(fields.goal) || !fields.time) {
          return send(res, origin, 400, { error: "That isn't a Lumi plan message." });
        }
        if (Math.abs(Date.now() - Number(fields.time)) > 10 * 60_000) return send(res, origin, 400, { error: "That message is too old. Try again." });
        const v = await loadVault(conn, new PublicKey(fields.vault));
        if (!v) return send(res, origin, 404, { error: "No vault there." });
        const ok = nacl.sign.detached.verify(new TextEncoder().encode(message), bs58.decode(signature), v.owner.toBytes());
        if (!ok) return send(res, origin, 403, { error: "Only the vault's owner can set its plan." });
        await db.query(
          "insert into plans (vault, owner, goal, updated_at) values ($1,$2,$3,$4) on conflict (vault) do update set goal = $3, updated_at = $4",
          [fields.vault, v.owner.toBase58(), fields.goal, Date.now()],
        );
        await record(db, fields.vault, { kind: "note", why: `Plan set: ${GOAL_NAME[fields.goal as Goal]}.` });
        return send(res, origin, 200, { ok: true });
      }
      send(res, origin, 404, { error: "Not found." });
    } catch (e) {
      send(res, origin, 500, { error: String((e as Error).message ?? e).slice(0, 200) });
    }
  });
}

// ---------- start ----------

async function main() {
  if (config.mainnet && !(process.env.LUMI_FORK === "1" && /^http:\/\/127\.0\.0\.1:/.test(conn.rpcEndpoint)) && (await conn.getGenesisHash()) !== MAINNET_GENESIS) {
    throw new Error("LUMI_NETWORK is mainnet, but SOLANA_RPC isn't.");
  }
  const db = await openDb(config.databaseUrl, config.mainnet);
  // the mainnet agent only ever sells Pro for real money
  proSetup = config.mainnet && process.env.PRO_NETWORK !== "mainnet" ? null : await openCheckout({ conn, usdcMint: NETWORK.tokens.USDC.mint, usdcDecimals: NETWORK.tokens.USDC.decimals }).catch((e) => {
    log("checkout closed:", String((e as Error).message).replace(/https?:\S+/g, "<rpc>"));
    return null;
  });
  log("Pro checkout", proSetup ? `open on ${proSetup.network}, paid to ${proSetup.receiver.toBase58()}` : "closed");
  api(db).listen(config.port, () => log(`API on :${config.port}`));
  log("agent", agent.publicKey.toBase58(), "on", NETWORK.network, config.dryRun ? "(dry run)" : "");
  while (!(await db.lock())) {
    log("another agent holds the lock; waiting");
    await new Promise((r) => setTimeout(r, 30_000));
  }
  let busy = false;
  let ticks = 0;
  let lastCount = -1;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await readPrices();
      await readMarket();
      readCosts(); // on its own time: trading doesn't wait for it
      const sol = (await conn.getBalance(agent.publicKey)) / LAMPORTS_PER_SOL;
      if (sol < 0.01) {
        log(`agent has ${sol} SOL; needs at least 0.01 for fees`);
        return;
      }
      const vaults = await managedVaults();
      if (vaults.length !== lastCount || ++ticks % 40 === 0) log(`watching ${vaults.length} vault(s); ${sol.toFixed(3)} SOL for fees`);
      lastCount = vaults.length;
      for (const v of vaults) {
        await tickVault(db, v).catch((e) => log(v.address.toBase58().slice(0, 6), "error", explain(e)));
      }
    } catch (e) {
      log("tick failed:", explain(e));
    } finally {
      busy = false;
    }
  };
  await tick();
  setInterval(tick, config.tickMs);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
