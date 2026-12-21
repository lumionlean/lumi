import Link.Caps

/-!
# What a successful swap did

Followed from the first byte of the instruction to the last write: if `swap` succeeds, the agent stored in the
vault signed it, the vault was open and not paused, and the trade stayed inside the limits the vault held
when the transaction reached the program. The day's counter it leaves behind is the model's.
-/

namespace Link
open LeanSVM Kit Program

/-- The byte, and the 64-bit word, at `off` in an account's data. -/
abbrev byteAt (s : SvmState) (acc : AccountView) (off : UInt64) : UInt8 := s.readU8 (acc + (ABI.accDataOffset + off))
abbrev wordAt (s : SvmState) (acc : AccountView) (off : UInt64) : UInt64 := s.readU64 (acc + (ABI.accDataOffset + off))

theorem reads_loadU8 (p o : UInt64) : Reads (loadU8 p o) := Reads.load8 _
theorem reads_loadU64 (p o : UInt64) : Reads (loadU64 p o) := Reads.load64 _
theorem reads_readDataU8 (a : AccountView) (o : UInt64) : Reads (AccountView.readDataU8 a o) := Reads.load8 _
theorem reads_readDataU64 (a : AccountView) (o : UInt64) : Reads (AccountView.readDataU64 a o) := Reads.load64 _
theorem reads_dataLen (a : AccountView) : Reads (AccountView.dataLen a) := Reads.load64 _
theorem reads_isWritable (a : AccountView) : Reads (AccountView.isWritable a) := by
  unfold AccountView.isWritable; exact Reads.bind (Reads.load8 _) fun _ => Reads.pure _

macro "read_all" : tactic => `(tactic| repeat (first
  | with_reducible exact reads_loadU8 _ _ | with_reducible exact reads_loadU64 _ _
  | with_reducible exact reads_readDataU8 _ _ | with_reducible exact reads_readDataU64 _ _
  | with_reducible exact reads_dataLen _ | with_reducible exact reads_isWritable _
  | with_reducible exact reads_checkVaultToken _ _ | with_reducible exact reads_inList _ _ _ _
  | with_reducible exact reads_scanRoute _ _ _ _ _ _ | with_reducible exact reads_checkState _ _
  | with_reducible exact reads_checkSigner _ _ _ _ | with_reducible exact reads_next _ | read_step))

/-- Peel one reading step off the front of `h`, naming its value and what it returned. -/
syntax "peel" (ppSpace colGt rcasesPat)? (ppSpace colGt rcasesPat)? : tactic
set_option hygiene false in
macro_rules
  | `(tactic| peel $x $e) => `(tactic| (obtain ⟨$x, $e, h⟩ := Reads.bind_ok (by read_all) h; try dsimp only at h))
  | `(tactic| peel) => `(tactic| (obtain ⟨_, -, h⟩ := Reads.bind_ok (by read_all) h; try dsimp only at h))

set_option hygiene false in
/-- Any step, reading or not. -/
macro "step" : tactic => `(tactic| (obtain ⟨_, _, -, h⟩ := Kit.bind_ok h; try dsimp only at h))

theorem checkVaultToken_val {tok auth : AccountView} {s s' : SvmState} {p : Ptr}
    (h : checkVaultToken tok auth s = .ok p s') : p = AccountView.dataPtr tok := by
  unfold checkVaultToken at h
  rcases reads_isTokenProgram (AccountView.ownerPtr tok) s with ⟨b, hb⟩ | ⟨c, hc⟩
  · simp only [bind_apply, hb] at h
    revert h
    generalize (AccountView.dataLen tok) = dl
    intro h
    -- every remaining step returns the state unchanged or fails; the value is the final `return`
    simp only [require_apply, pubkeyEq_eq, AccountView.readDataU32, rawLoadU64_apply, pure_apply] at h
    repeat (split at h <;> try simp_all)
  · simp [bind_apply, hc] at h

/-- A word written just before another leaves the other as it was, wherever in memory they are. -/
theorem readU64_write_prev (s : SvmState) (a v : UInt64) :
    (s.writeU64 a v).readU64 (a + 8) = s.readU64 (a + 8) := by
  apply readU64_congr
  intro j hj
  apply mem_writeU64_outside'
  intro k hk e
  have := congrArg UInt64.toNat e
  simp only [UInt64.toNat_add, UInt64.reduceToNat] at this
  have hj' := UInt64.lt_iff_toNat_lt.mp hj
  simp at hj'
  have := a.toNat_lt
  omega

/-- The two writes that end a swap: what they leave in memory. -/
theorem writes_ok {st : AccountView} {a b : UInt64} {t s' : SvmState} {u : Unit}
    (h : (AccountView.writeDataU64 st sSpent a >>= fun _ => AccountView.writeDataU64 st sDay b) t = .ok u s') :
    ∃ t : SvmState, s' = (t.writeU64 (st + (ABI.accDataOffset + sSpent)) a).writeU64 (st + (ABI.accDataOffset + sDay)) b := by
  simp only [AccountView.writeDataU64, rawStoreU64, bind_apply, SvmStep.ok.injEq] at h
  exact ⟨t, h.2.symm⟩

/-- If `swap` succeeds: the vault was an open one of this program, its stored agent signed, it wasn't paused,
and the trade kept to the limits it held when the transaction reached the program. `in1` is the input
account's balance after Jupiter's call, so `in0 - in1` is what left the vault; `now` is the clock's time.
A buy (the input is the base) is within `maxBuy` and, with what was bought earlier that day, within
`dailyBuy`; a sell takes at most `maxSellBps` of the position. The counter left behind is the model's. -/
theorem swap_ok {a0 : AccountView} {n : UInt64} {progId ix : Ptr} {ixLen : UInt64} {s s' : SvmState} {u : Unit}
    (h : Program.swap a0 n progId ix ixLen s = .ok u s') :
    ∃ st auth inTok : AccountView,
      AccountView.nextCursor a0 s = .ok st s ∧ AccountView.nextCursor st s = .ok auth s ∧
      AccountView.nextCursor auth s = .ok inTok s ∧
      key s (AccountView.ownerPtr st) = key s progId ∧ s.readU8 (AccountView.dataPtr st) = 1 ∧
      s.readU8 (a0 + ABI.accIsSignerOffset) ≠ 0 ∧ stored s st sAgent = key s (AccountView.keyPtr a0) ∧
      byteAt s st sPaused = 0 ∧
      ∃ in1 now : UInt64, in1 ≤ wordAt s inTok 64 ∧
        let spentIn := (wordAt s inTok 64 - in1).toNat
        let today := now / SECONDS_PER_DAY
        let spent := spentOn (wordAt s st sDay) (wordAt s st sSpent) today
        wordAt s' st sDay = today ∧
        (key s (AccountView.dataPtr inTok) = stored s st sBase →
          spentIn ≤ (wordAt s st sMaxBuy).toNat ∧ spent.toNat + spentIn ≤ (wordAt s st sDailyBuy).toNat ∧
          (wordAt s' st sSpent).toNat = spent.toNat + spentIn) ∧
        (key s (AccountView.dataPtr inTok) ≠ stored s st sBase →
          spentIn * 10000 ≤ (wordAt s st sMaxSell).toNat * (wordAt s inTok 64).toNat ∧
          wordAt s' st sSpent = spent) := by
  unfold Program.swap at h
  peel; peel; peel; peel; peel
  obtain ⟨st, hst, h⟩ := next_ok h; try dsimp only at h
  obtain ⟨auth, hauth, h⟩ := next_ok h; try dsimp only at h
  obtain ⟨inTok, hin, h⟩ := next_ok h; try dsimp only at h
  peel; peel; peel; peel; peel
  obtain ⟨ho, hopen, h⟩ := checkState_ok h
  obtain ⟨hsig, hag, h⟩ := checkSigner_ok h
  peel; peel
  peel p hp; peel _ hpz
  peel; peel; peel; peel
  peel inMint hinMint
  peel; peel; peel; peel; peel; peel; peel
  peel isBuy hbuy
  peel; peel; peel; peel; peel; peel; peel; peel; peel; peel; peel; peel; peel; peel
  peel
  peel in0 hin0; peel
  peel maxBuy hmb; peel daily hdl; peel maxSell hms; peel day0 hd0; peel spent0 hs0
  peel; peel
  -- Jupiter's call and what follows change memory: from here on, values are only what they were read as
  step; step; step
  obtain ⟨in1, s4, -, h⟩ := Kit.bind_ok h; try dsimp only at h
  step
  obtain ⟨_, s5, hr, h⟩ := Kit.bind_ok h; try dsimp only at h
  step
  obtain ⟨now, s6, -, h⟩ := Kit.bind_ok h; try dsimp only at h
  have v8 : ∀ {p : Ptr} {x : UInt8} {t : SvmState}, rawLoadU8 p s = .ok x t → x = s.readU8 p := by
    intro p x t e; cases e; rfl
  have v64 : ∀ {p : Ptr} {x : UInt64} {t : SvmState}, rawLoadU64 p s = .ok x t → x = s.readU64 p := by
    intro p x t e; cases e; rfl
  obtain rfl := v8 hp; obtain rfl := v64 hin0; obtain rfl := v64 hmb; obtain rfl := v64 hdl
  obtain rfl := v64 hms; obtain rfl := v64 hd0; obtain rfl := v64 hs0
  obtain rfl := checkVaultToken_val hinMint
  rw [pubkeyEq_eq] at hbuy; cases hbuy
  refine ⟨st, auth, inTok, hst, hauth, hin, ho, hopen, hsig, hag, ?_, ?_⟩
  · simpa using (require_ok hpz).1
  have hin1 : in1 ≤ wordAt s inTok 64 := by
    have := (require_ok hr).1; simp only [Bool.and_eq_true, decide_eq_true_eq] at this; exact this.1
  refine ⟨in1, now, hin1, ?_⟩
  have hw : ∀ (t : SvmState) (a b : UInt64), SvmState.readU64 ((t.writeU64 (st + (ABI.accDataOffset + sSpent)) a).writeU64
      (st + (ABI.accDataOffset + sDay)) b) (st + (ABI.accDataOffset + sSpent)) = a := by
    intro t a b
    have : st + (ABI.accDataOffset + sSpent) = st + (ABI.accDataOffset + sDay) + 8 := by
      rw [UInt64.add_assoc]; rfl
    rw [this, readU64_write_prev, ← this, readU64_writeU64_same]
  by_cases hb : key s (AccountView.dataPtr inTok) = stored s st sBase
  · have hb' : key s (AccountView.dataPtr inTok) = key s (AccountView.dataPtr st + sBase) := hb
    simp only [hb', decide_true, ite_true] at h
    obtain ⟨total, s7, htot, h⟩ := Kit.bind_ok h
    obtain ⟨hx, hd, hr', -⟩ := settleBuy_ok htot
    step
    obtain ⟨t, rfl⟩ : ∃ t : SvmState, s' = (t.writeU64 (st + (ABI.accDataOffset + sSpent)) total).writeU64
        (st + (ABI.accDataOffset + sDay)) (now / SECONDS_PER_DAY) := by
      split at h
      · step; exact writes_ok h
      · exact writes_ok h
    refine ⟨readU64_writeU64_same _ _ _, fun _ => ⟨hx, hd, ?_⟩, fun hne => absurd hb hne⟩
    simp only [wordAt]; rw [hw]; exact hr'
  · have hb' : ¬ key s (AccountView.dataPtr inTok) = key s (AccountView.dataPtr st + sBase) := hb
    simp only [hb', decide_false, Bool.false_eq_true, ite_false] at h
    obtain ⟨_, s7, hsell, h⟩ := Kit.bind_ok h
    have hx := settleSell_ok hsell
    step
    obtain ⟨t, rfl⟩ : ∃ t : SvmState, s' = (t.writeU64 (st + (ABI.accDataOffset + sSpent))
        (spentOn (wordAt s st sDay) (wordAt s st sSpent) (now / SECONDS_PER_DAY))).writeU64
        (st + (ABI.accDataOffset + sDay)) (now / SECONDS_PER_DAY) := by
      split at h
      · step; exact writes_ok h
      · exact writes_ok h
    exact ⟨readU64_writeU64_same _ _ _, fun hy => absurd hy hb, fun _ => ⟨hx, hw _ _ _⟩⟩

end Link
