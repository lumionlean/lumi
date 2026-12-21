import Lumi.Model

/-!
# What the vault promises

1. `withdraw_ok`: only the owner can withdraw. `owner_can_withdraw`: the owner always can, even while paused.
2. `configure_ok`, `setPaused_ok`: only the owner can change the agent, the limits or the pause.
3. `swap_ok`: only the agent can swap, never while paused, and only between two different allowed tokens.
4. `buy_le_maxBuy`: a buy spends at most `maxBuy` of the base.
5. `buy_daily` and `run_buys_le_daily`: in one UTC day, buys spend at most `dailyBuy` of the base in all.
6. `sell_le_share`: a sell takes at most `maxSellBps` of the position.
7. `swap_other_mints`: a swap changes no balance but the two tokens it trades.
8. `buy_fee`, `sell_fee`: the fee is at most 1% of the base side.
9. `swap_out_allowed`: only allowed tokens ever come in through a swap.
-/

namespace Lumi

/-! ## Unfolding `check` -/

theorem check_ok {b : Bool} {e : Failure} {α} {k : Unit → Except Failure α} {r : α}
    (h : (check b e >>= k) = .ok r) : b = true ∧ k () = .ok r := by
  cases b <;> simp_all [check, bind, Except.bind]

theorem upd_same (f : Mint → Nat) (m : Mint) (v : Nat) : upd f m v m = v := by simp [upd]

theorem upd_other (f : Mint → Nat) {m k : Mint} (v : Nat) (h : k ≠ m) : upd f m v k = f k := by
  simp [upd, h]

/-! ## 1–2. The owner -/

theorem withdraw_ok {cfg v c m a v'} (h : step cfg v (.withdraw c m a) = .ok v') : c = v.owner := by
  simp only [step] at h
  have ⟨h1, _⟩ := check_ok h
  simpa using h1

theorem owner_can_withdraw (cfg : Config) (v : Vault) (m : Mint) (a : Nat) (h : a ≤ v.bal m) :
    step cfg v (.withdraw v.owner m a) = .ok { v with bal := upd v.bal m (v.bal m - a) } := by
  simp [step, check, h, bind, Except.bind, pure, Except.pure]

theorem withdraw_bal {cfg v c m a v'} (h : step cfg v (.withdraw c m a) = .ok v') :
    v'.bal m + a = v.bal m ∧ ∀ k, k ≠ m → v'.bal k = v.bal k := by
  simp only [step] at h
  have ⟨_, h⟩ := check_ok h
  have ⟨h2, h⟩ := check_ok h
  simp [pure, Except.pure] at h
  subst h
  simp at h2
  refine ⟨by simp [upd]; omega, fun k hk => upd_other _ _ hk⟩

theorem configure_ok {cfg v c ag l v'} (h : step cfg v (.configure c ag l) = .ok v') :
    c = v.owner ∧ l.valid v.base = true := by
  simp only [step] at h
  have ⟨h1, h⟩ := check_ok h
  have ⟨h2, _⟩ := check_ok h
  exact ⟨by simpa using h1, h2⟩

theorem setPaused_ok {cfg v c p v'} (h : step cfg v (.setPaused c p) = .ok v') : c = v.owner := by
  simp only [step] at h
  have ⟨h1, _⟩ := check_ok h
  simpa using h1

/-- The owner can always pause the agent, and from then on every swap fails. -/
theorem owner_can_pause (cfg : Config) (v : Vault) :
    step cfg v (.setPaused v.owner true) = .ok { v with paused := true } := by
  simp [step, check, bind, Except.bind, pure, Except.pure]

/-! ## 3. The agent -/

/-- What a successful swap needed. -/
theorem swap_ok {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v') :
    c = v.agent ∧ v.paused = false ∧ i ≠ o ∧ v.limits.allowed.contains i = true ∧
      v.limits.allowed.contains o = true ∧ m ≤ r ∧ (i = v.base ∨ o = v.base) := by
  simp only [step, swap] at h
  have ⟨h1, h⟩ := check_ok h
  have ⟨h2, h⟩ := check_ok h
  have ⟨h3, h⟩ := check_ok h
  have ⟨h4, h⟩ := check_ok h
  have ⟨h5, h⟩ := check_ok h
  simp at h1 h2 h3 h4 h5
  refine ⟨h1, h2, h3, by simp [h4.1], by simp [h4.2], h5, ?_⟩
  by_cases hi : i = v.base
  · exact .inl hi
  · by_cases ho : o = v.base
    · exact .inr ho
    · simp [hi, ho] at h

theorem paused_no_swap (cfg : Config) (v : Vault) (hp : v.paused = true) (c now i o s r m) :
    ∀ v', step cfg v (.swap c now i o s r m) ≠ .ok v' := by
  intro v' h
  have := (swap_ok h).2.1
  simp [hp] at this

/-- Only allowed tokens come in. -/
theorem swap_out_allowed {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v') :
    v.limits.allowed.contains o = true := (swap_ok h).2.2.2.2.1

/-! ## Opening up buys and sells -/

theorem buy_eq {cfg v now o s r v'} (h : buy cfg v now o s r = .ok v') :
    s ≤ v.limits.maxBuy ∧ spentOn v now + s ≤ v.limits.dailyBuy ∧ s + fee cfg s ≤ v.bal v.base ∧
      v' = { v with
        bal := upd (upd v.bal v.base (v.bal v.base - s - fee cfg s)) o
          (upd v.bal v.base (v.bal v.base - s - fee cfg s) o + r)
        fees := v.fees + fee cfg s
        day := now / secondsPerDay
        spent := spentOn v now + s } := by
  simp only [buy] at h
  have ⟨h1, h⟩ := check_ok h
  have ⟨h2, h⟩ := check_ok h
  have ⟨h3, h⟩ := check_ok h
  simp [pure, Except.pure] at h h1 h2 h3
  exact ⟨h1, h2, h3, h.symm⟩

theorem sell_eq {cfg v now i s r v'} (h : sell cfg v now i s r = .ok v') :
    s ≤ v.bal i ∧ s * bpsDenom ≤ v.limits.maxSellBps * v.bal i ∧
      v' = { v with
        bal := upd (upd v.bal i (v.bal i - s)) v.base (upd v.bal i (v.bal i - s) v.base + (r - fee cfg r))
        fees := v.fees + fee cfg r
        day := now / secondsPerDay
        spent := spentOn v now } := by
  simp only [sell] at h
  have ⟨h1, h⟩ := check_ok h
  have ⟨h2, h⟩ := check_ok h
  simp [pure, Except.pure] at h h1 h2
  exact ⟨h1, h2, h.symm⟩

/-- A successful swap is a buy (input is the base) or a sell (output is the base). -/
theorem swap_cases {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v') :
    (i = v.base ∧ buy cfg v now o s r = .ok v') ∨ (i ≠ v.base ∧ o = v.base ∧ sell cfg v now i s r = .ok v') := by
  simp only [step, swap] at h
  have ⟨_, h1⟩ := check_ok h
  have ⟨_, h2⟩ := check_ok h1
  have ⟨_, h3⟩ := check_ok h2
  have ⟨_, h4⟩ := check_ok h3
  have ⟨_, h5⟩ := check_ok h4
  by_cases hi : i = v.base
  · rw [if_pos hi] at h5; exact .inl ⟨hi, h5⟩
  · by_cases ho : o = v.base
    · rw [if_neg hi, if_pos ho] at h5; exact .inr ⟨hi, ho, h5⟩
    · rw [if_neg hi, if_neg ho] at h5; cases h5

/-! ## 4–6. The caps -/

theorem buy_le_maxBuy {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v')
    (hi : i = v.base) : s ≤ v.limits.maxBuy := by
  rcases swap_cases h with ⟨_, hb⟩ | ⟨hne, _⟩
  · exact (buy_eq hb).1
  · exact absurd hi hne

/-- After a buy, the day's counter grew by exactly what the buy spent, and is within the daily cap. -/
theorem buy_daily {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v')
    (hi : i = v.base) : v'.spent = spentOn v now + s ∧ v'.spent ≤ v.limits.dailyBuy := by
  rcases swap_cases h with ⟨_, hb⟩ | ⟨hne, _⟩
  · have ⟨_, h2, _, he⟩ := buy_eq hb
    subst he
    exact ⟨rfl, h2⟩
  · exact absurd hi hne

theorem sell_le_share {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v')
    (hi : i ≠ v.base) : s * bpsDenom ≤ v.limits.maxSellBps * v.bal i := by
  rcases swap_cases h with ⟨hb, _⟩ | ⟨_, _, hs⟩
  · exact absurd hb hi
  · exact (sell_eq hs).2.1

/-! ## 7. Nothing else moves -/

theorem swap_other_mints {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v') :
    ∀ k, k ≠ i → k ≠ o → v'.bal k = v.bal k := by
  intro k hki hko
  rcases swap_cases h with ⟨hb, hbuy⟩ | ⟨_, ho, hs⟩
  · have ⟨_, _, _, he⟩ := buy_eq hbuy
    subst he
    simp only
    rw [upd_other _ _ hko, upd_other _ _ (hb ▸ hki)]
  · have ⟨_, _, he⟩ := sell_eq hs
    subst he
    simp only
    rw [upd_other _ _ (ho ▸ hko), upd_other _ _ hki]

/-- The agent's swaps never touch the owner, the agent, the limits or the pause. -/
theorem swap_keeps_control {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v') :
    v'.owner = v.owner ∧ v'.agent = v.agent ∧ v'.base = v.base ∧ v'.paused = v.paused ∧
      v'.limits.maxBuy = v.limits.maxBuy ∧ v'.limits.dailyBuy = v.limits.dailyBuy ∧
      v'.limits.maxSellBps = v.limits.maxSellBps ∧ v'.limits.allowed = v.limits.allowed := by
  rcases swap_cases h with ⟨_, hb⟩ | ⟨_, _, hs⟩
  · have ⟨_, _, _, he⟩ := buy_eq hb; subst he; simp
  · have ⟨_, _, he⟩ := sell_eq hs; subst he; simp

/-! ## 8. The fee -/

theorem fee_le (cfg : Config) (a : Nat) : fee cfg a * bpsDenom ≤ a * capBps := by
  have hc := cfg.feeBps_le_cap
  unfold fee
  have : a * cfg.feeBps / bpsDenom * bpsDenom ≤ a * cfg.feeBps := Nat.div_mul_le_self _ _
  have : a * cfg.feeBps ≤ a * capBps := Nat.mul_le_mul_left _ hc
  omega

/-- A buy takes from the base exactly what it spent plus a fee of at most 1% of that. -/
theorem buy_fee {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v')
    (hi : i = v.base) :
    v'.bal v.base + s + fee cfg s = v.bal v.base ∧ fee cfg s * bpsDenom ≤ s * capBps := by
  rcases swap_cases h with ⟨_, hb⟩ | ⟨hne, _⟩
  · have ⟨_, _, h3, he⟩ := buy_eq hb
    have hio : o ≠ v.base := by have := (swap_ok h).2.2.1; rw [hi] at this; exact fun e => this e.symm
    subst he
    refine ⟨?_, fee_le cfg s⟩
    simp only
    rw [upd_other _ _ hio.symm, upd_same]
    omega
  · exact absurd hi hne

/-- A sell adds to the base what it received less a fee of at most 1% of that. -/
theorem sell_fee {cfg v c now i o s r m v'} (h : step cfg v (.swap c now i o s r m) = .ok v')
    (hi : i ≠ v.base) :
    v'.bal v.base + fee cfg r = v.bal v.base + r ∧ fee cfg r * bpsDenom ≤ r * capBps := by
  rcases swap_cases h with ⟨hb, _⟩ | ⟨_, _, hs⟩
  · exact absurd hb hi
  · have ⟨_, _, he⟩ := sell_eq hs
    subst he
    refine ⟨?_, fee_le cfg r⟩
    have hf : fee cfg r ≤ r := by
      have := fee_le cfg r
      have : r * capBps ≤ r * bpsDenom := Nat.mul_le_mul_left _ (by decide)
      have : fee cfg r * bpsDenom ≤ r * bpsDenom := by omega
      exact Nat.le_of_mul_le_mul_right this (by decide)
    simp only
    rw [upd_same, upd_other _ _ (fun e => hi e.symm)]
    omega

/-! ## 5. The daily cap over a whole day -/

/-- The base one action spends on a buy, if it succeeds. -/
def buyOf (base : Mint) : Action → Nat
  | .swap _ _ i _ s _ _ => if i = base then s else 0
  | _ => 0

/-- The base a list of actions spends on buys, if each succeeds. -/
def buys (base : Mint) : List Action → Nat
  | [] => 0
  | a :: as => buyOf base a + buys base as

/-- All swaps happen on UTC day `d`, and the owner doesn't reconfigure. -/
def sameDay (d : Nat) : List Action → Prop
  | [] => True
  | .swap _ now _ _ _ _ _ :: as => now / secondsPerDay = d ∧ sameDay d as
  | .configure .. :: _ => False
  | _ :: as => sameDay d as

theorem step_keeps {cfg v a v'} (h : step cfg v a = .ok v') (hc : ∀ c ag l, a ≠ .configure c ag l) :
    v'.base = v.base ∧ v'.limits.dailyBuy = v.limits.dailyBuy := by
  cases a with
  | deposit m n => simp [step] at h; subst h; simp
  | withdraw c m n =>
      simp only [step] at h
      have ⟨_, h1⟩ := check_ok h
      have ⟨_, h2⟩ := check_ok h1
      simp [pure, Except.pure] at h2; subst h2; simp
  | configure c ag l => exact absurd rfl (hc c ag l)
  | setPaused c p =>
      simp only [step] at h
      have ⟨_, h1⟩ := check_ok h
      simp [pure, Except.pure] at h1; subst h1; simp
  | swap c now i o s r m =>
      have := swap_keeps_control h
      exact ⟨this.2.2.1, this.2.2.2.2.2.1⟩

theorem spentOn_same {v : Vault} {now d} (hd : v.day = d) (hn : now / secondsPerDay = d) :
    spentOn v now = v.spent := by
  simp [spentOn, hd, hn]

/-- On day `d`, one action keeps the vault on day `d` and adds its buy to the counter. -/
theorem step_day {cfg v a v' d} (h : step cfg v a = .ok v') (hd : v.day = d)
    (hs : ∀ c now i o s r m, a = .swap c now i o s r m → now / secondsPerDay = d) :
    v'.day = d ∧ v'.spent = v.spent + buyOf v.base a := by
  cases a with
  | deposit m n => simp [step] at h; subst h; simp [hd, buyOf]
  | withdraw c m n =>
      simp only [step] at h
      have ⟨_, h1⟩ := check_ok h
      have ⟨_, h2⟩ := check_ok h1
      simp [pure, Except.pure] at h2; subst h2; simp [hd, buyOf]
  | configure c ag l =>
      simp only [step] at h
      have ⟨_, h1⟩ := check_ok h
      have ⟨_, h2⟩ := check_ok h1
      simp [pure, Except.pure] at h2; subst h2; simp [hd, buyOf]
  | setPaused c p =>
      simp only [step] at h
      have ⟨_, h1⟩ := check_ok h
      simp [pure, Except.pure] at h1; subst h1; simp [hd, buyOf]
  | swap c now i o s r m =>
      have hn := hs c now i o s r m rfl
      rcases swap_cases h with ⟨hb, hbuy⟩ | ⟨hne, _, hsell⟩
      · have ⟨_, _, _, he⟩ := buy_eq hbuy
        subst he
        simp [buyOf, hb, hn, spentOn_same hd hn]
      · have ⟨_, _, he⟩ := sell_eq hsell
        subst he
        simp [buyOf, hne, hn, spentOn_same hd hn]

/-- A buy leaves the counter within the daily cap. -/
theorem step_cap {cfg v a v'} (h : step cfg v a = .ok v') :
    buyOf v.base a = 0 ∨ v'.spent ≤ v.limits.dailyBuy := by
  cases a with
  | swap c now i o s r m =>
      by_cases hi : i = v.base
      · exact .inr (buy_daily h hi).2
      · exact .inl (by simp [buyOf, hi])
  | _ => exact .inl rfl

/-- **Over one UTC day the agent's buys spend at most the daily cap.** Start from a vault on day `d` and run
any actions where every swap is on day `d` and the owner doesn't change the limits. If the run succeeds, the
final counter is what was already spent that day plus what the buys spent, and if anything was bought it is
within `dailyBuy`. -/
theorem run_buys_le_daily (cfg : Config) :
    ∀ (acts : List Action) (v v' : Vault) (d : Nat), v.day = d → sameDay d acts → run cfg v acts = .ok v' →
      v'.spent = v.spent + buys v.base acts ∧ v'.base = v.base ∧ v'.day = d ∧
        v'.limits.dailyBuy = v.limits.dailyBuy ∧ (buys v.base acts = 0 ∨ v'.spent ≤ v.limits.dailyBuy)
  | [], v, v', d, hd, _, h => by
      simp [run, pure, Except.pure] at h; subst h; simp [buys, hd]
  | a :: as, v, v', d, hd, hs, h => by
      simp only [run, bind, Except.bind] at h
      split at h
      · simp at h
      · rename_i v1 h1
        have hnc : ∀ c ag l, a ≠ .configure c ag l := by
          intro c ag l e; subst e; simp [sameDay] at hs
        have hswap : ∀ c now i o s r m, a = .swap c now i o s r m → now / secondsPerDay = d := by
          intro c now i o s r m e; subst e; simp [sameDay] at hs; exact hs.1
        have hrest : sameDay d as := by
          cases a <;> simp_all [sameDay]
        have ⟨hb1, hdaily1⟩ := step_keeps h1 hnc
        have ⟨hd1, hsp1⟩ := step_day h1 hd hswap
        have hcap := step_cap h1
        have ih := run_buys_le_daily cfg as v1 v' d hd1 hrest h
        rw [hb1] at ih
        have ⟨ih1, ih2, ih3, ih4, ih5⟩ := ih
        refine ⟨by rw [ih1, hsp1]; simp [buys]; omega, ih2, ih3, by rw [ih4, hdaily1], ?_⟩
        simp only [buys]
        rcases ih5 with h0 | hle
        · rcases hcap with hz | hle1
          · exact .inl (by omega)
          · exact .inr (by rw [ih1, h0]; simpa using hle1)
        · exact .inr (by rw [← hdaily1]; exact hle)

/-- The headline form: what the agent's buys spend in one day, on top of what was already spent that day, is
at most `dailyBuy`. -/
theorem day_total_le_daily (cfg : Config) (acts : List Action) (v v' : Vault) (d : Nat) (hd : v.day = d)
    (hs : sameDay d acts) (h : run cfg v acts = .ok v') (hpos : 0 < buys v.base acts) :
    v.spent + buys v.base acts ≤ v.limits.dailyBuy := by
  have ⟨he, _, _, _, hc⟩ := run_buys_le_daily cfg acts v v' d hd hs h
  rcases hc with h0 | hle
  · omega
  · omega

end Lumi
