import Lumi
import Link.Model
open Lumi
-- Every promise must rest on Lean's three standard axioms only (no `sorry`, no extra axioms).
#print axioms withdraw_ok
#print axioms owner_can_withdraw
#print axioms configure_ok
#print axioms setPaused_ok
#print axioms owner_can_pause
#print axioms swap_ok
#print axioms paused_no_swap
#print axioms swap_out_allowed
#print axioms buy_le_maxBuy
#print axioms buy_daily
#print axioms sell_le_share
#print axioms swap_other_mints
#print axioms swap_keeps_control
#print axioms buy_fee
#print axioms sell_fee
#print axioms run_buys_le_daily
#print axioms day_total_le_daily
-- The program itself (Link/): what its instructions do, tied to the model.
#print axioms Link.pause_owner_only
#print axioms Link.configure_owner_only
#print axioms Link.withdraw_owner_only
#print axioms Link.mulDiv64_exact
#print axioms Link.settleBuy_ok
#print axioms Link.settleBuy_of
#print axioms Link.settleSell_ok
#print axioms Link.swap_ok
#print axioms Link.swap_buy_in_model
#print axioms Link.swap_sell_in_model
