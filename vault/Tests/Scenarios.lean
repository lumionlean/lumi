import Lumi.Model

/-!
# Scenarios on the model

Each `#guard` runs the model and fails the build if the result is wrong. Mints: 0 is the base (USDC, 6
decimals), 1 is BONK, 2 is WIF, 3 is a token the owner didn't allow. Wallets: 10 is the owner, 20 the agent,
30 someone else. The fee is 0.2% (20 bps).
-/

namespace Lumi.Tests

def cfg : Config := { feeBps := 20, feeBps_le_cap := by decide }

def limits : Limits := { maxBuy := 100_000000, dailyBuy := 250_000000, maxSellBps := 5000, allowed := [0, 1, 2] }

/-- 1,000 USDC in, nothing else. Day 20,000 (unix time 1,728,000,000). -/
def v0 : Vault :=
  { owner := 10, agent := 20, base := 0, limits, paused := false, day := 20000, spent := 0,
    bal := fun m => if m = 0 then 1000_000000 else 0, fees := 0 }

def t0 : Nat := 20000 * 86400 + 3600

def runR (acts : List Action) : Except Failure Vault := run cfg v0 acts
def failsWith (acts : List Action) (e : Failure) : Bool :=
  match runR acts with | .error e' => e' == e | .ok _ => false
def balAfter (acts : List Action) (m : Mint) : Option Nat :=
  match runR acts with | .ok v => some (v.bal m) | .error _ => none

-- A buy: 100 USDC for 5,000,000 BONK. Fee 0.2% of 100 = 0.2 USDC.
#guard balAfter [.swap 20 t0 0 1 100_000000 5_000_000 4_900_000] 0 == some (1000_000000 - 100_000000 - 200000)
#guard balAfter [.swap 20 t0 0 1 100_000000 5_000_000 4_900_000] 1 == some 5_000_000
-- Over the per-buy cap.
#guard failsWith [.swap 20 t0 0 1 100_000001 5_000_000 0] .overBuyCap
-- Three buys of 100 the same day: the third passes the daily cap of 250.
#guard failsWith [.swap 20 t0 0 1 100_000000 1 0, .swap 20 (t0+1) 0 1 100_000000 1 0,
                  .swap 20 (t0+2) 0 1 100_000000 1 0] .overDailyCap
-- The next day the counter starts again.
#guard (balAfter [.swap 20 t0 0 1 100_000000 1 0, .swap 20 (t0+1) 0 1 100_000000 1 0,
                  .swap 20 (t0+86400) 0 1 100_000000 1 0] 1) == some 3
-- Not the agent.
#guard failsWith [.swap 30 t0 0 1 1 1 0] .notAgent
#guard failsWith [.swap 10 t0 0 1 1 1 0] .notAgent
-- A token the owner didn't allow.
#guard failsWith [.swap 20 t0 0 3 1 1 0] .notAllowed
-- Less than the agent's own minimum.
#guard failsWith [.swap 20 t0 0 1 1 99 100] .belowMinOut
-- Token for token, neither the base.
#guard failsWith [.deposit 1 1000, .swap 20 t0 1 2 10 10 0] .noBase
-- A sell may take at most half of the position: 500 of 1,000 BONK passes, 501 doesn't.
#guard failsWith [.deposit 1 1000, .swap 20 t0 1 0 501 1_000000 0] .overSellCap
#guard balAfter [.deposit 1 1000, .swap 20 t0 1 0 500 1_000000 0] 0 == some (1000_000000 + 1_000000 - 2000)
-- Paused: the agent can't swap; the owner can still withdraw everything.
#guard failsWith [.setPaused 10 true, .swap 20 t0 0 1 1 1 0] .paused
#guard balAfter [.setPaused 10 true, .withdraw 10 0 1000_000000] 0 == some 0
-- Only the owner withdraws, pauses or reconfigures.
#guard failsWith [.withdraw 20 0 1] .notOwner
#guard failsWith [.setPaused 20 false] .notOwner
#guard failsWith [.configure 20 20 { limits with maxBuy := 10 ^ 12 }] .notOwner
-- The owner can swap the agent out: the old agent is refused at once.
#guard failsWith [.configure 10 21 limits, .swap 20 t0 0 1 1 1 0] .notAgent
-- Limits must keep the base allowed and a sell share of at most 100%.
#guard failsWith [.configure 10 20 { limits with allowed := [1, 2] }] .badLimits
#guard failsWith [.configure 10 20 { limits with maxSellBps := 10001 }] .badLimits

end Lumi.Tests
