// Set up Lumi's devnet test market: one test mint per token on the desk, each minted only by the test
// exchange (its authority is the exchange's pool address), a pool for each, filled from the faucet, and the
// fee wallet's test-USDC account. Writes the public addresses to the site.
//
//   node devnet-setup.mjs <keys dir> <out.json>
//
// The keys dir holds deployer.json (pays) and fee-wallet.json; mint keypairs are created there on first run,
// so running it again reuses them.
import fs from "node:fs";
import path from "node:path";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, getMintLen,
} from "@solana/spl-token";

const [keysDir, out] = process.argv.slice(2);
if (!keysDir || !out) throw new Error("usage: node devnet-setup.mjs <keys dir> <out.json>");

const RPC = process.env.RPC ?? "https://api.devnet.solana.com";
const LUMI = new PublicKey("9WPAttXCnGvuUauppFnfjA9Fwx3UXkAXkmq9Qqa1KYjm");
const EXCHANGE = new PublicKey("CQ3wRckUsgi38KnRVq2EfFHzrEz8hZb2MkvGtGxpXQk2");

// the test tokens: symbol, decimals, and how much the pool starts with (whole tokens)
const TOKENS = [
  ["USDC", 6, 50_000_000],
  ["SOL", 9, 500_000],
  ["JitoSOL", 9, 400_000],
  ["JUP", 6, 100_000_000],
  ["RAY", 6, 20_000_000],
  ["PYTH", 6, 500_000_000],
  ["BONK", 5, 9_000_000_000_000],
  ["WIF", 6, 200_000_000],
];

const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(keysDir, f)))));
const conn = new Connection(RPC, "confirmed");
const payer = load("deployer.json");
const fee = load("fee-wallet.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(ixs, signers) {
  for (let k = 0; ; k++) {
    try {
      return await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer, ...signers], { commitment: "confirmed" });
    } catch (e) {
      if (k >= 4) throw e;
      console.log("  retrying:", String(e.message ?? e).slice(0, 120));
      await sleep(2000 * (k + 1));
    }
  }
}

function faucetIx(mint, poolAuth, bump, dest, amount) {
  const data = Buffer.alloc(24);
  data[0] = 3;
  data[1] = bump;
  data.writeBigUInt64LE(BigInt(amount), 8);
  return new TransactionInstruction({
    programId: EXCHANGE,
    keys: [
      { pubkey: poolAuth, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

const result = { network: "devnet", lumi: LUMI.toBase58(), exchange: EXCHANGE.toBase58(), feeOwner: fee.publicKey.toBase58(), tokens: {} };

for (const [sym, decimals, poolWhole] of TOKENS) {
  const file = `mint-${sym}.json`;
  if (!fs.existsSync(path.join(keysDir, file))) {
    fs.writeFileSync(path.join(keysDir, file), JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  }
  const mint = load(file);
  const [poolAuth, bump] = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.publicKey.toBuffer()], EXCHANGE);
  const pool = getAssociatedTokenAddressSync(mint.publicKey, poolAuth, true);

  if (!(await conn.getAccountInfo(mint.publicKey))) {
    const rent = await conn.getMinimumBalanceForRentExemption(getMintLen([]));
    await send([
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(mint.publicKey, decimals, poolAuth, null),
    ], [mint]);
    console.log(`${sym}: mint ${mint.publicKey.toBase58()}`);
  }
  const ixs = [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, pool, poolAuth, mint.publicKey)];
  const bal = await conn.getTokenAccountBalance(pool).catch(() => null);
  if (!bal || Number(bal.value.uiAmount ?? 0) < poolWhole / 2) {
    ixs.push(faucetIx(mint.publicKey, poolAuth, bump, pool, BigInt(poolWhole) * 10n ** BigInt(decimals)));
  }
  if (sym === "USDC") {
    const feeTok = getAssociatedTokenAddressSync(mint.publicKey, fee.publicKey);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, feeTok, fee.publicKey, mint.publicKey));
    result.feeToken = feeTok.toBase58();
  }
  await send(ixs, []);
  const now = await conn.getTokenAccountBalance(pool);
  console.log(`${sym}: pool ${pool.toBase58()} holds ${now.value.uiAmountString}`);
  result.tokens[sym] = { mint: mint.publicKey.toBase58(), decimals, poolAuth: poolAuth.toBase58(), poolBump: bump, pool: pool.toBase58() };
  await sleep(600);
}

fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
console.log("wrote", out);
