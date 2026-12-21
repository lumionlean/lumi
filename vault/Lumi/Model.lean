/-!
# A model of the Lumi vault

One vault holds one user's tokens. The **owner** (the user) can always take them out, change the limits, swap the
agent or pause it. The **agent** (Lumi's AI) can only swap, and only inside the owner's limits.

Every swap trades against the vault's **base** token (SOL or USDC):

* a **buy** spends base for another allowed token. Each buy is capped (`maxBuy`), and so is the base spent on
  buys in one UTC day (`dailyBuy`);
* a **sell** turns an allowed token back into base. One sell may take at most `maxSellBps` of the position.

Token for token swaps, with neither side the base, are refused: the caps are counted in base, so every trade has
to touch it.

The swap itself happens in Jupiter, which the program doesn't control. So the model takes what Jupiter did as
input: `spentIn`, what left the input account, and `received`, what arrived in the output account. The program
measures both from the balances before and after the call, and refuses the whole transaction if a check fails,
so a failed check means nothing moved.

This file is the model the proofs in `Lumi/Proofs.lean` are about. The program (`Program.lean`, in lean-svm) is
tied to it by the proofs in `Link/`.
-/

namespace Lumi

abbrev Addr := Nat
abbrev Mint := Nat

/-- Shares are in basis points: `10000` is 100%. -/
def bpsDenom : Nat := 10000

/-- The highest fee the program may ever charge: 1% of the base side of a trade. -/
def capBps : Nat := 100

def secondsPerDay : Nat := 86400

/-- Fixed in the program at build time. -/
structure Config where
  /-- The fee on each swap, in basis points of its base side. -/
  feeBps : Nat
  feeBps_le_cap : feeBps ≤ capBps

/-- What the owner sets. -/
structure Limits where
  /-- The most base one buy may spend. -/
  maxBuy : Nat
  /-- The most base buys may spend in one UTC day. -/
  dailyBuy : Nat
  /-- The largest share of a position one sell may take, in basis points. -/
  maxSellBps : Nat
  /-- The tokens the agent may trade. The base is always one of them. -/
  allowed : List Mint
  deriving Repr

structure Vault where
  owner : Addr
  agent : Addr
  base : Mint
  limits : Limits
  paused : Bool
  /-- The UTC day (unix time / 86400) the `spent` counter is for. -/
  day : Nat
  /-- Base spent on buys during `day`. -/
  spent : Nat
  /-- The vault's balance of each token. -/
  bal : Mint → Nat
  /-- Base paid in fees so far (the fee account). -/
  fees : Nat

inductive Failure
  | notOwner
  | notAgent
  | paused
  | sameMint
  | notAllowed
  | noBase
  | insufficientFunds
  | overBuyCap
  | overDailyCap
  | overSellCap
  | belowMinOut
  | badLimits
  deriving DecidableEq, Repr

inductive Action
  /-- Anyone may send tokens to the vault. -/
  | deposit (mint : Mint) (amount : Nat)
  /-- The owner takes `amount` of `mint` out. -/
  | withdraw (caller : Addr) (mint : Mint) (amount : Nat)
  /-- The owner sets the agent and the limits. -/
  | configure (caller : Addr) (agent : Addr) (limits : Limits)
  /-- The owner pauses or unpauses the agent. -/
  | setPaused (caller : Addr) (paused : Bool)
  /-- The agent swaps through Jupiter. `spentIn` and `received` are what Jupiter did; `minOut` is what the
  agent asked for at least. -/
  | swap (caller : Addr) (now : Nat) (inMint outMint : Mint) (spentIn received minOut : Nat)

/-- `f` with the value at `m` replaced by `v`. -/
def upd (f : Mint → Nat) (m : Mint) (v : Nat) : Mint → Nat :=
  fun k => if k = m then v else f k

/-- The fee on a trade whose base side is `amount`: rounded down, so never more than `feeBps`. -/
def fee (cfg : Config) (amount : Nat) : Nat := amount * cfg.feeBps / bpsDenom

/-- Limits the owner may set: a sell share of at most 100%, and the base among the allowed tokens. -/
def Limits.valid (l : Limits) (base : Mint) : Bool :=
  l.maxSellBps ≤ bpsDenom && l.allowed.contains base

/-- The `spent` counter for the day of `now`: today's count, or 0 on a new day. -/
def spentOn (v : Vault) (now : Nat) : Nat :=
  if now / secondsPerDay = v.day then v.spent else 0

def check (b : Bool) (e : Failure) : Except Failure Unit :=
  if b then .ok () else .error e

/-- A buy: `spentIn` base out, `received` of `outMint` in, plus the fee in base. -/
def buy (cfg : Config) (v : Vault) (now : Nat) (outMint : Mint) (spentIn received : Nat) :
    Except Failure Vault := do
  let today := spentOn v now
  check (spentIn ≤ v.limits.maxBuy) .overBuyCap
  check (today + spentIn ≤ v.limits.dailyBuy) .overDailyCap
  let f := fee cfg spentIn
  check (spentIn + f ≤ v.bal v.base) .insufficientFunds
  let bal1 := upd v.bal v.base (v.bal v.base - spentIn - f)
  pure { v with
    bal := upd bal1 outMint (bal1 outMint + received)
    fees := v.fees + f
    day := now / secondsPerDay
    spent := today + spentIn }

/-- A sell: `spentIn` of `inMint` out, `received` base in, less the fee. -/
def sell (cfg : Config) (v : Vault) (now : Nat) (inMint : Mint) (spentIn received : Nat) :
    Except Failure Vault := do
  check (spentIn ≤ v.bal inMint) .insufficientFunds
  check (spentIn * bpsDenom ≤ v.limits.maxSellBps * v.bal inMint) .overSellCap
  let f := fee cfg received
  let bal1 := upd v.bal inMint (v.bal inMint - spentIn)
  pure { v with
    bal := upd bal1 v.base (bal1 v.base + (received - f))
    fees := v.fees + f
    day := now / secondsPerDay
    spent := spentOn v now }

def swap (cfg : Config) (v : Vault) (caller : Addr) (now : Nat) (inMint outMint : Mint)
    (spentIn received minOut : Nat) : Except Failure Vault := do
  check (caller = v.agent) .notAgent
  check (!v.paused) .paused
  check (inMint ≠ outMint) .sameMint
  check (v.limits.allowed.contains inMint && v.limits.allowed.contains outMint) .notAllowed
  check (minOut ≤ received) .belowMinOut
  if inMint = v.base then
    buy cfg v now outMint spentIn received
  else if outMint = v.base then
    sell cfg v now inMint spentIn received
  else
    .error .noBase

def step (cfg : Config) (v : Vault) : Action → Except Failure Vault
  | .deposit m a => .ok { v with bal := upd v.bal m (v.bal m + a) }
  | .withdraw c m a => do
      check (c = v.owner) .notOwner
      check (a ≤ v.bal m) .insufficientFunds
      pure { v with bal := upd v.bal m (v.bal m - a) }
  | .configure c agent l => do
      check (c = v.owner) .notOwner
      check (l.valid v.base) .badLimits
      pure { v with agent := agent, limits := l }
  | .setPaused c p => do
      check (c = v.owner) .notOwner
      pure { v with paused := p }
  | .swap c now i o s r m => swap cfg v c now i o s r m

/-- Run actions in order; stop at the first failure. -/
def run (cfg : Config) (v : Vault) : List Action → Except Failure Vault
  | [] => .ok v
  | a :: as => do
      let v' ← step cfg v a
      run cfg v' as

end Lumi
