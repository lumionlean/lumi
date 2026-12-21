# Lumi's agent

A small Node service (`agent/`) that trades the vaults handed to it. It never holds anyone's money: it holds
one key, the vault's *agent* key, which can only swap inside the limits written into each vault. Withdrawing,
pausing and changing limits stay with the owner.

## How it works

Every 15 seconds:

1. Read live mainnet prices (Jupiter) and keep a short history.
2. Find every vault on chain whose agent is this key. An owner hands trading over by setting it, in one
   transaction from the site, and takes it back the same way.
3. For each vault that isn't paused, decide: buy, sell or wait, and why (`src/strategy.ts`).
4. Size the trade under the vault's caps and send it. The vault checks the caps again on chain.
5. Store the trade, or the skip, or the failure, with its reason. The site shows them under "Lumi is trading".

The decision is plain rules for now, per plan: a first position, buy dips, take some profit. An AI model
replaces it later by implementing `Decider` in `strategy.ts`: same input, same output, same limits.

The plan (steady, yield, swing, bold) comes from the owner: the site asks their wallet to sign a short text
note (no fee), and the agent stores it only if the signature is the vault owner's.

## API

| | |
|---|---|
| `GET /health` | `{ ok: true }` |
| `GET /agent` | the agent's address, network and program |
| `GET /vaults/<vault>/events` | the vault's plan and its last 100 events |
| `POST /plans` | `{ message, signature }`, signed by the vault's owner |
| `GET /desk` | `{ ai }`: whether the interview's AI writer is on |
| `POST /desk` | `{ answers, note, start }` from the site only; returns the plan's name, words, tokens, tools and `care` (0.5–1, only tightens limits). Rate-limited. |
| `POST /explain` | a paper trade's facts, from the site only; returns `{ note }`, a plain-words line by the AI. Rate-limited (60 an hour per address, 3000 a day). Vault trades get theirs automatically, in the event's `note`. |
| `GET /pro`, `GET /pro/<wallet>` | the Pro price (`usd`, `was`, `days`), whether checkout is open, and for a wallet `{ pro, until }`. |
| `POST /pro/quote` | `{ wallet, currency: USDC or SOL }`, from the site only: the exact amount, the receiver and a fresh `reference` address. Good for 20 minutes; at most 30 an hour per wallet. |
| `POST /pro/confirm` | `{ reference, sig? }`: reads the payment from chain (the given signature, or any transaction that carries the reference). It must succeed, be signed by the quoted wallet, carry the reference and raise the receiver's balance by the full amount; each transaction pays once. Then Pro gets 30 more days. Test: `npx tsx scripts/pro-e2e.ts <funder.json> <agent url>` (`SKIP_SOL=1` without ~1 devnet SOL to spare). |

## Running it

    npm install                                   # at the repo root (npm workspaces)
    AGENT_KEY_FILE=<agent keypair> npm start -w @lumi/agent
    npm run e2e -w @lumi/agent -- <payer keypair> # fresh vault → hand over → first trade → pause → take back

| Variable | |
|---|---|
| `AGENT_KEY` or `AGENT_KEY_FILE` | the agent's key (JSON byte array or base58). Needs ~0.01 SOL for fees. |
| `DATABASE_URL` | Postgres. Unset: an embedded Postgres in `agent/.data/`. |
| `SOLANA_RPC` | default: public devnet, which rate-limits; use a Helius URL. |
| `ALLOW_ORIGIN` | the site's origin(s), comma separated. |
| `PORT`, `TICK_MS`, `DRY_RUN=1` | |

The site finds the agent at `VITE_AGENT_URL` (default `http://localhost:8787`).

## Railway

Railway no longer reads `railway.json` (Config as Code ended on 2026-12-01), so the service is set up with
variables. Upload from the repo root (the agent needs the `shared` workspace); `.railwayignore` keeps the
Lean build and brand files out. Add a Postgres database and an empty service, then set on the service:

| Variable | Value |
|---|---|
| `AGENT_KEY` | the agent's key, as a JSON byte array |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `SOLANA_RPC` | a devnet RPC (a Helius devnet URL) |
| `AI_KEY` | key for the interview's AI writer; without it the site uses its own rules |
| `AI_BASE_URL` | an Anthropic-compatible API (default `https://api.anthropic.com`) |
| `AI_MODEL` | default `claude-sonnet-5` |
| `AI_DAY_CAP`, `AI_HOUR_CAP` | optional: plans a day in all (500) and an hour per address (12) |
| `AI_EXPLAIN_DAY_CAP`, `AI_EXPLAIN_HOUR_CAP` | optional: trade notes a day in all (3000) and an hour per address (60) |
| `PRO_RECEIVER` | the wallet devnet Pro payments go to. |
| `PRO_NETWORK` | `mainnet` for real payments; the agent keeps trading on its own network. Devnet when unset. |
| `PRO_MAINNET_RECEIVER`, `PRO_RPC` | both needed with `PRO_NETWORK=mainnet`: where real payments go, and a mainnet RPC. Checkout stays closed if either is missing or the RPC isn't mainnet. The site also needs `VITE_MAINNET_RPC`. |
| `PRO_USD` | optional, for testing only: the price in dollars (default 49). |
| `ALLOW_ORIGIN` | the site's origin(s), comma separated |
| `RAILPACK_START_CMD` | `npm run start --workspace @lumi/agent` |
| `RAILPACK_NODE_VERSION` | `22` |

Railpack runs `npm ci` itself; don't add a build command (a second `npm ci` fails on its cache). Then
`railway up --service agent` and `railway domain --service agent`. Keep one replica: the agent also takes a
Postgres advisory lock at start, so a second copy waits instead of trading the same signal twice.

## Vercel

The website is kept outside this repo and deployed on its own.
Set `VITE_AGENT_URL` to the agent's Railway address and `VITE_DEVNET_RPC` to a devnet RPC (as `--type config`: `VITE_` values ship to the browser), then `vercel deploy --prod`.
