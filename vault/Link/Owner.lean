import Link.Basic

/-!
# Only the owner

`pause`, `configure` and `withdraw` succeed only when the first account signed the transaction and is the
owner written in the vault: the model's `setPaused_ok`, `configure_ok` and `withdraw_ok`, on the program.
-/

namespace Link
open LeanSVM Kit Program

/-- The vault state's bytes at `off`, as the key there. -/
abbrev stored (s : SvmState) (st : AccountView) (off : UInt64) := key s (AccountView.dataPtr st + off)

theorem reads_next (a : AccountView) : Reads (next a) := by
  unfold next AccountView.requireNonDup
  exact Reads.bind (reads_nextCursor a) fun _ => by reads

theorem next_ok {β : Type} {a : AccountView} {f : AccountView → SolanaM β} {s s' : SvmState} {b : β}
    (h : (next a >>= f) s = .ok b s') : ∃ c, AccountView.nextCursor a s = .ok c s ∧ f c s = .ok b s' := by
  obtain ⟨c, hc, hf⟩ := (reads_next a).bind_ok h
  refine ⟨c, ?_, hf⟩
  unfold next AccountView.requireNonDup at hc
  rcases reads_nextCursor a s with ⟨c', e⟩ | ⟨e', e⟩
  · simp only [bind_apply, e, rawLoadU8_apply, require_apply] at hc
    split at hc <;> simp_all
  · simp [bind_apply, e] at hc

/-- What `checkSigner` says when it passes: `who` signed, and its key is the one stored at `off`. -/
theorem checkSigner_ok {β : Type} {who st : AccountView} {off err : UInt64} {f : Unit → SolanaM β}
    {s s' : SvmState} {b : β} (h : (checkSigner who st off err >>= f) s = .ok b s') :
    s.readU8 (who + ABI.accIsSignerOffset) ≠ 0 ∧ stored s st off = key s (AccountView.keyPtr who) ∧
      f () s = .ok b s' := by
  unfold checkSigner AccountView.isSigner at h
  simp only [bind_apply, rawLoadU8_apply, pure_apply, require_apply, pubkeyEq_eq] at h
  by_cases hs : s.readU8 (who + ABI.accIsSignerOffset) = 0
  · simp [hs] at h
  · by_cases hk : key s (AccountView.dataPtr st + off) = key s (AccountView.keyPtr who)
    · simp [hs, hk] at h; exact ⟨hs, hk, h⟩
    · simp [hs, hk] at h

/-- `checkState` passes only on an open vault state that this program owns; it changes nothing. -/
theorem checkState_ok {β : Type} {st : AccountView} {progId : Ptr} {f : Unit → SolanaM β}
    {s s' : SvmState} {b : β} (h : (checkState st progId >>= f) s = .ok b s') :
    key s (AccountView.ownerPtr st) = key s progId ∧ s.readU8 (AccountView.dataPtr st) = 1 ∧
      f () s = .ok b s' := by
  unfold checkState AccountView.dataLen AccountView.readDataU8 at h
  simp only [bind_apply, rawLoadU8_apply, rawLoadU64_apply, require_apply, pubkeyEq_eq] at h
  by_cases h1 : key s (AccountView.ownerPtr st) = key s progId
  · by_cases h2 : s.readU64 (st + ABI.accDataLenOffset) = sSize
    · by_cases h3 : s.readU8 (st + ABI.accDataOffset) = 1
      · simp [h1, h2, h3] at h; exact ⟨h1, h3, h⟩
      · simp [h1, h2, h3] at h
    · simp [h1, h2] at h
  · simp [h1] at h

/-- Pausing or unpausing: only the vault's owner, signing. -/
theorem pause_owner_only {a0 : AccountView} {progId ix : Ptr} {s s' : SvmState} {u : Unit}
    (h : Program.pause a0 progId ix s = .ok u s') :
    ∃ st, AccountView.nextCursor a0 s = .ok st s ∧ key s (AccountView.ownerPtr st) = key s progId ∧
      s.readU8 (a0 + ABI.accIsSignerOffset) ≠ 0 ∧ stored s st sOwner = key s (AccountView.keyPtr a0) := by
  unfold Program.pause at h
  obtain ⟨st, hst, h⟩ := next_ok h
  obtain ⟨ho, -, h⟩ := checkState_ok h
  obtain ⟨hs, hk, -⟩ := checkSigner_ok h
  exact ⟨st, hst, ho, hs, hk⟩

/-- Changing the agent or the limits: only the vault's owner, signing. -/
theorem configure_owner_only {a0 : AccountView} {progId ix : Ptr} {n : UInt64} {s s' : SvmState} {u : Unit}
    (h : Program.configure a0 progId ix n s = .ok u s') :
    ∃ st, AccountView.nextCursor a0 s = .ok st s ∧ key s (AccountView.ownerPtr st) = key s progId ∧
      s.readU8 (a0 + ABI.accIsSignerOffset) ≠ 0 ∧ stored s st sOwner = key s (AccountView.keyPtr a0) := by
  unfold Program.configure at h
  obtain ⟨-, -, h⟩ := (Reads.require _ _).bind_ok h
  dsimp only at h
  obtain ⟨st, hst, h⟩ := next_ok h
  obtain ⟨ho, -, h⟩ := checkState_ok h
  obtain ⟨hs, hk, -⟩ := checkSigner_ok h
  exact ⟨st, hst, ho, hs, hk⟩

end Link

namespace Link
open LeanSVM Kit Program

/-- Taking tokens out: only the vault's owner, signing. Paused or not, nothing else is checked by this program
(the token program checks the vault's account and its balance). -/
theorem withdraw_owner_only {a0 : AccountView} {progId ix : Ptr} {s s' : SvmState} {u : Unit}
    (h : Program.withdraw a0 progId ix s = .ok u s') :
    ∃ st, AccountView.nextCursor a0 s = .ok st s ∧ key s (AccountView.ownerPtr st) = key s progId ∧
      s.readU8 (a0 + ABI.accIsSignerOffset) ≠ 0 ∧ stored s st sOwner = key s (AccountView.keyPtr a0) := by
  unfold Program.withdraw at h
  obtain ⟨st, hst, h⟩ := next_ok h
  obtain ⟨_, -, h⟩ := next_ok h
  obtain ⟨_, -, h⟩ := next_ok h
  obtain ⟨_, -, h⟩ := next_ok h
  obtain ⟨_, -, h⟩ := next_ok h
  obtain ⟨_, -, h⟩ := next_ok h
  obtain ⟨ho, -, h⟩ := checkState_ok h
  obtain ⟨hs, hk, -⟩ := checkSigner_ok h
  exact ⟨st, hst, ho, hs, hk⟩

end Link
