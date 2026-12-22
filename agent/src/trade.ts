/**
 * Sending one trade through a vault, on either network, and reading back what really happened.
 *
 * Devnet trades with the test exchange, at the price the agent tells it. Mainnet asks Jupiter for a route, checks that
 * route against the market price, tries it out first, then sends it and reads the amounts from the landed transaction.
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionMessage, VersionedTransaction, sendAndConfirmTransaction, type Connection, type Keypair } from "@solana/web3.js";
import { BASE, mainnet, swapIxs, type Sym, type VaultState } from "@lumi/shared/vault";
import { jupQuote, vaultSwap } from "@lumi/shared/jupiter";

/** What a trade did: the token amount and the dollars that changed hands (before Lumi's fee). */
export type Fill = { sig: string; qty: number; dollars: number };
/** `pool` is what the decision assumed the exchanges take each way, in %. */
export type Order = { side: "buy" | "sell"; sym: Sym; amount: bigint; price: number; pool?: number };

/** A trade that was never sent, for a reason worth telling the owner. */
export class Skip extends Error {}
/** A trade that was sent, but whose end nobody could tell us. */
export class Unsure extends Error {}

/** The least a trade may give back, under Jupiter's quote. */
const SLIPPAGE_BPS = Number(process.env.JUP_SLIPPAGE_BPS ?? 100);
/** Leave a trade that costs this much more each way, in %, than the decision counted on. */
const MAX_EXTRA_PCT = 0.75;
/** Leave a route this far from the market price, in %. Small tokens' price feeds lag a few percent behind their pools. */
const MAX_OFF_PCT = 5;
/** Priority fee bounds, in micro-lamports per compute unit: at most about 0.0001 SOL a trade. */
const FEE_FLOOR = 5_000;
const FEE_CEIL = 250_000;

export async function tradeOnDevnet(conn: Connection, agent: Keypair, v: VaultState, o: Order, units: (s: Sym, n: number) => bigint, whole: (s: Sym, n: bigint) => number): Promise<Fill> {
  const [from, to]: [Sym, Sym] = o.side === "buy" ? [BASE, o.sym] : [o.sym, BASE];
  const spent = whole(from, o.amount);
  const out = units(to, o.side === "buy" ? spent / o.price : Math.floor(spent * o.price * 1e6) / 1e6);
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...swapIxs(agent.publicKey, v, from, to, o.amount, out, (out * 99n) / 100n)), [agent], { commitment: "confirmed" });
  return o.side === "buy" ? { sig, qty: whole(to, out), dollars: spent } : { sig, qty: spent, dollars: whole(BASE, out) };
}

export async function tradeOnMainnet(conn: Connection, agent: Keypair, v: VaultState, o: Order): Promise<Fill> {
  const { mintOf, programOf, whole, ataFor, openAta, PROGRAM, FEE_OWNER } = mainnet;
  const [from, to]: [Sym, Sym] = o.side === "buy" ? [BASE, o.sym] : [o.sym, BASE];
  const mint = (s: Sym) => ({ mint: mintOf(s), program: programOf(s) });
  const s = await vaultSwap(conn, {
    program: PROGRAM, agent: agent.publicKey, state: v.address, authority: v.authority, input: mint(from), output: mint(to), base: mint(BASE),
    feeOwner: FEE_OWNER, amount: o.amount, slippageBps: SLIPPAGE_BPS, excludeDexes: process.env.JUP_EXCLUDE,
  });
  // two checks on the price before anything is sent: against the market's, and against trading straight back
  const worth = (sym: Sym, n: bigint) => whole(sym, n) * (sym === BASE ? 1 : o.price);
  const out = BigInt(s.quote.outAmount);
  const off = (1 - worth(to, out) / worth(from, o.amount)) * 100;
  if (off > MAX_OFF_PCT) throw new Skip(`The best price for ${o.sym} right now is ${off.toFixed(1)}% worse than the market's, so Lumi left it.`);
  const back = await jupQuote(mintOf(to), mintOf(from), out, SLIPPAGE_BPS, 44, process.env.JUP_EXCLUDE);
  const each = ((1 - Number(back.outAmount) / Number(o.amount)) * 100) / 2;
  if (each > (o.pool ?? 0) + MAX_EXTRA_PCT) throw new Skip(`The exchanges would take ${each.toFixed(1)}% on this ${o.sym} trade right now, more than usual, so Lumi left it.`);

  const ixs = (await conn.getAccountInfo(ataFor(v.authority, to))) ? [s.ix] : [openAta(agent.publicKey, v.authority, to), s.ix];
  const build = (cu: number, fee: number, blockhash: string) => {
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: agent.publicKey, recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }), ...ixs],
    }).compileToV0Message(s.tables));
    tx.sign([agent]);
    return tx;
  };

  // try it first: a refused trade then costs nothing
  const fee = await priorityFee(conn, s.ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey));
  const bh = await conn.getLatestBlockhash("confirmed");
  const sim = await conn.simulateTransaction(build(1_400_000, fee, bh.blockhash), { commitment: "confirmed" });
  if (sim.value.err) throw withLogs(JSON.stringify(sim.value.err), sim.value.logs);
  const tx = build(Math.min(1_400_000, Math.ceil((sim.value.unitsConsumed ?? 400_000) * 1.25) + 10_000), fee, bh.blockhash);
  const sig = await land(conn, tx, bh.lastValidBlockHeight);

  const f = await landed(conn, sig, v.authority, mintOf(from), mintOf(to));
  // the quote stands in if the transaction can't be read back yet; the vault's own balances are always read fresh
  const input = whole(from, f?.input ?? o.amount);
  const output = whole(to, f?.output ?? BigInt(s.quote.outAmount));
  return o.side === "buy" ? { sig, qty: output, dollars: input / (f ? 1.002 : 1) } : { sig, qty: input, dollars: output / (f ? 0.998 : 1) };
}

function withLogs(message: string, logs: string[] | null) {
  return Object.assign(new Error(message), { logs: logs ?? [] });
}

/** What recent transactions on these accounts paid to get in, kept inside the bounds. */
async function priorityFee(conn: Connection, lockedWritableAccounts: PublicKey[]) {
  const recent = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: lockedWritableAccounts.slice(0, 20) }).catch(() => []);
  const paid = recent.map((r) => r.prioritizationFee).sort((a, b) => a - b);
  return Math.min(FEE_CEIL, Math.max(FEE_FLOOR, paid[Math.floor(paid.length * 0.75)] ?? 0));
}

/**
 * Send, and keep sending the same transaction until it lands or can't any more. It can land once only. An RPC that
 * doesn't answer says nothing about the trade, so those errors are waited out: only the chain decides how it ended.
 */
export async function land(conn: Connection, tx: VersionedTransaction, lastValid: number, wait = 1500) {
  const raw = tx.serialize();
  const sig = bs58.encode(tx.signatures[0]);
  const push = () => conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
  /** true: landed; false: the chain hasn't seen it; null: no answer */
  const status = async () => {
    const r = await conn.getSignatureStatuses([sig]).catch(() => null);
    if (!r) return null;
    const st = r.value[0];
    if (st?.err) throw withLogs(JSON.stringify(st.err), (await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null))?.meta?.logMessages ?? null);
    return st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized";
  };
  await push();
  for (let silent = 0; ; ) {
    await new Promise((r) => setTimeout(r, wait));
    const now = await status();
    if (now) return sig;
    const height = await conn.getBlockHeight("confirmed").catch(() => null);
    if (height !== null && height > lastValid) {
      // one last look: it may have landed in the final block
      await new Promise((r) => setTimeout(r, wait * 2));
      const end = await status();
      if (end) return sig;
      if (end === false) throw new Error("block height exceeded");
    }
    // 80 looks, about two minutes, without an answer: longer than the transaction can live. Stop, and say we don't know
    silent = now === null || height === null ? silent + 1 : 0;
    if (silent > 80) throw new Unsure(`Solana didn't answer, so Lumi doesn't know if this trade landed (${sig}). The balances here are always read from the chain.`);
    await push();
  }
}

/** How much the vault paid and got in a landed transaction, from its token balances before and after. */
async function landed(conn: Connection, sig: string, authority: PublicKey, input: PublicKey, output: PublicKey) {
  for (let i = 0; i < 5; i++) {
    const m = (await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null))?.meta;
    if (m) {
      const at = (list: typeof m.preTokenBalances, mint: PublicKey) =>
        (list ?? []).filter((b) => b.owner === authority.toBase58() && b.mint === mint.toBase58()).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
      const diff = (mint: PublicKey) => at(m.postTokenBalances, mint) - at(m.preTokenBalances, mint);
      const r = { input: -diff(input), output: diff(output) };
      return r.input > 0n && r.output > 0n ? r : null;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

/** What the exchanges take each way on a token, in %: half of what buying $25 and selling it straight back would lose. */
export async function poolCost(sym: Sym) {
  const { mintOf } = mainnet;
  const usdc = 25_000_000n;
  const buy = await jupQuote(mintOf(BASE), mintOf(sym), usdc, SLIPPAGE_BPS, 44);
  const back = await jupQuote(mintOf(sym), mintOf(BASE), BigInt(buy.outAmount), SLIPPAGE_BPS, 44);
  return Math.max(0, ((1 - Number(back.outAmount) / Number(usdc)) * 100) / 2);
}
