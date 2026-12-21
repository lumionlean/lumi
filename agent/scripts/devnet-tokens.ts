// Add test tokens to the devnet test exchange and to shared/devnet.json:
//   npx tsx scripts/devnet-tokens.ts <payer keypair json> <key dir> SYM:decimals [SYM:decimals ...]
// For each new symbol: a mint whose only minter is the exchange's pool address ["pool", mint], the pool's token
// account, and a full pool (via the exchange's faucet), so buys can be paid out. Mint keys go to <key dir>,
// never into the repo. Symbols already in devnet.json are left alone. Devnet only.
import fs from "node:fs";
import path from "node:path";
import { Buffer } from "buffer";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { EXCHANGE, TOKEN_PROGRAM, ata, connection, createAtaIx } from "@lumi/shared/vault";

const FILE = path.resolve(import.meta.dirname, "../../shared/devnet.json");
const [payerFile, keyDir, ...specs] = process.argv.slice(2);
if (!payerFile || !keyDir || !specs.length) throw new Error("usage: devnet-tokens.ts <payer> <key dir> SYM:decimals ...");

const conn = connection();
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(payerFile, "utf8"))));
const net = JSON.parse(fs.readFileSync(FILE, "utf8"));
const MINT_LEN = 82;
/** whole tokens put in each pool; plenty for paper-sized trades at any price */
const FILL = 10_000_000_000n;

for (const spec of specs) {
  const [sym, d] = spec.split(":");
  const decimals = Number(d);
  if (!sym || !(decimals >= 0 && decimals <= 9)) throw new Error(`bad spec ${spec}`);
  if (net.tokens[sym]) {
    console.log(sym, "already there");
    continue;
  }
  const keyFile = path.join(keyDir, `mint-${sym}.json`);
  const mint = fs.existsSync(keyFile)
    ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyFile, "utf8"))))
    : Keypair.generate();
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, JSON.stringify(Array.from(mint.secretKey)), { mode: 0o600 });
  const [poolAuth, poolBump] = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.publicKey.toBuffer()], EXCHANGE);
  const pool = ata(poolAuth, mint.publicKey);

  // InitializeMint2: mint authority = the pool address, no freeze authority
  const init = Buffer.alloc(67);
  init[0] = 20;
  init[1] = decimals;
  poolAuth.toBuffer().copy(init, 2);
  const lamports = await conn.getMinimumBalanceForRentExemption(MINT_LEN);
  const fill = Buffer.alloc(24);
  fill[0] = 3; // faucet mode: mint into the pool itself
  fill[1] = poolBump;
  fill.writeBigUInt64LE(FILL * 10n ** BigInt(decimals), 8);

  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, lamports, space: MINT_LEN, programId: TOKEN_PROGRAM }),
    new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }], data: init }),
    createAtaIx(payer.publicKey, poolAuth, mint.publicKey),
    new TransactionInstruction({
      programId: EXCHANGE,
      keys: [
        { pubkey: poolAuth, isSigner: false, isWritable: false },
        { pubkey: mint.publicKey, isSigner: false, isWritable: true },
        { pubkey: pool, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      ],
      data: fill,
    }),
  );
  const sig = await sendAndConfirmTransaction(conn, tx, [payer, mint], { commitment: "confirmed" });
  net.tokens[sym] = { mint: mint.publicKey.toBase58(), decimals, poolAuth: poolAuth.toBase58(), poolBump, pool: pool.toBase58() };
  fs.writeFileSync(FILE, JSON.stringify(net, null, 2) + "\n");
  console.log(sym, mint.publicKey.toBase58(), sig.slice(0, 12));
}
