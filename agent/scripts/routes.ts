// Can the vault trade every token on live mainnet routes right now? Builds the swaps and sends nothing.
//   SOLANA_RPC=<mainnet rpc> npx tsx scripts/routes.ts [SYM,SYM]
import { ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage } from "@solana/web3.js";
import { mainnet, type Sym } from "@lumi/shared/vault";
import { vaultSwap } from "@lumi/shared/jupiter";

const { SYMS, mintOf, programOf, units, whole, openAta, PROGRAM, FEE_OWNER, authorityOf, connection } = mainnet;
const conn = connection();
const agent = Keypair.generate().publicKey;
const state = Keypair.generate().publicKey;
const [authority] = authorityOf(state);
const mint = (s: Sym) => ({ mint: mintOf(s), program: programOf(s) });
const list = (process.argv[2]?.split(",") ?? SYMS.filter((s) => s !== "USDC")) as Sym[];
let bad = 0;

for (const sym of list) {
  for (const usd of [10, 40, 200]) {
    let got = 0n;
    for (const side of ["buy", "sell"] as const) {
      const [from, to]: [Sym, Sym] = side === "buy" ? ["USDC", sym] : [sym, "USDC"];
      try {
        const s = await vaultSwap(conn, {
          program: PROGRAM, agent, state, authority, input: mint(from), output: mint(to), base: mint("USDC"), feeOwner: FEE_OWNER,
          amount: side === "buy" ? units("USDC", usd) : got, slippageBps: 100,
        });
        if (side === "buy") got = BigInt(s.quote.outAmount);
        // the size it would really have: compute budget, and on a buy the token account opened in the same transaction
        const instructions = [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5000 }),
          ...(side === "buy" ? [openAta(agent, authority, sym)] : []), s.ix,
        ];
        let size = 9999;
        try {
          size = 65 + new TransactionMessage({ payerKey: agent, recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message(s.tables).serialize().length;
        } catch {
          // too big to even serialize
        }
        if (size > 1232) bad++;
        const trip = side === "sell" ? `, round trip ${((1 - whole("USDC", BigInt(s.quote.outAmount)) / usd) * 100).toFixed(2)}%` : "";
        console.log(size > 1232 ? "TOO BIG" : "ok", side, sym, `$${usd}: ${s.route} | ${s.accounts} accounts, ${size} bytes${trip}`);
      } catch (e) {
        bad++;
        console.log("FAIL", side, sym, `$${usd}`, String((e as Error).message).slice(0, 120));
        if (side === "buy") break;
      }
    }
  }
}
console.log(bad ? `${bad} failed` : "every token can be traded");
process.exit(bad ? 1 : 0);
