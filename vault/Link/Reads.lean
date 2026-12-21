import Link.Owner

/-!
# The checks before Jupiter's call only read

Every step of `swap` before it calls Jupiter leaves the machine state as it found it, so what those steps
read is what the vault held when the transaction reached the program.
-/

namespace Link
open LeanSVM Kit Program

/-- One step of a `Reads` proof: a known read-only helper, or one piece of a `do` block. -/
macro "read_step" : tactic => `(tactic| with_reducible first
  | exact reads_nextCursor _ | exact reads_pubkeyEq _ _ | exact reads_isTokenProgram _ | exact reads_keyIs _ _ _ _ _
  | exact reads_next _ | exact reads_checkState _ _ | exact reads_checkSigner _ _ _ _
  | exact reads_checkVaultToken _ _ | exact reads_inList _ _ _ _ | exact reads_scanRoute _ _ _ _ _ _
  | apply Reads.pure | apply Reads.require | apply Reads.fail | apply Reads.load8 | apply Reads.load32
  | apply Reads.load64 | apply Reads.ite | apply Reads.dite | apply Reads.bind
  | (intro (x : Bool)) | (intro (x : Unit)) | (intro (x : UInt64)) | (intro (x : UInt8)) | (intro (x : UInt32))
  | (intro (x : Ptr)))

theorem reads_checkState (st : AccountView) (p : Ptr) : Reads (checkState st p) := by
  unfold checkState AccountView.dataLen AccountView.readDataU8
  exact Reads.bind (reads_pubkeyEq _ _) fun _ => by reads

theorem reads_checkSigner (who st : AccountView) (off err : UInt64) : Reads (checkSigner who st off err) := by
  unfold checkSigner AccountView.isSigner
  refine Reads.bind (by reads) fun _ => Reads.bind (Reads.require _ _) fun _ =>
    Reads.bind (reads_pubkeyEq _ _) fun _ => Reads.require _ _

theorem reads_checkVaultToken (tok auth : AccountView) : Reads (checkVaultToken tok auth) := by
  unfold checkVaultToken AccountView.dataLen AccountView.readDataU32
  refine Reads.bind (reads_isTokenProgram _) fun _ => Reads.bind (Reads.require _ _) fun _ =>
    Reads.bind (Reads.load64 _) fun _ => Reads.bind (Reads.require _ _) fun _ =>
    Reads.bind (reads_pubkeyEq _ _) fun _ => Reads.bind (Reads.require _ _) fun _ => by reads

theorem reads_inList (list key : UInt64) : ∀ i count, Reads (inList list key i count) := by
  intro i count
  induction h : count.toNat - i.toNat using Nat.strongRecOn generalizing i with
  | _ k ih =>
    rw [inList]
    refine Reads.dite (fun _ => Reads.pure _) fun hlt => Reads.bind (reads_pubkeyEq _ _) fun b => ?_
    cases b
    · simp only [Bool.false_eq_true, ite_false]
      have hlt' : i < count := by
        rcases UInt64.lt_or_le i count with h' | h'
        · exact h'
        · exact absurd h' hlt
      have hi : i.toNat < count.toNat := UInt64.lt_iff_toNat_lt.mp hlt'
      have : (i + 1).toNat = i.toNat + 1 := by
        rw [UInt64.toNat_add]; simp; have := count.toNat_lt; omega
      exact ih _ (by omega) (i + 1) rfl
    · exact Reads.pure _

theorem reads_scanRoute (auth inKey outKey : UInt64) :
    ∀ cur i n, Reads (scanRoute cur auth inKey outKey i n) := by
  intro cur i n
  induction h : n.toNat - i.toNat using Nat.strongRecOn generalizing cur i with
  | _ k ih =>
    rw [scanRoute]
    refine Reads.dite (fun _ => Reads.pure _) fun hlt => ?_
    have hlt' : i < n := by
      rcases UInt64.lt_or_le i n with h' | h'
      · exact h'
      · exact absurd h' hlt
    have hi : i.toNat < n.toNat := UInt64.lt_iff_toNat_lt.mp hlt'
    have h1 : (i + 1).toNat = i.toNat + 1 := by
      rw [UInt64.toNat_add]; simp; have := n.toNat_lt; omega
    have rest : ∀ c, Reads (scanRoute c auth inKey outKey (i + 1) n) := fun c => ih _ (by omega) c (i + 1) rfl
    have tail : Reads (AccountView.nextCursor cur >>= fun nxt => scanRoute nxt auth inKey outKey (i + 1) n) :=
      Reads.bind (reads_nextCursor _) rest
    unfold AccountView.requireNonDup AccountView.dataLen
    repeat (first | exact rest _ | read_step)

end Link
