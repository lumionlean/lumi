/**
 * A vault swap through Jupiter, for mainnet: ask Jupiter for a route with the vault's authority as the trader, then
 * wrap Jupiter's instruction in the vault's `swap` (see vault/Program.lean). The program checks the limits itself;
 * this only has to build something it will accept.
 */
import { Buffer } from "buffer";
import { AddressLookupTableAccount, Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";

const API = "https://lite-api.jup.ag/swap/v1";
export const JUPITER = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
export const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const MAX_ACCOUNTS = 40;
const MAX_METAS = 64;

export type Mint = { mint: PublicKey; program: PublicKey };

export const ataOf = (owner: PublicKey, m: Mint) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), m.program.toBuffer(), m.mint.toBuffer()], ATA)[0];

/** Create the owner's token account if it isn't there yet. */
export function openAtaIx(payer: PublicKey, owner: PublicKey, m: Mint) {
  return new TransactionInstruction({
    programId: ATA,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ataOf(owner, m), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: m.mint, isSigner: false, isWritable: false },
      { pubkey: PublicKey.default, isSigner: false, isWritable: false },
      { pubkey: m.program, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export type JupQuote = {
  inAmount: string; outAmount: string; otherAmountThreshold: string; priceImpactPct: string;
  routePlan: { swapInfo: { label: string } }[];
};
type JupIx = { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string };

/** Asks again, twice at most, when the free API says it's being asked too quickly. Nothing here changes anything. */
async function get<T>(url: string, init?: RequestInit): Promise<T> {
  let r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  for (let i = 1; r.status === 429 && i <= 2; i++) {
    await new Promise((ok) => setTimeout(ok, 1500 * i));
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  }
  const d = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok || d.error) throw new Error(`Jupiter: ${d.error ?? r.status}`);
  return d;
}

export const jupQuote = (inMint: PublicKey, outMint: PublicKey, amount: bigint, slippageBps: number, maxAccounts: number, excludeDexes = "") =>
  get<JupQuote>(`${API}/quote?inputMint=${inMint}&outputMint=${outMint}&amount=${amount}&slippageBps=${slippageBps}&maxAccounts=${maxAccounts}${excludeDexes ? `&excludeDexes=${encodeURIComponent(excludeDexes)}` : ""}`);

export type VaultSwap = {
  program: PublicKey; agent: PublicKey; state: PublicKey; authority: PublicKey;
  input: Mint; output: Mint; base: Mint; feeOwner: PublicKey; amount: bigint; slippageBps: number;
  /** exchanges to leave out, comma separated */
  excludeDexes?: string;
};

/** Jupiter's instruction inside the vault's. Null when the route has more accounts than the program takes. */
export function wrapRoute(s: VaultSwap, jup: JupIx, minOut: bigint): TransactionInstruction | null {
  if (jup.programId !== JUPITER.toBase58()) throw new Error("Jupiter answered with another program.");
  const vin = ataOf(s.authority, s.input);
  const vout = ataOf(s.authority, s.output);
  const keys: { k: string; w: boolean }[] = [
    { k: s.agent.toBase58(), w: false },
    { k: s.state.toBase58(), w: true },
    { k: s.authority.toBase58(), w: false },
    { k: vin.toBase58(), w: true },
    { k: vout.toBase58(), w: true },
    { k: s.base.mint.toBase58(), w: false },
    { k: ataOf(s.feeOwner, s.base).toBase58(), w: true },
    { k: s.base.program.toBase58(), w: false },
    { k: JUPITER.toBase58(), w: false },
  ];
  const pairs: number[] = [];
  for (const a of jup.accounts) {
    let i = keys.findIndex((x) => x.k === a.pubkey);
    if (i < 0) i = keys.push({ k: a.pubkey, w: false }) - 1;
    if (a.isWritable) keys[i].w = true;
    // the vault's authority signs inside the program; nobody else may have to
    if (a.isSigner && a.pubkey !== s.authority.toBase58()) throw new Error("That route needs another signer.");
    pairs.push(i, (a.isWritable ? 1 : 0) | (a.isSigner ? 2 : 0));
  }
  if (keys.length > MAX_ACCOUNTS || jup.accounts.length > MAX_METAS) return null;
  const head = Buffer.alloc(16);
  head[0] = 4;
  head[1] = jup.accounts.length;
  head.writeBigUInt64LE(minOut, 8);
  return new TransactionInstruction({
    programId: s.program,
    keys: keys.map((x, i) => ({ pubkey: new PublicKey(x.k), isSigner: i === 0, isWritable: x.w })),
    data: Buffer.concat([head, Buffer.from(pairs), Buffer.from(jup.data, "base64")]),
  });
}

/**
 * Quote and build a swap the vault will accept. A route through a middle token has to hold it in Jupiter's own
 * accounts (`useSharedAccounts`): the vault refuses to hand a third token account of its own to a route. A few
 * exchanges can't do that, so a route that uses them is asked for again without them. Asks for simpler routes until
 * one fits the program.
 */
export async function vaultSwap(conn: Connection, s: VaultSwap) {
  const avoid = new Set((s.excludeDexes ?? "").split(",").filter(Boolean));
  const sizes = [44, 34, 26, 20];
  for (let size = 0, tries = 0; size < sizes.length && tries < 8; tries++) {
    const quote = await jupQuote(s.input.mint, s.output.mint, s.amount, s.slippageBps, sizes[size], [...avoid].join(","));
    if (BigInt(quote.inAmount) !== s.amount) throw new Error("Jupiter quoted another amount.");
    const hops = quote.routePlan.map((p) => p.swapInfo.label);
    let r: { swapInstruction: JupIx; addressLookupTableAddresses?: string[] };
    try {
      r = await get(`${API}/swap-instructions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ quoteResponse: quote, userPublicKey: s.authority.toBase58(), wrapAndUnwrapSol: false, skipUserAccountsRpcCalls: true, useSharedAccounts: hops.length > 1 }),
      });
    } catch (e) {
      if (!/shared accounts/i.test(String(e))) throw e;
      const odd = hops.filter((h) => !SHARES.has(h));
      if (odd.length) odd.forEach((h) => avoid.add(h));
      else size++;
      continue;
    }
    const ix = wrapRoute(s, r.swapInstruction, BigInt(quote.otherAmountThreshold));
    if (!ix) {
      size++;
      continue;
    }
    const tables = await lookupTables(conn, r.addressLookupTableAddresses ?? []);
    return { quote, ix, tables, accounts: ix.keys.length, route: hops.join(" > ") };
  }
  throw new Error("No route small enough for the vault right now.");
}

const kept = new Map<string, { at: number; table: AddressLookupTableAccount }>();
/** The address tables a route needs, read in one call and kept for ten minutes: they rarely change. */
async function lookupTables(conn: Connection, list: string[]) {
  const old = list.filter((a) => (kept.get(a)?.at ?? 0) < Date.now() - 600_000);
  if (old.length) {
    const infos = await conn.getMultipleAccountsInfo(old.map((a) => new PublicKey(a)));
    infos.forEach((x, i) => {
      if (x) kept.set(old[i], { at: Date.now(), table: new AddressLookupTableAccount({ key: new PublicKey(old[i]), state: AddressLookupTableAccount.deserialize(x.data) }) });
    });
  }
  return list.flatMap((a) => kept.get(a)?.table ?? []);
}

/** Exchanges seen working in a route that uses Jupiter's shared accounts; never the ones to leave out. */
const SHARES = new Set(["Raydium CLMM", "Raydium CP", "Whirlpool", "Meteora DLMM", "Meteora DLMM Pro", "PancakeSwap", "Pump.fun Amm"]);
