<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/banner-dark.webp">
  <img src="docs/img/banner-light.webp" alt="Lumi: a trader that works for you, inside your limits." width="100%">
</picture>

**An AI trading desk for Solana that can trade your tokens but can't take them.**

You say how you like to invest. Lumi turns that into a plan, and its agent trades it from a vault only you control.
The agent can swap inside the limits you set, and nothing else: it can't withdraw, raise its own limits or trade
while you've paused it. Those rules are enforced on chain by a program written in Lean 4, and proven in Lean.

This repo holds the vault, its proofs and the agent. The website is kept separately.

The vault program is on Solana mainnet ([details](docs/VAULT.md#on-mainnet)), and can still be updated until it's frozen. The agent
trades on devnet with test tokens for now. Nothing here has been audited.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/how-it-works-dark.svg">
  <img src="docs/img/how-it-works-light.svg" alt="You own the vault: you deposit, set the limits, pause and withdraw. Lumi's agent can only swap inside those limits. The vault sends one swap at a time through Jupiter and checks its balances before and after; the tokens come back, or the swap is undone." width="100%">
</picture>

1. **You open a vault.** You pick the tokens it may hold (up to 8), the most one buy can spend, the most a day's buys
   can spend, and the largest share of a position one sale can take.
2. **You hand trading to the agent** by naming its key in the vault. You can take that back at any time.
3. **The agent decides.** Every 15 seconds it reads live prices and chooses to buy, sell or wait. It records its
   trades, skips and failures, each with a reason.
4. **The vault checks.** It reads its balances before and after the swap, and rejects the whole transaction if a
   limit was broken.

| | Owner | Agent | Anyone else |
|---|:---:|:---:|:---:|
| Swap within the limits | | ✓ | |
| Withdraw, even while paused | ✓ | | |
| Pause and unpause | ✓ | | |
| Change limits, tokens or the agent | ✓ | | |

Each swap pays a 0.2% fee, fixed in the program.

## What is proven, and what isn't

There are two layers of proof. All of it rests on Lean's three standard axioms, with no `sorry`;
[`CheckAxioms.lean`](vault/scripts/CheckAxioms.lean) prints the axioms behind each theorem.

**About the program's own Lean code** ([`vault/Link/`](vault/Link)):

| Promise | Theorem |
|---|---|
| Only the owner can withdraw, pause or change the settings | `withdraw_owner_only`, `pause_owner_only`, `configure_owner_only` |
| A swap needs the vault's agent to sign, and the vault not to be paused | `swap_ok` |
| Every buy fits the per-trade and daily limits; every sale fits the share limit | `swap_ok` |
| Any swap the program accepts, the model accepts too, with the same amounts | `swap_buy_in_model`, `swap_sell_in_model` |

**About the model**, a short description of the vault's rules ([`vault/Lumi/`](vault/Lumi)):

| Promise | Theorem |
|---|---|
| The owner can always withdraw, paused or not | `owner_can_withdraw` |
| A day's buys never add up to more than the daily limit, whatever the order of trades | `day_total_le_daily` |
| A swap changes only the two tokens it trades | `swap_other_mints` |
| A swap never changes the owner, the agent, the limits or the pause | `swap_keeps_control` |
| The fee is never more than 1% | `buy_fee`, `sell_fee` |

**Not proven:**

- **That the compiled program matches its Lean source.** That relies on lean-svm's compiler, and is tested instead.
- **Good trades.** Limits cap how much the agent can trade, not how well. A bad or stolen agent key could still trade at
  poor prices inside your limits until you pause it.
- **Profit.** Markets fall, and so can your balance.

[`docs/VAULT.md`](docs/VAULT.md) has the full spec, every theorem and what the proofs take as given.

## How it's tested

- **Against the model:** 36 fixed cases, plus three random runs of thousands of steps. After every step the
  compiled program and the model must agree on success or failure, and on balances, fees and the day's count.
  The stand-in for Jupiter also misbehaves on purpose.
- **Against real Jupiter:** on local copies of mainnet, the mainnet build bought and sold all ten tokens through the agent's
  own trading code, and held its limits and its pause. A full rehearsal ([`rehearse.ts`](agent/scripts/rehearse.ts)) deploys it,
  opens vaults, lets the agent trade and takes everything back out.
- **On devnet:** 28 of 28 checks, from opening a vault to withdrawing while paused.

## How the agent decides

The trading decisions are plain rules you can read in [`strategy.ts`](agent/src/strategy.ts), not a language model: take a
first position, buy dips, take some profit. How far a price must move depends on the plan (steady, yield, swing or bold).

Before trading, it works out what the trade would cost: Lumi's fee, what the exchanges take, and how far the order would
push the price. If the move doesn't cover that, it waits. It also looks at whether buyers or sellers led the last hour, and
keeps orders small next to the pool ([`quant.ts`](shared/quant.ts)) and next to the vault: 5–10% of it at most.

A language model does two things: it writes up your plan from your answers, and explains trades in plain words. It
doesn't choose the trades, and the vault's limits hold whatever the agent does.

The strategy hasn't been backtested yet.

## Repo layout

| Folder | What's inside |
|---|---|
| [`vault/Program.lean`](vault/Program.lean) | the on-chain program: 13,224 bytes compiled, no heap |
| [`vault/Lumi/`](vault/Lumi) | the model and its proofs |
| [`vault/Link/`](vault/Link) | the proofs that tie the program to the model |
| [`vault/litesvm/`](vault/litesvm) | the tests that run the compiled program |
| [`agent/`](agent) | the trading agent: Node, TypeScript and Postgres |
| [`shared/`](shared) | code to talk to the vault and Jupiter, and the cost rules |
| [`docs/`](docs) | the details |

## Run it yourself

**The vault.** You need [Lean](https://lean-lang.org/install/) (through `elan`) and [Rust](https://rustup.rs) (through
`rustup`); both pick the right version on their own. This checks the proofs, builds the program and runs its tests:

```sh
vault/scripts/test.sh
```

**The agent.** You need Node 22 or newer and a devnet keypair with about 0.01 SOL for fees:

```sh
npm ci
AGENT_KEY_FILE=path/to/agent.json npm start -w @lumi/agent
```

It uses a built-in Postgres and the public devnet RPC unless told otherwise, and answers on
`http://localhost:8787/health`. Keep key files outside the repo.
[`docs/AGENT.md`](docs/AGENT.md) lists every setting and the API.

## Docs

- [`VAULT.md`](docs/VAULT.md): the vault's spec, promises, proofs and tests
- [`AGENT.md`](docs/AGENT.md): the agent, its API and settings
- [`DEVNET.md`](docs/DEVNET.md): devnet addresses, builds and checks
- [`DAY0.md`](docs/DAY0.md): the first test that a Lean vault can trade through Jupiter

Built with [lean-svm](https://github.com/aeyakovenko/lean-svm) and
[lean-solana-kit](https://github.com/MidTermDev/lean-solana-kit).
