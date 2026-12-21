import Program

/-!
# Stepping through the program

Lemmas that say what each of the program's helpers does to the machine state: most only read.
-/

namespace Link
open LeanSVM Kit Program

/-- A step that never changes the state, whether it succeeds or fails. -/
def Reads {α : Type} (m : SolanaM α) : Prop :=
  ∀ s, (∃ a, m s = .ok a s) ∨ (∃ c, m s = .err c s)

theorem Reads.bind {α β : Type} {m : SolanaM α} {f : α → SolanaM β} (hm : Reads m) (hf : ∀ a, Reads (f a)) :
    Reads (m >>= f) := by
  intro s
  rcases hm s with ⟨a, h⟩ | ⟨c, h⟩
  · simp only [bind_apply, h]; exact hf a s
  · right; exact ⟨c, by simp only [bind_apply, h]⟩

theorem Reads.pure {α : Type} (a : α) : Reads (Pure.pure a : SolanaM α) := fun _ => .inl ⟨a, rfl⟩
theorem Reads.require (c : Bool) (e : UInt64) : Reads (SolanaM.require c e) := by
  intro s; cases c <;> simp
theorem Reads.ite {α : Type} {c : Prop} [Decidable c] {m n : SolanaM α} (hm : Reads m) (hn : Reads n) :
    Reads (if c then m else n) := by split <;> assumption
theorem Reads.dite {α : Type} {c : Prop} [Decidable c] {m : c → SolanaM α} {n : ¬c → SolanaM α}
    (hm : ∀ h, Reads (m h)) (hn : ∀ h, Reads (n h)) : Reads (if h : c then m h else n h) := by
  split <;> simp_all
theorem Reads.load8 (p : Ptr) : Reads (rawLoadU8 p) := fun _ => .inl ⟨_, rfl⟩
theorem Reads.load32 (p : Ptr) : Reads (rawLoadU32 p) := fun _ => .inl ⟨_, rfl⟩
theorem Reads.load64 (p : Ptr) : Reads (rawLoadU64 p) := fun _ => .inl ⟨_, rfl⟩
theorem Reads.fail {α : Type} (e : UInt64) : Reads (SolanaM.fail e : SolanaM α) := fun _ => .inr ⟨e, rfl⟩

/-- In a successful run of `m >>= f`, a reading `m` succeeded on the same state. -/
theorem Reads.bind_ok {α β : Type} {m : SolanaM α} {f : α → SolanaM β} {s s' : SvmState} {b : β}
    (hm : Reads m) (h : (m >>= f) s = .ok b s') : ∃ a, m s = .ok a s ∧ f a s = .ok b s' := by
  rcases hm s with ⟨a, ha⟩ | ⟨c, hc⟩
  · exact ⟨a, ha, by simpa only [bind_apply, ha] using h⟩
  · simp only [bind_apply, hc] at h; cases h

macro "reads" : tactic => `(tactic| (repeat (first
  | apply Reads.bind | apply Reads.pure | apply Reads.require | apply Reads.ite | apply Reads.dite
  | apply Reads.load8 | apply Reads.load32 | apply Reads.load64 | apply Reads.fail | intro _)))

theorem reads_pubkeyEq (p q : Ptr) : Reads (pubkeyEq p q) := fun s => .inl ⟨_, pubkeyEq_eq p q s⟩
theorem reads_nextCursor (a : AccountView) : Reads (AccountView.nextCursor a) := by
  unfold AccountView.nextCursor; reads
theorem reads_keyIs (p : Ptr) (w0 w1 w2 w3 : UInt64) : Reads (keyIs p w0 w1 w2 w3) := by
  unfold keyIs loadU64; reads
theorem reads_isTokenProgram (p : Ptr) : Reads (isTokenProgram p) := by
  unfold isTokenProgram
  exact Reads.bind (reads_keyIs _ _ _ _ _) fun b => by cases b <;> simp [reads_keyIs, Reads.pure]

end Link
