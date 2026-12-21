import Link.Reads
import Kit.MulDiv

/-!
# The caps, as the program checks them

`settleBuy` and `settleSell` are the program's versions of the model's cap checks. On 64-bit words, with
`⌊⌋` division for the sell share, they accept exactly what the model's checks accept on natural numbers.
-/

namespace Link
open LeanSVM Kit Program

/-- lean-svm's multiply-then-divide is exact: `⌊a × b / d⌋`, with no overflow in between. -/
theorem mulDiv64_exact {a b d q : UInt64} {s s' : SvmState} (h : LeanSVM.Math.mulDiv64 a b d s = .ok q s') :
    0 < d.toNat ∧ q.toNat = a.toNat * b.toNat / d.toNat := by
  rw [Kit.MD.slow_eq] at h
  unfold Kit.MD.mulDiv64 at h
  simp only [bind_apply, require_apply] at h
  by_cases hd : d = 0
  · simp [hd] at h
  have hdp : 0 < d.toNat := by
    have : d.toNat ≠ 0 := fun hz => hd (UInt64.toNat_inj.mp (by simpa using hz))
    omega
  simp only [bne_iff_ne, ne_eq, hd, not_false_eq_true, ite_true] at h
  refine ⟨hdp, ?_⟩
  by_cases hz : (a == 0 || b == 0) = true
  · simp only [hz, ite_true, pure_apply] at h
    cases h
    simp only [Bool.or_eq_true, beq_iff_eq] at hz
    rcases hz with rfl | rfl <;> simp
  · simp only [hz, Bool.false_eq_true, ite_false] at h
    by_cases hsm : (a ||| b) ≤ 0xFFFFFFFF
    · simp only [hsm, ite_true, pure_apply] at h
      cases h
      have ha : a.toNat ≤ 4294967295 := by
        have h1 : a ≤ (a ||| b) := UInt64.left_le_or
        have := UInt64.le_iff_toNat_le.mp (UInt64.le_trans h1 hsm); simpa using this
      have hb : b.toNat ≤ 4294967295 := by
        have h1 : b ≤ (a ||| b) := UInt64.right_le_or
        have := UInt64.le_iff_toNat_le.mp (UInt64.le_trans h1 hsm); simpa using this
      have hm : (a * b).toNat = a.toNat * b.toNat := by
        rw [UInt64.toNat_mul]; apply Nat.mod_eq_of_lt
        have : a.toNat * b.toNat ≤ 4294967295 * 4294967295 := Nat.mul_le_mul ha hb
        omega
      rw [UInt64.toNat_div, hm]
    · simp only [hsm, ite_false] at h
      unfold stackAlloc rawStackAlloc at h
      simp only [bind_apply] at h
      split at h
      · rename_i u s2 hs
        obtain ⟨v, rfl, hv⟩ := Kit.MD.mulDiv128Slow_ok a b d _ u _ s2 hd hs
        simp only [rawLoadU64_apply] at h
        cases h
        rw [readU64_writeU64_same]; exact hv
      · cases h

/-- A buy passes `settleBuy` exactly when it is within the per-trade cap and the day's, as the model's `buy`
checks them; the day's new total is then the sum, with no overflow. -/
theorem settleBuy_ok {x maxBuy daily spent r : UInt64} {s s' : SvmState}
    (h : settleBuy x maxBuy daily spent s = .ok r s') :
    x.toNat ≤ maxBuy.toNat ∧ spent.toNat + x.toNat ≤ daily.toNat ∧ r.toNat = spent.toNat + x.toNat ∧ s' = s := by
  unfold settleBuy at h
  simp only [bind_apply, require_apply, pure_apply] at h
  by_cases h1 : x ≤ maxBuy
  · by_cases h2 : spent ≤ daily ∧ x ≤ daily - spent
    · simp [h1, h2.1, h2.2] at h
      obtain ⟨rfl, rfl⟩ := h
      have a := UInt64.le_iff_toNat_le.mp h1
      have b := UInt64.le_iff_toNat_le.mp h2.1
      have c := UInt64.le_iff_toNat_le.mp h2.2
      rw [UInt64.toNat_sub_of_le _ _ h2.1] at c
      refine ⟨a, by omega, ?_, rfl⟩
      rw [UInt64.toNat_add]; have := daily.toNat_lt; apply Nat.mod_eq_of_lt; omega
    · simp only [h1, decide_true, ite_true] at h
      by_cases h3 : spent ≤ daily
      · have h4 : ¬ x ≤ daily - spent := fun h4 => h2 ⟨h3, h4⟩
        simp [h3, h4] at h
      · simp [h3] at h
  · simp [h1] at h

theorem settleBuy_of {x maxBuy daily spent : UInt64} (s : SvmState)
    (h1 : x.toNat ≤ maxBuy.toNat) (h2 : spent.toNat + x.toNat ≤ daily.toNat) :
    ∃ r, settleBuy x maxBuy daily spent s = .ok r s := by
  unfold settleBuy
  have a : x ≤ maxBuy := UInt64.le_iff_toNat_le.mpr h1
  have b : spent ≤ daily := UInt64.le_iff_toNat_le.mpr (by omega)
  have c : x ≤ daily - spent := UInt64.le_iff_toNat_le.mpr (by rw [UInt64.toNat_sub_of_le _ _ b]; omega)
  simp [a, b, c]

/-- A sell passes `settleSell` only within the share cap, as the model's `sell` states it:
`spentIn × 10000 ≤ maxSellBps × position`. -/
theorem settleSell_ok {x maxSell pos : UInt64} {s s' : SvmState} {u : Unit}
    (h : settleSell x maxSell pos s = .ok u s') : x.toNat * 10000 ≤ maxSell.toNat * pos.toNat := by
  unfold settleSell at h
  simp only [bind_apply] at h
  split at h
  · rename_i q s2 hq
    obtain ⟨-, hqv⟩ := mulDiv64_exact hq
    simp only [require_apply] at h
    by_cases hx : x ≤ q
    · have := UInt64.le_iff_toNat_le.mp hx
      rw [hqv] at this
      exact (Nat.le_div_iff_mul_le (by decide)).mp (by simpa [BPS] using this)
    · simp [hx] at h
  · cases h

end Link
