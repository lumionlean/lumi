# Lumi

An AI trading desk for Solana. Lumi interviews you, picks the tools that fit (staking, slow growth, arbitrage,
fast and risky) and builds your dashboard. Your tokens sit in a vault written in Lean: the agent can trade
through Jupiter inside the limits you set. The rules are proven in Lean on a model of the vault, and the
program's own Lean code is proven to keep them (`vault/Link/`). The compiled program is tested against the model.

- `vault/`: the on-chain vault, in Lean 4 with lean-svm: model and proofs (`Lumi/`), program (`Program.lean`),
  tests (`Tests/`, `litesvm/`). Run everything with `vault/scripts/test.sh`.
- `agent/`: Lumi's agent, a Node service that trades the vaults handed to it (devnet for now).
- `shared/`: vault code used by the agent and the website.
- `docs/AGENT.md`: the agent service: how it decides, its API, running it, Railway.
- `docs/DEVNET.md`: the vault on devnet: addresses, builds, checks.
- `docs/DAY0.md`: the test that a Lean vault can trade through Jupiter.
- `docs/VAULT.md`: the vault's spec, its proved promises, and its tests.

The website isn't in this repo.
