# Lumi vault: spec

The vault holds a user's tokens. The user (owner) can always take them out. Lumi's agent can only swap, through
Jupiter, inside limits the owner set. Every promise below gets a Lean proof about the program.

## Accounts

- **Vault state** (owned by the program, at a fresh keypair that signs `open`): owner, agent,
  bump, base mint, limits, the day's counters, a paused flag, the allowed-mint list.
- **Authority**: the program address `["lumi", vault state, bump]`. It owns the vault's token accounts and signs
  swaps. Nobody holds its key.
- **Token accounts**: associated token accounts of the authority, one per mint the vault holds.

## Instructions

| Instruction | Who | What |
|---|---|---|
| `open` | owner | create the vault state with an agent and limits |
| `withdraw` | owner | any amount of any token to any account. Works even when paused |
| `configure` | owner | change limits, the agent or the allowed mints (up to 8) |
| `pause` | owner | the kill switch (on or off): while paused, `swap` always fails |
| `swap` | agent | relay one Jupiter instruction, with checks before and after |

Deposits are plain token transfers to the authority's token accounts, so they need no instruction.

## `swap` checks

Before the call:
1. The signer is the vault's agent, and the vault is not paused.
2. The target program is Jupiter v6 (`JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`), fixed in the program.
3. The swap names an input and an output token account of the vault; their mints are on the allowed list.
4. **No other token account owned by the authority is passed to Jupiter.** A program can only touch accounts it
   is given, so the rest of the vault cannot move.
5. Read both balances.

After the call:
6. Input spent ≤ the per-trade cap and ≤ what's left of today's cap.
7. Output received ≥ the minimum the swap stated, and the output went to the vault's own account.
8. Add the spend to today's counter (it resets each UTC day).

## Promises, proved on the model

The model is `vault/Lumi/Model.lean`; the proofs are `vault/Lumi/Proofs.lean` (core Lean, standard axioms
only, checked by `vault/scripts/CheckAxioms.lean`). `vault/Tests/Scenarios.lean` replays 21 cases.

| Promise | Theorem |
|---|---|
| Only the owner can withdraw | `withdraw_ok` |
| The owner can always withdraw, paused or not | `owner_can_withdraw` |
| Only the owner changes the agent, the limits or the pause | `configure_ok`, `setPaused_ok` |
| The owner can always pause | `owner_can_pause` |
| Only the agent swaps, never while paused, only allowed tokens, base on one side | `swap_ok`, `paused_no_swap` |
| Only allowed tokens come in | `swap_out_allowed` |
| A buy spends at most `maxBuy` | `buy_le_maxBuy` |
| Buys in one UTC day spend at most `dailyBuy` | `buy_daily`, `run_buys_le_daily`, `day_total_le_daily` |
| A sell takes at most `maxSellBps` of the position | `sell_le_share` |
| A swap changes only the two tokens it trades | `swap_other_mints` |
| A swap never changes the owner, agent, limits or pause | `swap_keeps_control` |
| The fee is at most 1% of the base side | `buy_fee`, `sell_fee` |

## Open decisions

- **What the caps measure: decided (19 Dec).** Caps count tokens, not dollars: buys are capped in the base
  token per trade and per UTC day, a sell by its share of the position. Every swap must have the base on one
  side. Dollar caps need an on-chain price feed: a later version.
- **A rogue agent can still sell at a bad price** within the caps, through a route it picks. The caps bound the
  damage per trade and per day; a price floor needs the price feed above.
- **The fee.** A capped fee per swap (about 0.2%) to a fixed fee account, proved.
- **Upgradeable or frozen** at launch.

## The program (`vault/Program.lean`)

Written in lean-svm and compiled to sBPF v3: 13,224 bytes, about 1,600 instructions, no heap, largest stack frame
3,776 of 4,096 bytes. The byte layout of each instruction and of the 432-byte state is in the file's header.
Jupiter's address is fixed in the program. The fee is 0.2% (`FEE_BPS = 20`, proved under the 1% cap), paid in
the base token to a token account of `FEE_OWNER`, **a placeholder to set before any deploy**.

Beyond the model, the program also checks: the authority is the one `open` stored (and `open` proves it with
a signed transfer of 0 tokens); the vault's token accounts have no delegate and no close authority, before and
after Jupiter; no other vault token account is passed to Jupiter; at most 40 accounts.

### Tests (`vault/litesvm/src/bin/vault.rs`)

LiteSVM runs the program with the real SPL Token program and a stand-in for Jupiter (`vault/Mock.lean`, loaded
at Jupiter's address), which can also misbehave.

- 36 fixed cases: open (wrong bump, base not allowed, twice), buys and sells against every cap, a stranger or the
  owner swapping, tokens not allowed, token for token, a route that names another vault account, a route that
  leaves a delegate, a program other than Jupiter, a fake authority, someone else's fee account, 40 and 41
  accounts, the owner's pause, withdraw-while-paused, agent replacement.
- Random runs: 3 seeds × 3,000 steps of swaps, deposits, withdrawals, pauses, reconfigurations and clock jumps
  by the owner, the agent and strangers. After every step the program and a copy of the model agree on success
  or failure and, on success, on every balance, the fees and the day counter (about 1,000 successful swaps).
- A buy through the stand-in costs 7,547 CU; real Jupiter routes add 24k–140k (`DAY0.md`).

The full mainnet build has also traded real Jupiter routes on a local surfpool fork of mainnet
(`agent/scripts/fork-vault.ts`, 21 Dec): open, buy and sell of all seven tokens (four of them Token-2022), the caps,
the pause, and the owner withdrawing while paused.

`vault/scripts/test.sh` runs the proofs, the scenarios, the builds and all tests.

## On mainnet

Deployed on 22 December 2026.

| | |
|---|---|
| Program | `HEdDjyoVYkiZ7TQfKrYMzpdir3rAy7bAaHH63aeTtgqd` |
| Size and SHA-256 | 13,224 bytes, `f8c792e52584c9aff7aebb80c263ec0d046b9fd1108dc8bb2fdc1d10b2287593` |
| Only exchange it calls | Jupiter, `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` |
| Fee owner | `EXrJb7kANasH2QuqJPiJyZkZn73koYr3DthP3AcZZjFS` |
| Can be updated by | `k2afvuoPz7fYFyvWc4CHqDjJdbME6QsTYL1joYzQpvW`, until it's frozen |

It is `Program.lean` with that fee owner. To check it, build it and compare it with what's on chain:

    sh vault/scripts/build-net.sh mainnet JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 EXrJb7kANasH2QuqJPiJyZkZn73koYr3DthP3AcZZjFS
    solana program dump HEdDjyoVYkiZ7TQfKrYMzpdir3rAy7bAaHH63aeTtgqd onchain.so --url mainnet-beta
    shasum -a 256 vault/build/lumi-mainnet.so onchain.so

The Solana CLI must be 4.x: older ones can't read sBPF v3. `agent/scripts/live.ts` asks the live program to open, pause and
reconfigure a vault, in simulation only.

## The program, proved (`vault/Link/`)

The proofs above are about the model. These are about the program itself: its Lean source, with the meaning
the Lean Solana Kit gives it (memory as bytes, each instruction a function from one machine state to the next).

| What the program does | Theorem |
|---|---|
| `pause`, `configure` and `withdraw` succeed only if the first account signed and is the owner stored in the vault | `pause_owner_only`, `configure_owner_only`, `withdraw_owner_only` |
| If `swap` succeeds, the vault is an open vault of this program, its stored agent signed, and it isn't paused | `swap_ok` |
| ...a buy spent at most `maxBuy`, and with the day's earlier buys at most `dailyBuy`; a sell took at most `maxSellBps` of the position; the day's counter left behind is the model's | `swap_ok` |
| The program's cap checks, on 64-bit words, accept exactly what the model's accept on whole numbers; the multiply-then-divide is exact | `settleBuy_ok`, `settleBuy_of`, `settleSell_ok`, `mulDiv64_exact` |
| **A swap the program accepted is a swap the model accepts, with the same amounts, leaving the same count and day** | `swap_buy_in_model`, `swap_sell_in_model` |

So the model's theorems (the per-trade cap, the daily cap over any sequence of trades, the sell share, no
trades while paused) hold of the program's swaps. All rest on Lean's three standard axioms
(`vault/scripts/CheckAxioms.lean`).

What makes this possible: `swap` reads the limits and the day's count before it calls Jupiter, and writes the new
count last, so nothing Jupiter does in between can touch what the caps are checked against.

What these proofs take as given:

- **The kit's Lean meaning of the program.** The proofs are about the Lean source. That the compiled sBPF does the
  same is trusted to lean-svm's compiler and tested (LiteSVM, devnet), not proven; the kit's `refine_auto`
  proves that step only for small programs today.
- **Two checks done by the token program**, which the model makes itself: a buy can't spend more base than the
  vault holds (`insufficientFunds`), and the model's balances are the ones the program read.
- **Jupiter's part.** As in the model, what Jupiter did is an input: the amounts are what the vault's two
  accounts show before and after its call.

### Not yet

- A proof that the compiled program matches its Lean source.
- Real trades through the mainnet program, and freezing it.
