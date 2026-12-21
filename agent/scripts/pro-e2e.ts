// Pro checkout against the live agent, on devnet: a fresh payer pays in USDC and in SOL, and the cases that
// must not turn Pro on are refused (paying too little, reusing one payment for another quote).
// Usage: npx tsx scripts/pro-e2e.ts <funder keypair.json> <agent url> [site origin]
import fs from "node:fs";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM, ata, connection, createAtaIx, faucetIxs, units } from "@lumi/shared/vault";

const [funderFile, AGENT, ORIGIN = "http://localhost:5210"] = process.argv.slice(2);
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(funderFile, "utf8"))));
const conn = connection();
let fails = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(ok ? "PASS" : "FAIL", name, extra);
  if (!ok) fails++;
};

type Quote = { reference: string; receiver: string; currency: string; amount: string; decimals: number; mint: string | null };
async function post(path: string, body: unknown) {
  const r = await fetch(AGENT + path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
  return r.json();
}

function payIxs(me: PublicKey, q: Quote, amount = BigInt(q.amount)) {
  const receiver = new PublicKey(q.receiver);
  const ref = { pubkey: new PublicKey(q.reference), isSigner: false, isWritable: false };
  if (q.currency === "SOL") {
    const ix = SystemProgram.transfer({ fromPubkey: me, toPubkey: receiver, lamports: amount });
    ix.keys.push(ref);
    return [ix];
  }
  const mint = new PublicKey(q.mint!);
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(amount, 1);
  data[9] = q.decimals;
  return [
    createAtaIx(me, receiver, mint),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [
        { pubkey: ata(me, mint), isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: ata(receiver, mint), isSigner: false, isWritable: true },
        { pubkey: me, isSigner: true, isWritable: false },
        ref,
      ],
      data,
    }),
  ];
}

async function main() {
  const payer = Keypair.generate();
  const me = payer.publicKey;
  const wallet = me.toBase58();
  console.log("payer", wallet);
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: me, lamports: Math.round(Number(process.env.FUND_SOL ?? 0.05) * LAMPORTS_PER_SOL) })), [funder]);
  await sendAndConfirmTransaction(conn, new Transaction().add(...faucetIxs(me, "USDC", units("USDC", 200))), [payer]);

  const before = await (await fetch(`${AGENT}/pro/${wallet}`)).json();
  check("a new wallet has no Pro", before.pro === false && before.was === 99, `$${before.usd}`);

  // too little: half the quote, must stay unpaid
  const q0: Quote = await post("/pro/quote", { wallet, currency: "USDC" });
  const s0 = await sendAndConfirmTransaction(conn, new Transaction().add(...payIxs(me, q0, BigInt(q0.amount) / 2n)), [payer]);
  const r0 = await post("/pro/confirm", { reference: q0.reference, sig: s0 });
  check("paying half doesn't turn Pro on", r0.paid === false);

  // USDC, the right amount
  const q1: Quote = await post("/pro/quote", { wallet, currency: "USDC" });
  check("USDC quote matches the price", Number(q1.amount) === before.usd * 1e6, q1.amount);
  const s1 = await sendAndConfirmTransaction(conn, new Transaction().add(...payIxs(me, q1)), [payer]);
  const r1 = await post("/pro/confirm", { reference: q1.reference, sig: s1 });
  const days1 = r1.until ? (r1.until - Date.now()) / 86400_000 : 0;
  check("paying 49 USDC turns Pro on for 30 days", r1.paid === true && r1.pro === true && days1 > 29.9 && days1 <= 30, days1.toFixed(2));

  // the same transaction can't pay a second quote
  const q2: Quote = await post("/pro/quote", { wallet, currency: "USDC" });
  const r2 = await post("/pro/confirm", { reference: q2.reference, sig: s1 });
  check("one payment can't be used twice", r2.paid === false);

  if (process.env.SKIP_SOL === "1") {
    console.log("     (SOL payment skipped)");
  } else {
  // SOL, found by its reference alone (as if the site closed before reporting the signature)
  const q3: Quote = await post("/pro/quote", { wallet, currency: "SOL" });
  console.log("     SOL quote", Number(q3.amount) / 1e9, "SOL");
  await sendAndConfirmTransaction(conn, new Transaction().add(...payIxs(me, q3)), [payer]);
  let r3: { paid?: boolean; until?: number } = {};
  for (let i = 0; i < 10 && !r3.paid; i++) {
    r3 = await post("/pro/confirm", { reference: q3.reference });
    if (!r3.paid) await new Promise((r) => setTimeout(r, 2000));
  }
  const days3 = r3.until ? (r3.until - Date.now()) / 86400_000 : 0;
  check("paying in SOL, found by reference, adds 30 more days", r3.paid === true && days3 > 59.9 && days3 <= 60, days3.toFixed(2));
  }

  const bad = await post("/pro/quote", { wallet, currency: "BONK" });
  check("other currencies are refused", typeof bad.error === "string", bad.error);

  console.log(fails ? `${fails} failed` : "all passed");
  process.exit(fails ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
