# Day 0: can a Lean vault trade through Jupiter?

**Yes.** A program written in Lean and compiled with lean-svm can pass a real Jupiter swap through and sign for
its own vault address. Tested on 19 Dec 2026.

## What was built

`vault/Spike.lean`: a 2 KB program (229 sBPF instructions) with one instruction, *relay*. It takes a list of
unique accounts and a table of `(index, flags)` pairs, rebuilds the target instruction's account list from them
(Jupiter repeats accounts, and lean-svm's input parser refuses duplicates, so the table is how repeats get
through), and calls the target with the vault's program address `["lumi", bump]` signing.

The stack frame is 3,752 of the 4,096 bytes sBPF allows. That frame sets the limits: **40 unique accounts** and
**64 account entries** in the relayed instruction.

## LiteSVM (`vault/litesvm`, real SPL Token program)

| Test | Result |
|---|---|
| Relay a TransferChecked, vault signs (5 accounts) | pass, 1,557 CU |
| Same with 40 accounts and 40 entries, one repeated | pass, 4,832 CU |
| Wrong bump | refused by the runtime (bad signer seeds) |
| Signer flag on an account nobody signed | refused (`PrivilegeEscalation`) |
| 41 accounts | refused (custom error 1) |
| Index out of range | refused (custom error 2) |

## Real Jupiter routes on a surfpool mainnet fork (`vault/fork/swap.mjs`)

Routes come from Jupiter's public API with the vault as the swapping wallet; the transaction goes only to the
local fork. Every successful swap returned exactly the quoted amount (one was 1 unit under, inside slippage).

| Swap | Route | Unique accounts | Tx bytes | CU |
|---|---|---|---|---|
| 0.01 SOL → USDC | PancakeSwap > Deriverse | 32 | 759 | 115,352 |
| 0.01 SOL → USDC | Whirlpool > Whirlpool | 29 | 776 | 78,903 |
| 0.5 SOL → USDC | Whirlpool | 15 | 511 | 38,360 |
| 0.01 SOL → USDC | Raydium CLMM > Deriverse | 32 | 759 | 100,817 |
| 0.5 SOL → USDC | PancakeSwap | 17 | 582 | 72,431 |
| 0.01 SOL → USDC | Meteora DLMM Pro | 19 | 635 | 44,825 |
| 0.5 SOL → USDC | Raydium CLMM | 17 | 613 | 54,889 |
| 0.5 SOL → USDC | Archer | 13 | 511 | 23,941 |
| 0.05 SOL → BONK | Whirlpool | 15 | 511 | 39,941 |
| 0.05 SOL → WIF | Whirlpool | 15 | 511 | 40,643 |
| 0.05 SOL → JUP | Saber > Whirlpool > Meteora DLMM | 38 | 858 | 140,367 |
| 0.01 SOL → USDC (maxAccounts 64) | Whirlpool > Whirlpool > Deriverse | **41** | 946 | refused, error 1 |

## What this means for the build

- **Ask Jupiter for `maxAccounts` ≤ 50** and retry with a lower value if a route comes back with more than 40
  unique accounts. Routes stay good at that size.
- **Compute is not a problem.** The relay itself costs a few thousand CU; the routes above used 24k–140k of the
  1.4M a transaction can have, leaving plenty for the before/after checks.
- **Transactions are small** (511–946 bytes with Jupiter's lookup tables), under even the old 1,232-byte limit.
- **Call depth was fine**: vault → Jupiter → DEX → Token is 4 levels; mainnet allows 5. A DEX that itself calls
  deeper (for example a Token-2022 transfer hook) could hit the limit; the app would see the error and requote.

## Not covered yet

- The checks the real vault adds around the swap (balances before and after, allowed mints, caps). They are
  plain reads and comparisons, so they don't change the picture above.
- Mainnet itself. The fork runs Agave 4.2.1 with all features on (`--features-all`). Other
  programs built with lean-svm already run on mainnet, so its output deploys there.
