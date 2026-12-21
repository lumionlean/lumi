import Link.Swap
import Lumi.Model

/-!
# The program's swap is a step of the model

Take any model vault that agrees with what the on-chain vault held: its limits, its day and its count. A swap
the program accepted is then a swap the model accepts, with the same amounts, and the model's new count and
day are what the program wrote. So the model's theorems (`Lumi/Proofs.lean`: the per-trade cap, the daily
cap, the sell share, paused means no trades) hold of the program's swaps.

Two of the model's checks the program leaves to others, as hypotheses here: the token program refuses to move
more than an account holds (the model's `insufficientFunds`), and the vault's balance before the trade is the
one the program read.
-/

namespace Link
open LeanSVM Kit Program

theorem spentOn_toNat (day spent today : UInt64) :
    (Program.spentOn day spent today).toNat = if today.toNat = day.toNat then spent.toNat else 0 := by
  unfold Program.spentOn
  by_cases h : day = today
  · simp [h]
  · have : ¬ today.toNat = day.toNat := fun e => h (UInt64.toNat_inj.mp e).symm
    simp [h, this]

theorem today_toNat (now : UInt64) : (now / SECONDS_PER_DAY).toNat = now.toNat / Lumi.secondsPerDay := by
  rw [UInt64.toNat_div]; rfl

/-- The model vault `v` agrees with the on-chain vault `st` in state `s`. -/
structure Agrees (v : Lumi.Vault) (s : SvmState) (st : AccountView) : Prop where
  maxBuy : v.limits.maxBuy = (wordAt s st sMaxBuy).toNat
  dailyBuy : v.limits.dailyBuy = (wordAt s st sDailyBuy).toNat
  maxSellBps : v.limits.maxSellBps = (wordAt s st sMaxSell).toNat
  day : v.day = (wordAt s st sDay).toNat
  spent : v.spent = (wordAt s st sSpent).toNat

/-- **A buy the program accepted is a buy the model accepts**, for the same amounts, and leaves the same count
and day. -/
theorem swap_buy_in_model {a0 : AccountView} {n : UInt64} {progId ix : Ptr} {ixLen : UInt64}
    {s s' : SvmState} {u : Unit} (h : Program.swap a0 n progId ix ixLen s = .ok u s') :
    ∃ st auth inTok : AccountView,
      AccountView.nextCursor a0 s = .ok st s ∧ AccountView.nextCursor st s = .ok auth s ∧
      AccountView.nextCursor auth s = .ok inTok s ∧
      (key s (AccountView.dataPtr inTok) = stored s st sBase →
      ∃ in1 now : UInt64, ∀ (cfg : Lumi.Config) (v : Lumi.Vault) (outMint received : Nat),
        Agrees v s st →
        (wordAt s inTok 64 - in1).toNat + Lumi.fee cfg (wordAt s inTok 64 - in1).toNat ≤ v.bal v.base →
        ∃ v', Lumi.buy cfg v now.toNat outMint (wordAt s inTok 64 - in1).toNat received = .ok v' ∧
          v'.spent = (wordAt s' st sSpent).toNat ∧ v'.day = (wordAt s' st sDay).toNat) := by
  obtain ⟨st, auth, inTok, h1, h2, h3, -, -, -, -, -, in1, now, -, hday, hbuy, -⟩ := swap_ok h
  refine ⟨st, auth, inTok, h1, h2, h3, fun hb => ⟨in1, now, fun cfg v outMint received hv hf => ?_⟩⟩
  obtain ⟨hx, hd, hsp⟩ := hbuy hb
  have hon : Lumi.spentOn v now.toNat = (Program.spentOn (wordAt s st sDay) (wordAt s st sSpent)
      (now / SECONDS_PER_DAY)).toNat := by
    rw [spentOn_toNat, today_toNat]; unfold Lumi.spentOn; rw [hv.day, hv.spent]
  let x := (wordAt s inTok 64 - in1).toNat
  let f := Lumi.fee cfg x
  let bal1 := Lumi.upd v.bal v.base (v.bal v.base - x - f)
  let v' : Lumi.Vault := { v with
    bal := Lumi.upd bal1 outMint (bal1 outMint + received)
    fees := v.fees + f
    day := now.toNat / Lumi.secondsPerDay
    spent := Lumi.spentOn v now.toNat + x }
  refine ⟨v', ?_, ?_, ?_⟩
  · unfold Lumi.buy
    have c1 : x ≤ v.limits.maxBuy := by rw [hv.maxBuy]; exact hx
    have c2 : Lumi.spentOn v now.toNat + x ≤ v.limits.dailyBuy := by rw [hv.dailyBuy, hon]; exact hd
    simp [Lumi.check, c1, c2, hf, x, f, bal1, v'] <;> rfl
  · show Lumi.spentOn v now.toNat + x = _
    rw [hon, hsp]
  · show now.toNat / Lumi.secondsPerDay = _
    rw [hday, today_toNat]

/-- **A sell the program accepted is a sell the model accepts**, for the same amounts, and leaves the same
count and day. The position is what the input account held before the trade. -/
theorem swap_sell_in_model {a0 : AccountView} {n : UInt64} {progId ix : Ptr} {ixLen : UInt64}
    {s s' : SvmState} {u : Unit} (h : Program.swap a0 n progId ix ixLen s = .ok u s') :
    ∃ st auth inTok : AccountView,
      AccountView.nextCursor a0 s = .ok st s ∧ AccountView.nextCursor st s = .ok auth s ∧
      AccountView.nextCursor auth s = .ok inTok s ∧
      (key s (AccountView.dataPtr inTok) ≠ stored s st sBase →
      ∃ in1 now : UInt64, ∀ (cfg : Lumi.Config) (v : Lumi.Vault) (inMint received : Nat),
        Agrees v s st → v.bal inMint = (wordAt s inTok 64).toNat →
        ∃ v', Lumi.sell cfg v now.toNat inMint (wordAt s inTok 64 - in1).toNat received = .ok v' ∧
          v'.spent = (wordAt s' st sSpent).toNat ∧ v'.day = (wordAt s' st sDay).toNat) := by
  obtain ⟨st, auth, inTok, h1, h2, h3, -, -, -, -, -, in1, now, hin1, hday, -, hsell⟩ := swap_ok h
  refine ⟨st, auth, inTok, h1, h2, h3, fun hb => ⟨in1, now, fun cfg v inMint received hv hpos => ?_⟩⟩
  obtain ⟨hx, hsp⟩ := hsell hb
  have hon : Lumi.spentOn v now.toNat = (Program.spentOn (wordAt s st sDay) (wordAt s st sSpent)
      (now / SECONDS_PER_DAY)).toNat := by
    rw [spentOn_toNat, today_toNat]; unfold Lumi.spentOn; rw [hv.day, hv.spent]
  have hle : (wordAt s inTok 64 - in1).toNat ≤ v.bal inMint := by
    rw [hpos, UInt64.toNat_sub_of_le _ _ hin1]; omega
  let x := (wordAt s inTok 64 - in1).toNat
  let f := Lumi.fee cfg received
  let bal1 := Lumi.upd v.bal inMint (v.bal inMint - x)
  let v' : Lumi.Vault := { v with
    bal := Lumi.upd bal1 v.base (bal1 v.base + (received - f))
    fees := v.fees + f
    day := now.toNat / Lumi.secondsPerDay
    spent := Lumi.spentOn v now.toNat }
  refine ⟨v', ?_, ?_, ?_⟩
  · unfold Lumi.sell
    have c2 : x * Lumi.bpsDenom ≤ v.limits.maxSellBps * v.bal inMint := by
      rw [hv.maxSellBps, hpos]; exact hx
    simp [Lumi.check, hle, c2, x, f, bal1, v'] <;> rfl
  · show Lumi.spentOn v now.toNat = _
    rw [hon, hsp]
  · show now.toNat / Lumi.secondsPerDay = _
    rw [hday, today_toNat]

end Link
