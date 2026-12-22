/**
 * Pro: $49 for 30 days, paid in USDC or SOL straight from the person's wallet to Lumi's.
 *
 * 1. The site asks for a quote: the exact amount, the receiver, and a fresh `reference` address.
 * 2. The wallet sends a plain transfer that lists the reference as an extra read-only account (the Solana Pay pattern),
 *    so the payment can be found on chain even if the site closes before it reports back.
 * 3. /pro/confirm reads that transaction from chain and checks it: it succeeded, the payer is the quoted wallet,
 *    it carries the reference, and the receiver's balance went up by at least the quoted amount. Only then is Pro on.
 * Nothing is trusted from the browser except which transaction to look at.
 */
import { Connection, Keypair, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import type { Db } from "./db";

// PRO_USD only for testing a cheaper price on devnet; the real price is $49
export const PRO = { usd: Number(process.env.PRO_USD ?? 49), was: 99, days: 30 };
const QUOTE_MS = 20 * 60_000;
const SOL_MINT = "So11111111111111111111111111111111111111112";

export type ProSetup = { receiver: PublicKey; usdcMint: PublicKey; usdcDecimals: number; network: string; conn: Connection };

export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/**
 * Checkout has its own network, apart from the one the agent trades on. PRO_NETWORK=mainnet needs its own receiver
 * (PRO_MAINNET_RECEIVER) and RPC (PRO_RPC), so test settings can never be used for real payments: if either is missing,
 * or the RPC isn't mainnet, checkout stays closed.
 */
export async function setup(devnet: { conn: Connection; usdcMint: string; usdcDecimals: number }): Promise<ProSetup | null> {
  if (process.env.PRO_NETWORK === "mainnet") {
    const { PRO_MAINNET_RECEIVER, PRO_RPC } = process.env;
    if (!PRO_MAINNET_RECEIVER || !PRO_RPC) return null;
    const conn = new Connection(PRO_RPC, "confirmed");
    if ((await conn.getGenesisHash()) !== MAINNET_GENESIS) return null;
    return { receiver: new PublicKey(PRO_MAINNET_RECEIVER), usdcMint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), usdcDecimals: 6, network: "mainnet", conn };
  }
  if (!process.env.PRO_RECEIVER) return null;
  return { receiver: new PublicKey(process.env.PRO_RECEIVER), usdcMint: new PublicKey(devnet.usdcMint), usdcDecimals: devnet.usdcDecimals, network: "devnet", conn: devnet.conn };
}

/** Pro bought with test tokens is stored apart, so it never counts on mainnet. */
const keyOf = (network: string, wallet: string) => (network === "devnet" ? wallet : `${network}:${wallet}`);

export const PRO_SCHEMA = `
create table if not exists pro_quotes (
  reference text primary key,
  wallet text not null,
  currency text not null,     -- USDC | SOL
  amount text not null,       -- base units (lamports or USDC units)
  created_at bigint not null,
  sig text unique,
  paid_at bigint
);
alter table pro_quotes add column if not exists network text not null default 'devnet';
create index if not exists pro_quotes_wallet on pro_quotes (wallet, created_at desc);
create table if not exists pro (
  wallet text primary key,
  until bigint not null
);
`;

async function solPrice() {
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT}`);
  const p = (await r.json())[SOL_MINT]?.usdPrice;
  if (!(p > 0)) throw new Error("No SOL price right now. Try USDC, or again in a minute.");
  return p as number;
}

export async function status(db: Db, network: string, wallet: string) {
  const row = (await db.query<{ until: string }>("select until from pro where wallet = $1", [keyOf(network, wallet)]))[0];
  const until = row ? Number(row.until) : 0;
  return { pro: until > Date.now(), until: until || null, ...PRO };
}

export async function quote(db: Db, setup: ProSetup, wallet: string, currency: string) {
  if (currency !== "USDC" && currency !== "SOL") throw new Error("Pay in USDC or SOL.");
  new PublicKey(wallet); // throws on a bad address
  const recent = await db.query<{ n: string }>("select count(*) as n from pro_quotes where wallet = $1 and created_at > $2", [wallet, Date.now() - 3600_000]);
  if (Number(recent[0]?.n ?? 0) >= 30) throw new Error("Too many tries this hour.");
  let amount: bigint;
  let price: number | null = null;
  if (currency === "USDC") amount = BigInt(PRO.usd) * 10n ** BigInt(setup.usdcDecimals);
  else {
    price = await solPrice();
    amount = BigInt(Math.ceil((PRO.usd / price) * 1e9));
  }
  const reference = Keypair.generate().publicKey.toBase58();
  const now = Date.now();
  await db.query("insert into pro_quotes (reference, wallet, currency, amount, created_at, network) values ($1,$2,$3,$4,$5,$6)", [reference, wallet, currency, amount.toString(), now, setup.network]);
  return {
    reference,
    receiver: setup.receiver.toBase58(),
    currency,
    amount: amount.toString(),
    decimals: currency === "USDC" ? setup.usdcDecimals : 9,
    mint: currency === "USDC" ? setup.usdcMint.toBase58() : null,
    solPrice: price,
    usd: PRO.usd,
    network: setup.network,
    expiresAt: now + QUOTE_MS,
  };
}

/** How much the receiver gained in this transaction, in the quote's currency (base units). */
function received(tx: ParsedTransactionWithMeta, setup: ProSetup, currency: string): bigint {
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
  const meta = tx.meta!;
  if (currency === "SOL") {
    const i = keys.indexOf(setup.receiver.toBase58());
    return i < 0 ? 0n : BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]);
  }
  const mint = setup.usdcMint.toBase58();
  const owner = setup.receiver.toBase58();
  const sum = (list: typeof meta.postTokenBalances) =>
    (list ?? []).filter((b) => b.mint === mint && b.owner === owner).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(meta.postTokenBalances) - sum(meta.preTokenBalances);
}

export async function confirm(db: Db, setup: ProSetup, reference: string, sigHint?: string) {
  const q = (await db.query<{ wallet: string; currency: string; amount: string; created_at: string; sig: string | null }>(
    "select wallet, currency, amount, created_at, sig from pro_quotes where reference = $1 and network = $2",
    [reference, setup.network],
  ))[0];
  if (!q) throw new Error("No such payment.");
  if (q.sig) return { paid: true, sig: q.sig, ...(await status(db, setup.network, q.wallet)) };

  const { conn } = setup;
  // the transaction the site reported, or any that carries the reference
  let sigs = sigHint ? [sigHint] : [];
  if (!sigs.length) sigs = (await conn.getSignaturesForAddress(new PublicKey(reference), { limit: 5 }, "confirmed")).map((s) => s.signature);
  for (const sig of sigs) {
    const tx = await conn.getParsedTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!tx?.meta || tx.meta.err) continue;
    const keys = tx.transaction.message.accountKeys;
    if (!keys.some((k) => k.pubkey.toBase58() === reference)) continue;
    if (!keys.some((k) => k.signer && k.pubkey.toBase58() === q.wallet)) continue;
    if (tx.blockTime && tx.blockTime * 1000 < Number(q.created_at) - 120_000) continue;
    if (received(tx, setup, q.currency) < BigInt(q.amount)) continue;
    // paid: mark the quote (sig is unique, so one transaction can't pay twice) and add 30 days
    // both in one statement, so a crash can't record a payment without giving its days
    await db.query(
      `with paid as (update pro_quotes set sig = $1, paid_at = $2::bigint where reference = $3 and sig is null returning wallet)
       insert into pro (wallet, until) select $4::text, $2::bigint + $5::bigint from paid
       on conflict (wallet) do update set until = greatest(pro.until, $2::bigint) + $5::bigint`,
      [sig, Date.now(), reference, keyOf(setup.network, q.wallet), PRO.days * 86400_000],
    );
    return { paid: true, sig, ...(await status(db, setup.network, q.wallet)) };
  }
  if (Date.now() > Number(q.created_at) + QUOTE_MS + 10 * 60_000) return { paid: false, expired: true };
  return { paid: false };
}
