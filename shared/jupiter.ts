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

async function get<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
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
 * Quote and build a swap, with Jupiter's own accounts holding any token in the middle of the route: the vault refuses
 * to hand a third token account of its own to a route. Asks for simpler routes until one fits the program.
 */
export async function vaultSwap(conn: Connection, s: VaultSwap) {
  for (const maxAccounts of [44, 34, 26, 20]) {
    const quote = await jupQuote(s.input.mint, s.output.mint, s.amount, s.slippageBps, maxAccounts, s.excludeDexes);
    if (BigInt(quote.inAmount) !== s.amount) throw new Error("Jupiter quoted another amount.");
    const r = await get<{ swapInstruction: JupIx; addressLookupTableAddresses?: string[] }>(`${API}/swap-instructions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: s.authority.toBase58(), wrapAndUnwrapSol: false, skipUserAccountsRpcCalls: true, useSharedAccounts: true }),
    });
    const ix = wrapRoute(s, r.swapInstruction, BigInt(quote.otherAmountThreshold));
    if (!ix) continue;
    const tables: AddressLookupTableAccount[] = [];
    for (const a of r.addressLookupTableAddresses ?? []) {
      const t = (await conn.getAddressLookupTable(new PublicKey(a))).value;
      if (t) tables.push(t);
    }
    return { quote, ix, tables, accounts: ix.keys.length, route: quote.routePlan.map((p) => p.swapInfo.label).join(" > ") };
  }
  throw new Error("No route small enough for the vault right now.");
}
