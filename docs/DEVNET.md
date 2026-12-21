# Lumi on devnet

The vault runs on Solana devnet with test tokens. Jupiter doesn't run on devnet, so the vault is built to
trade through a test exchange instead (`vault/Mock.lean`): it pays the price it's told, which the site takes
from live mainnet prices, and it doubles as a faucet. Never use it with real tokens.

| | Address |
|---|---|
| Vault program | `9WPAttXCnGvuUauppFnfjA9Fwx3UXkAXkmq9Qqa1KYjm` (upgradeable) |
| Test exchange | `CQ3wRckUsgi38KnRVq2EfFHzrEz8hZb2MkvGtGxpXQk2` (upgradeable) |
| Fee owner | `94UX9jD9agUcXvJCQAKfxbRhED1Bj5nNPiwqJt46KEvW` (devnet only) |

The test mints, pools and fee account are in `shared/devnet.json`. Each test mint's only minter is the
test exchange's pool address `["pool", mint]`, so anyone can get test tokens and nobody else can mint them.

To add test tokens: `cd agent && npx tsx scripts/devnet-tokens.ts <payer> <key dir> SYM:decimals ...` makes the mint, its
pool and fills it, and writes them into `shared/devnet.json` (mint keys go to the key dir, outside the repo).

## Building and deploying

The devnet build is `Program.lean` with two addresses swapped: the exchange the vault may call, and the fee
owner. Same code, same 13,224 bytes.

    vault/scripts/build-net.sh devnet <test exchange> <fee owner>     # writes build/lumi-devnet.so
    solana program deploy -u devnet --program-id <key> build/lumi-devnet.so   # Solana CLI 4.1.2+ (sBPF v3)

The on-chain code matches the build byte for byte (checked with `solana program dump`).

## Checks

- LiteSVM: `LUMI_EXCHANGE=<test exchange> LUMI_FEE_OWNER=<fee owner> cargo run --release --bin vault --
  ../build/lumi-devnet.so ../build/mock.so`: the same 39 cases and random runs as the mainnet build, all pass.
- On devnet itself, with a script kept with the website (not in this repo). A fresh owner, agent and stranger go
  through faucet, open, deposit, buys and a sale at live prices, every cap, pause, withdraw while paused:
  28 of 28 pass.
- In the browser: the site's Test vault tab (desk → Test vault) did faucet, open, deposit, a buy, a refused
  over-cap buy and pause through a wallet. On the dev server, `?testwallet` adds a test wallet for browsers
  without one; it isn't in production builds.

## Using it

Any Wallet Standard wallet (Phantom, Solflare, Backpack). The wallet only signs; the site sends to devnet
itself, so the wallet's own network setting doesn't matter. The wallet needs about 0.02 devnet SOL for fees
(faucet.solana.com). Until Lumi's agent runs, the vault's agent is the owner's own wallet, so you can try trades
by hand.
