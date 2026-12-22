// What `land` says when the RPC misbehaves, with a pretend connection. Sends nothing.   npx tsx scripts/land.ts
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, type Connection } from "@solana/web3.js";
import { land } from "../src/trade";

const k = Keypair.generate();
const tx = new VersionedTransaction(new TransactionMessage({ payerKey: k.publicKey, recentBlockhash: PublicKey.default.toBase58(), instructions: [] }).compileToV0Message());
tx.sign([k]);
const down = () => Promise.reject(new Error("fetch failed"));
const st = (s: object | null) => () => Promise.resolve({ value: [s] });
/** Each call takes the next answer; the last one repeats. */
const fake = (statuses: (() => Promise<unknown>)[], heights: (() => Promise<number>)[], send = () => Promise.resolve("sig")) => {
  let [a, b] = [0, 0];
  return {
    sendRawTransaction: send,
    getSignatureStatuses: () => statuses[Math.min(a++, statuses.length - 1)](),
    getBlockHeight: () => heights[Math.min(b++, heights.length - 1)](),
    getTransaction: () => Promise.resolve(null),
  } as unknown as Connection;
};
const at = (n: number) => () => Promise.resolve(n);
const ok = st({ confirmationStatus: "confirmed", err: null });
const cases: [string, Connection, RegExp][] = [
  ["lands", fake([st(null), ok], [at(1)]), /^landed$/],
  ["the RPC drops out, then it lands", fake([down, down, ok], [down, down, at(1)]), /^landed$/],
  ["the first send fails, a later one lands", fake([st(null), ok], [at(1)], down as never), /^landed$/],
  ["lands in the last block", fake([st(null), ok], [at(101)]), /^landed$/],
  ["fails on chain", fake([st({ confirmationStatus: "confirmed", err: { InstructionError: [2, { Custom: 6 }] } })], [at(1)]), /InstructionError/],
  ["never lands", fake([st(null)], [at(1), at(101)]), /block height exceeded/],
  ["no answer at the end isn't called a failure", fake([st(null), down], [at(101)]), /doesn't know if this trade landed/],
];
let bad = 0;
await Promise.all(cases.map(async ([name, conn, want]) => {
  const got = await land(conn, tx, 100, 5).then(() => "landed", (e) => String(e.message));
  if (!want.test(got)) bad++;
  console.log(want.test(got) ? "PASS" : "FAIL", name, "→", got.slice(0, 90));
}));
console.log(bad ? `${bad} failed` : "all passed");
process.exit(bad ? 1 : 0);
