import Kit

/-!
# Day 0 spike: relay

Can a lean-svm program call a program like Jupiter, which takes a long list of accounts, and sign for its own
vault address? This program does only that.

Instruction `0` (relay): `[0, bump, m, (idx, flags) × m, target data…]`.
Accounts: vault (the program address `["lumi", bump]`), target program, then up to `MAX_ACCOUNTS - 2` more.
No account may appear twice. Each `(idx, flags)` pair is one account of the target instruction: `idx` points into
this instruction's accounts, `flags` bit 0 = writable, bit 1 = signer. The vault is the only account the program
can sign for; the runtime refuses any other signer the outer transaction didn't sign.
-/

open LeanSVM LeanSVM.Math LeanSVM.CPI Kit

namespace Spike

/-- The vault's seed tag, "lumi" as a little-endian u32. -/
abbrev tagLumi : UInt32 := 0x696d756c

/-- At most this many accounts in the instruction (the 4 KB stack frame holds their account infos). -/
abbrev MAX_ACCOUNTS : UInt64 := 40
/-- At most this many accounts in the relayed instruction. -/
abbrev MAX_METAS : UInt64 := 64

abbrev errTooMany : UInt64 := Err.custom 1
abbrev errBadIndex : UInt64 := Err.custom 2

/-- Walk the accounts from `cur`: store each one's pointer at `ptrs + 8 i` and its account info at
`infos + 56 i`, for `i` from `i` up to `n`. -/
def fillAccounts (cur ptrs infos i n : UInt64) : SolanaM Unit := do
  if h : n ≤ i then
    return ()
  else
    AccountView.requireNonDup cur
    storeU64 (ptrs + 8 * i) 0 cur
    writeAccountInfo (infos + 56 * i) cur
    let nxt ← AccountView.nextCursor cur
    fillAccounts nxt ptrs infos (i + 1) n
termination_by n.toNat - i.toNat
decreasing_by
  have hlt : i < n := by
    rcases UInt64.lt_or_le i n with h' | h'
    · exact h'
    · exact absurd h' h
  have hn : n.toNat ≤ 2 ^ 64 - 1 := by have := n.toNat_lt; omega
  have hi : i.toNat < n.toNat := UInt64.lt_iff_toNat_lt.mp hlt
  have : (i + 1).toNat = i.toNat + 1 := by
    rw [UInt64.toNat_add]; simp; omega
  omega

/-- Write the `m` account metas of the relayed instruction from the `(idx, flags)` pairs at `pairs`. -/
def fillMetas (pairs ptrs metas n j m : UInt64) : SolanaM Unit := do
  if h : m ≤ j then
    return ()
  else
    let idx ← loadU8 (pairs + 2 * j) 0
    let flags ← loadU8 (pairs + 2 * j) 1
    SolanaM.require (idx.toUInt64 < n) errBadIndex
    let acc ← loadU64 (ptrs + 8 * idx.toUInt64) 0
    let w : UInt8 := if flags &&& 1 == 0 then 0 else 1
    let s : UInt8 := if flags &&& 2 == 0 then 0 else 1
    writeMeta (metas + 16 * j) acc w s
    fillMetas pairs ptrs metas n (j + 1) m
termination_by m.toNat - j.toNat
decreasing_by
  have hlt : j < m := by
    rcases UInt64.lt_or_le j m with h' | h'
    · exact h'
    · exact absurd h' h
  have hm : m.toNat ≤ 2 ^ 64 - 1 := by have := m.toNat_lt; omega
  have hj : j.toNat < m.toNat := UInt64.lt_iff_toNat_lt.mp hlt
  have : (j + 1).toNat = j.toNat + 1 := by
    rw [UInt64.toNat_add]; simp; omega
  omega

/-- Relay: call the target program with the vault signing. -/
@[noinline] def relay (a0 : AccountView) (n : UInt64) (ix : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (n ≥ 2 && n ≤ MAX_ACCOUNTS) errTooMany
  SolanaM.require (ixLen ≥ 3) Err.invalidInstructionData
  let bump ← loadU8 ix 1
  let m := (← loadU8 ix 2).toUInt64
  SolanaM.require (m ≤ MAX_METAS && 3 + 2 * m ≤ ixLen) errTooMany
  -- 40 header + 64·16 metas + 40·56 infos + 40·8 pointers + 8 seed + 32 seeds + 16 signers = 3680 bytes
  let buf ← stackAlloc 3680
  let metas := buf + 40
  let infos := metas + 16 * MAX_METAS
  let ptrs := infos + 56 * MAX_ACCOUNTS
  let seedBuf := ptrs + 8 * MAX_ACCOUNTS
  let seedsArr := seedBuf + 8
  let signers := seedsArr + 32
  fillAccounts a0 ptrs infos 0 n
  fillMetas (ix + 3) ptrs metas n 0 m
  let target ← loadU64 ptrs 8
  storeU32 seedBuf 0 tagLumi
  storeU8 seedBuf 4 bump
  storeU64 seedsArr 0 seedBuf
  storeU64 seedsArr 8 4
  storeU64 seedsArr 16 (seedBuf + 4)
  storeU64 seedsArr 24 1
  storeU64 signers 0 seedsArr
  storeU64 signers 8 2
  let dataOff := 3 + 2 * m
  writeInstruction buf (AccountView.keyPtr target) metas m (ix + dataOff) (ixLen - dataOff)
  let rc ← sysInvokeSignedC buf infos n signers 1
  SolanaM.require (rc == 0) rc

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, _progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len ≥ 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    relay a0 n ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

end Spike
