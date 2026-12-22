/**
 * Talking to the Lumi vault on chain: addresses, the state account, and every instruction, byte for byte as
 * `vault/Program.lean` reads them. Shared by the site, the agent and the end-to-end checks.
 *
 * `vaultOn(network)` is the whole client for one network. `devnet` trades test tokens through a test exchange;
 * `mainnet` holds real tokens and trades through Jupiter (`jupiter.ts`). The plain exports at the bottom are devnet's.
 */
import { Buffer } from "buffer";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, type Commitment,
} from "@solana/web3.js";
import DEVNET from "./devnet.json" with { type: "json" };
import MAINNET from "./mainnet.json" with { type: "json" };

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
export const STATE_LEN = 432;
export const BASE = "USDC";

const env = (web: string | undefined, node: string) =>
  web ?? (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env[node];
const web = (import.meta as { env?: Record<string, string> }).env;

/** The same token names on both networks, so a plan reads the same on either. */
export type Sym = keyof typeof DEVNET.tokens & keyof typeof MAINNET.tokens;
type Token = { mint: string; decimals: number; token2022?: boolean };
type Net = { network: string; lumi: string; exchange: string; feeOwner: string; tokens: Record<Sym, Token> };

export function ata(owner: PublicKey, mint: PublicKey, program = TOKEN_PROGRAM) {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), program.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];
}

/** Create the owner's token account unless it is already there. */
export function createAtaIx(payer: PublicKey, owner: PublicKey, mint: PublicKey, program = TOKEN_PROGRAM) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint, program), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: program, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // create idempotent
  });
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const setU64 = (b: Uint8Array, n: bigint, at: number) => view(b).setBigUint64(at, n, true);
const readU64 = (b: Uint8Array, at: number) => view(b).getBigUint64(at, true);
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  setU64(b, n, 0);
  return b;
};

/** Left in the wallet when depositing SOL: network fees and the small rent of a token account. */
const KEEP_LAMPORTS = 10_000_000;

// ---------- the state ----------

export type Limits = { maxBuy: bigint; dailyBuy: bigint; maxSellBps: bigint; allowed: Sym[] };
export type VaultState = {
  address: PublicKey;
  authority: PublicKey;
  bump: number;
  paused: boolean;
  owner: PublicKey;
  agent: PublicKey;
  limits: Limits;
  day: bigint;
  spent: bigint;
};

/** The vault's custom errors, in words (`Program.lean`, Custom 1–19). */
export const ERRORS: Record<number, string> = {
  1: "Only the vault's owner can do that.",
  2: "Only the vault's agent can trade.",
  3: "The vault is paused.",
  4: "Pick two different tokens.",
  5: "That token isn't on the vault's list.",
  6: "Every trade needs USDC on one side.",
  7: "That's over the per-trade cap.",
  8: "That would pass today's buying budget.",
  9: "That's more of the position than one sale may sell.",
  10: "The trade gave back less than the minimum.",
  11: "Those limits aren't valid (USDC must be on the list, and the sell share at most 100%).",
  12: "An account doesn't belong to this vault.",
  13: "A token account isn't in the state the vault requires.",
  14: "The route touched another of the vault's token accounts.",
  15: "The vault only trades through its exchange.",
  16: "Too many accounts in one trade.",
  17: "The route referred to an account that isn't there.",
  18: "The fee account isn't Lumi's.",
  19: "The trade didn't move the tokens it should have.",
};

/** Build a transaction ready for signing. */
export async function prepare(conn: Connection, payer: PublicKey, ixs: TransactionInstruction[]) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
  return { tx, blockhash, lastValidBlockHeight };
}

/** The client for one network. */
export function vaultOn(NET: Net, RPC: string) {
  const NETWORK = NET;
  const PROGRAM = new PublicKey(NET.lumi);
  const FEE_OWNER = new PublicKey(NET.feeOwner);
  const SYMS = Object.keys(NET.tokens) as Sym[];
  const tok = (s: Sym) => NET.tokens[s];
  const mintOf = (s: Sym) => new PublicKey(NET.tokens[s].mint);
  const programOf = (s: Sym) => (NET.tokens[s].token2022 ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM);
  const symOfMint = (m: string) => SYMS.find((s) => NET.tokens[s].mint === m);
  /** On mainnet SOL in the vault is wrapped SOL; people hold the plain kind, so deposits wrap it and withdrawals unwrap it. */
  const native = (s: Sym) => NET.tokens[s].mint === WRAPPED_SOL;
  const ataFor = (owner: PublicKey, s: Sym) => ata(owner, mintOf(s), programOf(s));
  const openAta = (payer: PublicKey, owner: PublicKey, s: Sym) => createAtaIx(payer, owner, mintOf(s), programOf(s));
  const connection = (commitment: Commitment = "confirmed") => new Connection(RPC, commitment);

  function authorityOf(state: PublicKey) {
    return PublicKey.findProgramAddressSync([Buffer.from("lumi"), state.toBuffer()], PROGRAM);
  }

  /** Whole-token amount to the token's smallest unit. */
  function units(s: Sym, amount: number): bigint {
    const d = tok(s).decimals;
    const [w, f = ""] = amount.toFixed(d).split(".");
    return BigInt(w) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0");
  }
  const whole = (s: Sym, n: bigint) => Number(n) / 10 ** tok(s).decimals;

  function decodeState(address: PublicKey, d: Uint8Array): VaultState | null {
    const b = Buffer.from(d);
    if (b.length !== STATE_LEN || b[0] !== 1) return null;
    const n = b[3];
    const allowed: Sym[] = [];
    for (let i = 0; i < n; i++) {
      const s = symOfMint(new PublicKey(b.subarray(176 + 32 * i, 208 + 32 * i)).toBase58());
      if (s) allowed.push(s);
    }
    return {
      address,
      bump: b[1],
      paused: b[2] !== 0,
      owner: new PublicKey(b.subarray(8, 40)),
      agent: new PublicKey(b.subarray(40, 72)),
      authority: new PublicKey(b.subarray(104, 136)),
      limits: { maxBuy: readU64(b, 136), dailyBuy: readU64(b, 144), maxSellBps: readU64(b, 152), allowed },
      day: readU64(b, 160),
      spent: readU64(b, 168),
    };
  }

  /** The vaults this wallet owns. */
  async function findVaults(conn: Connection, owner: PublicKey): Promise<VaultState[]> {
    const res = await conn.getProgramAccounts(PROGRAM, {
      filters: [{ dataSize: STATE_LEN }, { memcmp: { offset: 8, bytes: owner.toBase58() } }],
    });
    return res.map((r) => decodeState(r.pubkey, r.account.data)).filter((v): v is VaultState => !!v);
  }

  async function loadVault(conn: Connection, address: PublicKey) {
    const a = await conn.getAccountInfo(address);
    return a ? decodeState(address, a.data) : null;
  }

  /**
   * Token balances (smallest units) of the given owner's token accounts for each token. For a person's wallet pass
   * `wallet: true`: on mainnet their SOL is then the plain SOL they can deposit, less a little kept for network fees.
   */
  async function balances(conn: Connection, owner: PublicKey, wallet = false): Promise<Record<Sym, bigint>> {
    const plain = wallet && SYMS.some(native);
    const keys = SYMS.map((s) => (plain && native(s) ? owner : ataFor(owner, s)));
    const infos = await conn.getMultipleAccountsInfo(keys);
    const out = {} as Record<Sym, bigint>;
    SYMS.forEach((s, i) => {
      const a = infos[i];
      if (plain && native(s)) out[s] = BigInt(Math.max(0, (a?.lamports ?? 0) - KEEP_LAMPORTS));
      else out[s] = a && a.data.length >= 72 ? readU64(a.data, 64) : 0n;
    });
    return out;
  }

  // ---------- instructions ----------

  function limitsData(head: Buffer, l: Limits, agent: PublicKey) {
    return Buffer.concat([
      head,
      u64(l.maxBuy),
      u64(l.dailyBuy),
      u64(l.maxSellBps),
      agent.toBuffer(),
      ...l.allowed.map((s) => mintOf(s).toBuffer()),
    ]);
  }

  /** Open a vault: create its state account at a fresh keypair (which must also sign), then `open`. */
  async function openIxs(conn: Connection, owner: PublicKey, state: Keypair, l: Limits, agent: PublicKey) {
    const [auth, bump] = authorityOf(state.publicKey);
    const lamports = await conn.getMinimumBalanceForRentExemption(STATE_LEN);
    const base = mintOf(BASE);
    const head = Buffer.alloc(8);
    head[0] = 0;
    head[1] = bump;
    head[2] = l.allowed.length;
    return [
      SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: state.publicKey, lamports, space: STATE_LEN, programId: PROGRAM }),
      openAta(owner, auth, BASE),
      new TransactionInstruction({
        programId: PROGRAM,
        keys: [
          { pubkey: owner, isSigner: true, isWritable: true },
          { pubkey: state.publicKey, isSigner: true, isWritable: true },
          { pubkey: auth, isSigner: false, isWritable: false },
          { pubkey: base, isSigner: false, isWritable: false },
          { pubkey: ataFor(auth, BASE), isSigner: false, isWritable: true },
          { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
        ],
        data: limitsData(head, l, agent),
      }),
    ];
  }

  function configureIx(owner: PublicKey, state: PublicKey, l: Limits, agent: PublicKey) {
    const head = Buffer.alloc(8);
    head[0] = 1;
    head[1] = l.allowed.length;
    return new TransactionInstruction({
      programId: PROGRAM,
      keys: [
        { pubkey: owner, isSigner: true, isWritable: false },
        { pubkey: state, isSigner: false, isWritable: true },
      ],
      data: limitsData(head, l, agent),
    });
  }

  function pauseIx(owner: PublicKey, state: PublicKey, paused: boolean) {
    return new TransactionInstruction({
      programId: PROGRAM,
      keys: [
        { pubkey: owner, isSigner: true, isWritable: false },
        { pubkey: state, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([2, paused ? 1 : 0]),
    });
  }

  function withdrawIxs(owner: PublicKey, v: VaultState, s: Sym, amount: bigint) {
    const to = ataFor(owner, s);
    const ixs = [
      openAta(owner, owner, s),
      new TransactionInstruction({
        programId: PROGRAM,
        keys: [
          { pubkey: owner, isSigner: true, isWritable: false },
          { pubkey: v.address, isSigner: false, isWritable: false },
          { pubkey: v.authority, isSigner: false, isWritable: false },
          { pubkey: mintOf(s), isSigner: false, isWritable: false },
          { pubkey: ataFor(v.authority, s), isSigner: false, isWritable: true },
          { pubkey: to, isSigner: false, isWritable: true },
          { pubkey: programOf(s), isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([Buffer.from([3, 0, 0, 0, 0, 0, 0, 0]), u64(amount)]),
      }),
    ];
    // closing the wrapped account turns it back into plain SOL in the owner's wallet
    if (native(s)) {
      ixs.push(new TransactionInstruction({
        programId: TOKEN_PROGRAM,
        keys: [
          { pubkey: to, isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([9]), // CloseAccount
      }));
    }
    return ixs;
  }

  /** A plain transfer from the owner's wallet into the vault. The vault needs no instruction for this. */
  function depositIxs(owner: PublicKey, v: Pick<VaultState, "authority">, s: Sym, amount: bigint) {
    const to = ataFor(v.authority, s);
    if (native(s)) {
      return [
        openAta(owner, v.authority, s),
        SystemProgram.transfer({ fromPubkey: owner, toPubkey: to, lamports: amount }),
        new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [{ pubkey: to, isSigner: false, isWritable: true }], data: Buffer.from([17]) }), // SyncNative
      ];
    }
    return [
      openAta(owner, v.authority, s),
      new TransactionInstruction({
        programId: programOf(s),
        keys: [
          { pubkey: ataFor(owner, s), isSigner: false, isWritable: true },
          { pubkey: mintOf(s), isSigner: false, isWritable: false },
          { pubkey: to, isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([Buffer.from([12]), u64(amount), Buffer.from([tok(s).decimals])]), // TransferChecked
      }),
    ];
  }

  function explain(e: unknown): string {
    const err = e as { message?: string; logs?: string[]; transactionLogs?: string[] };
    const s = String(err?.message ?? e);
    const logs = (err?.logs ?? err?.transactionLogs ?? []).join("\n") + "\n" + s;
    // the first program to fail is the one whose error it is: only then is it one of the vault's own codes
    const first = logs.match(/Program (\w+) failed: custom program error: 0x([0-9a-f]+)/i);
    if (first && first[1] === PROGRAM.toBase58()) {
      const code = parseInt(first[2], 16);
      if (ERRORS[code]) return ERRORS[code];
    }
    if (/Program log: AnchorError.*Slippage|SlippageToleranceExceeded/i.test(logs) || (first && first[1] === NET.exchange && first[2] === "1771")) {
      return "The price moved before the trade landed, so it was cancelled.";
    }
    if (/User rejected|rejected the request|declined/i.test(s)) return "You cancelled it in your wallet.";
    if (/insufficient (funds|lamports)/i.test(logs)) return "Not enough tokens or SOL for that.";
    if (first && first[1] === TOKEN_PROGRAM.toBase58() && first[2] === "1") return "Not enough tokens for that.";
    if (/Blockhash not found|block height exceeded/i.test(s)) return "It took too long. Try again.";
    return s.length > 160 ? s.slice(0, 160) + "…" : s;
  }

  return {
    NETWORK, PROGRAM, FEE_OWNER, SYMS, tok, mintOf, programOf, symOfMint, native, ataFor, openAta,
    connection, authorityOf, units, whole, decodeState, findVaults, loadVault, balances, openIxs, configureIx, pauseIx, withdrawIxs, depositIxs, explain,
  };
}
export type Vaults = ReturnType<typeof vaultOn>;

// ---------- the two networks ----------

export const devnet = vaultOn(DEVNET, env(web?.VITE_DEVNET_RPC, "SOLANA_RPC") ?? "https://api.devnet.solana.com");
export const mainnet = vaultOn(MAINNET, env(web?.VITE_MAINNET_RPC, "SOLANA_RPC") ?? "https://api.mainnet-beta.solana.com");

/** Devnet's client under plain names, for the test vault and its scripts. */
export const {
  NETWORK, PROGRAM, SYMS, tok, mintOf, connection, authorityOf, units, whole, findVaults, loadVault, balances, openIxs, configureIx,
  pauseIx, withdrawIxs, depositIxs, explain,
} = devnet;
export const EXCHANGE = new PublicKey(DEVNET.exchange);
export const FEE_TOKEN = new PublicKey(DEVNET.feeToken);

/** Devnet only: test tokens from the test exchange's faucet. */
export function faucetIxs(user: PublicKey, s: Sym, amount: bigint) {
  const t = DEVNET.tokens[s];
  const mint = mintOf(s);
  const data = Buffer.alloc(24);
  data[0] = 3;
  data[1] = t.poolBump;
  setU64(data, amount, 8);
  return [
    createAtaIx(user, user, mint),
    new TransactionInstruction({
      programId: EXCHANGE,
      keys: [
        { pubkey: new PublicKey(t.poolAuth), isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: true },
        { pubkey: ata(user, mint), isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      ],
      data,
    }),
  ];
}

/**
 * Devnet only: a swap through the vault. The exchange is the test stand-in, which pays `amountOut` from its pool;
 * the site sets `amountOut` from live mainnet prices. On mainnet `vaultSwap` in jupiter.ts does this.
 */
export function swapIxs(agent: PublicKey, v: VaultState, inS: Sym, outS: Sym, amountIn: bigint, amountOut: bigint, minOut: bigint) {
  const auth = v.authority;
  const inMint = mintOf(inS);
  const outMint = mintOf(outS);
  const vin = ata(auth, inMint);
  const vout = ata(auth, outMint);
  const route: [PublicKey, boolean, boolean][] = [
    [auth, false, true],
    [vin, true, false],
    [inMint, false, false],
    [new PublicKey(DEVNET.tokens[inS].pool), true, false],
    [new PublicKey(DEVNET.tokens[outS].pool), true, false],
    [outMint, false, false],
    [vout, true, false],
    [new PublicKey(DEVNET.tokens[outS].poolAuth), false, false],
    [TOKEN_PROGRAM, false, false],
  ];
  const keys: [PublicKey, boolean, boolean][] = [
    [agent, false, true],
    [v.address, true, false],
    [auth, false, false],
    [vin, true, false],
    [vout, true, false],
    [mintOf(BASE), false, false],
    [FEE_TOKEN, true, false],
    [TOKEN_PROGRAM, false, false],
    [EXCHANGE, false, false],
  ];
  const pairs: number[] = [];
  for (const [k, w, s] of route) {
    let i = keys.findIndex(([a]) => a.equals(k));
    if (i < 0) {
      keys.push([k, w, false]);
      i = keys.length - 1;
    } else if (w) keys[i][1] = true;
    pairs.push(i, (w ? 1 : 0) | (s ? 2 : 0));
  }
  const exch = Buffer.alloc(24);
  exch[0] = 0;
  exch[1] = DEVNET.tokens[outS].poolBump;
  setU64(exch, amountIn, 8);
  setU64(exch, amountOut, 16);
  const data = Buffer.concat([Buffer.from([4, route.length, 0, 0, 0, 0, 0, 0]), u64(minOut), Buffer.from(pairs), exch]);
  return [
    createAtaIx(agent, auth, outMint),
    new TransactionInstruction({
      programId: PROGRAM,
      keys: keys.map(([pubkey, isWritable, isSigner]) => ({ pubkey, isWritable, isSigner })),
      data,
    }),
  ];
}
