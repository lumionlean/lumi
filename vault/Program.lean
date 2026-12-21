import Kit

/-!
# The Lumi vault, on chain

The program the model in `Lumi/Model.lean` describes, written in lean-svm's subset of Lean and compiled to
sBPF. Five instructions, chosen by the first byte of the instruction data:

* 0 `open`: `[0, bump, n, _×5, maxBuy u64, dailyBuy u64, maxSellBps u64, agent 32, allowed n×32]`.
  Accounts: owner (S, W), vault state (S, W), authority, base mint, vault's base token account (W),
  base token program.
* 1 `configure`: `[1, n, _×6, maxBuy, dailyBuy, maxSellBps, agent 32, allowed n×32]`.
  Accounts: owner (S), vault state (W).
* 2 `pause`: `[2, paused]`. Accounts: owner (S), vault state (W).
* 3 `withdraw`: `[3, _×7, amount u64]`. Accounts: owner (S), vault state, authority, mint, vault's token
  account (W), destination token account (W), token program.
* 4 `swap`: `[4, m, _×6, minOut u64, (index, flags) × m, Jupiter's instruction data]`.
  Accounts: agent (S), vault state (W), authority, input token account (W), output token account (W),
  base mint, fee token account (W), base token program, Jupiter, then the route's other accounts.
  At most 40 accounts in all, none twice. Each `(index, flags)` pair is one account of Jupiter's instruction:
  `index` points into this instruction's accounts; `flags` bit 0 = writable, bit 1 = signer.

## Accounts

* **Vault state** (432 bytes, owned by this program). The owner creates it in the same transaction as `open`,
  at a fresh keypair that must sign `open`, so nobody else can create or claim an account there first.
* **Authority**: the program address `["lumi", vault state, bump]`. It owns the vault's token accounts and
  signs for them. `open` proves the bump is right with a signed transfer of 0 tokens, and stores the
  authority's address; every later instruction checks the authority against it.

State layout:

    [0] status (0 empty, 1 open)  [1] bump  [2] paused  [3] allowed count  [4] base decimals
    [8..40] owner  [40..72] agent  [72..104] base mint  [104..136] authority
    [136..144] maxBuy  [144..152] dailyBuy  [152..160] maxSellBps  [160..168] day  [168..176] spent
    [176..432] allowed mints, up to 8

## What `swap` checks

Before calling Jupiter: the agent signed; the vault isn't paused; the target is Jupiter; the input and output
are two different token accounts of the vault, of allowed mints, one of them the base; the fee account is a
base token account of the fee owner; and **no other token account of the vault is among the accounts**, so
Jupiter can't touch the rest of the vault.

The limits and the day's count are read before the call. After it: the input fell and the output rose; the
output is at least `minOut`; a buy (input = base) is within `maxBuy` and the day's `dailyBuy`; a sell is within
`maxSellBps` of the position; neither account got a delegate or a close authority. Then the fee goes from the
base side to the fee account, and the day's count is written last. If any check fails
the whole transaction fails, so nothing moves.
-/

open LeanSVM LeanSVM.Math LeanSVM.CPI Kit

namespace Program

/-! ## Settings fixed at build time -/

/-- The fee, in basis points of a swap's base side (0.2%). -/
abbrev FEE_BPS : UInt64 := 20
/-- The cap the fee can never pass: 1% (the model's `capBps`). -/
abbrev CAP_BPS : UInt64 := 100

theorem fee_le_cap : FEE_BPS.toNat ≤ CAP_BPS.toNat := by decide

/-- The wallet that owns the fee token accounts. PLACEHOLDER: set before any deploy. Four little-endian
64-bit words of the address. -/
abbrev FEE_OWNER0 : UInt64 := 0xfefefefefefefefe
abbrev FEE_OWNER1 : UInt64 := 0xfefefefefefefefe
abbrev FEE_OWNER2 : UInt64 := 0xfefefefefefefefe
abbrev FEE_OWNER3 : UInt64 := 0xfefefefefefefefe

/-- Jupiter v6, `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`. The only program `swap` will call. -/
abbrev JUP0 : UInt64 := 0x6ec031f25bd57904
abbrev JUP1 : UInt64 := 0x071568ce6ec574ee
abbrev JUP2 : UInt64 := 0x518ef4a3deb2b1fd
abbrev JUP3 : UInt64 := 0x8f13bc56a2cdb102

/-- Token-2022, `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`. -/
abbrev T22_0 : UInt64 := 0xde8f75eee1f6dd06
abbrev T22_1 : UInt64 := 0xdacd6ce4bc5d4218
abbrev T22_2 : UInt64 := 0x270db9834dfc1ab6
abbrev T22_3 : UInt64 := 0xfc8ba1d828f9bdfe

/-- The authority's seed tag, "lumi" as a little-endian u32. -/
abbrev tagLumi : UInt32 := 0x696d756c

abbrev BPS : UInt64 := 10000
abbrev SECONDS_PER_DAY : UInt64 := 86400
abbrev MAX_ALLOWED : UInt64 := 8
/-- At most this many accounts in a swap (the 4 KB stack frame holds their account infos). -/
abbrev MAX_ACCOUNTS : UInt64 := 40
/-- At most this many accounts in Jupiter's instruction. -/
abbrev MAX_METAS : UInt64 := 64

/-! ## State layout -/

abbrev sStatus : UInt64 := 0
abbrev sBump : UInt64 := 1
abbrev sPaused : UInt64 := 2
abbrev sCount : UInt64 := 3
abbrev sBaseDec : UInt64 := 4
abbrev sOwner : UInt64 := 8
abbrev sAgent : UInt64 := 40
abbrev sBase : UInt64 := 72
abbrev sAuth : UInt64 := 104
abbrev sMaxBuy : UInt64 := 136
abbrev sDailyBuy : UInt64 := 144
abbrev sMaxSell : UInt64 := 152
abbrev sDay : UInt64 := 160
abbrev sSpent : UInt64 := 168
abbrev sAllowed : UInt64 := 176
abbrev sSize : UInt64 := 432

/-! ## Errors (the model's `Failure`, then account errors) -/

abbrev errNotOwner : UInt64 := Err.custom 1
abbrev errNotAgent : UInt64 := Err.custom 2
abbrev errPaused : UInt64 := Err.custom 3
abbrev errSameMint : UInt64 := Err.custom 4
abbrev errNotAllowed : UInt64 := Err.custom 5
abbrev errNoBase : UInt64 := Err.custom 6
abbrev errOverBuyCap : UInt64 := Err.custom 7
abbrev errOverDailyCap : UInt64 := Err.custom 8
abbrev errOverSellCap : UInt64 := Err.custom 9
abbrev errBelowMinOut : UInt64 := Err.custom 10
abbrev errBadLimits : UInt64 := Err.custom 11
abbrev errWrongAccount : UInt64 := Err.custom 12
abbrev errBadTokenAccount : UInt64 := Err.custom 13
abbrev errOtherVaultAccount : UInt64 := Err.custom 14
abbrev errNotJupiter : UInt64 := Err.custom 15
abbrev errTooManyAccounts : UInt64 := Err.custom 16
abbrev errBadIndex : UInt64 := Err.custom 17
abbrev errBadFeeAccount : UInt64 := Err.custom 18
abbrev errBadSwap : UInt64 := Err.custom 19

/-! ## Helpers -/

/-- Is the key at `p` the four little-endian words `w0..w3`? -/
@[noinline] def keyIs (p : Ptr) (w0 w1 w2 w3 : UInt64) : SolanaM Bool := do
  let a ← loadU64 p 0
  let b ← loadU64 p 8
  let c ← loadU64 p 16
  let d ← loadU64 p 24
  return a == w0 && b == w1 && c == w2 && d == w3

/-- The next account in the input, which must not repeat an earlier one. -/
@[inline] def next (acc : AccountView) : SolanaM AccountView := do
  let a ← AccountView.nextCursor acc
  AccountView.requireNonDup a
  return a

/-- The clock's unix time (seconds). -/
@[noinline] def nowUnix : SolanaM UInt64 := do
  let buf ← stackAlloc 40
  let rc ← getClock buf
  SolanaM.require (rc == 0) Err.invalidArgument
  loadU64 buf 32

/-- Is the program at `p` SPL Token or Token-2022? -/
@[noinline] def isTokenProgram (p : Ptr) : SolanaM Bool := do
  if (← keyIs p TOKEN_PROG_W0 TOKEN_PROG_W1 TOKEN_PROG_W2 TOKEN_PROG_W3) then
    return true
  else
    keyIs p T22_0 T22_1 T22_2 T22_3

/-- Is `key` among the `count - i` mints from `list + 32 i`? -/
def inList (list key i count : UInt64) : SolanaM Bool := do
  if h : count ≤ i then
    return false
  else
    if (← pubkeyEq (list + 32 * i) key) then
      return true
    else
      inList list key (i + 1) count
termination_by count.toNat - i.toNat
decreasing_by
  have hlt : i < count := by
    rcases UInt64.lt_or_le i count with h' | h'
    · exact h'
    · exact absurd h' h
  have hi : i.toNat < count.toNat := UInt64.lt_iff_toNat_lt.mp hlt
  have : (i + 1).toNat = i.toNat + 1 := by
    rw [UInt64.toNat_add]; simp; have := count.toNat_lt; omega
  omega

/-- An open vault state owned by this program. -/
@[noinline] def checkState (st : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr st) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen st) == sSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 st sStatus) == 1) Err.uninitializedAccount

/-- The signer `who` is the address stored at `off` in the state. -/
@[noinline] def checkSigner (who st : AccountView) (off err : UInt64) : SolanaM Unit := do
  SolanaM.require (← AccountView.isSigner who) Err.missingRequiredSignature
  SolanaM.require (← pubkeyEq (AccountView.dataPtr st + off) (AccountView.keyPtr who)) err

/-- A token account owned by the vault's authority, of a token program, with no delegate and no close
authority. Returns its mint's address. -/
@[noinline] def checkVaultToken (tok auth : AccountView) : SolanaM Ptr := do
  SolanaM.require (← isTokenProgram (AccountView.ownerPtr tok)) errBadTokenAccount
  SolanaM.require ((← AccountView.dataLen tok) ≥ 165) errBadTokenAccount
  SolanaM.require (← pubkeyEq (AccountView.dataPtr tok + 32) (AccountView.keyPtr auth)) errBadTokenAccount
  SolanaM.require ((← AccountView.readDataU32 tok 72) == 0) errBadTokenAccount
  SolanaM.require ((← AccountView.readDataU32 tok 129) == 0) errBadTokenAccount
  return AccountView.dataPtr tok

/-- Read and check new limits from `ix + 8`: a sell share of at most 100%, 1 to 8 allowed mints, the base
among them (the model's `Limits.valid`). Writes them, with the agent, into the state. -/
@[noinline] def writeLimits (st : AccountView) (ix ixLen count : UInt64) : SolanaM Unit := do
  SolanaM.require (count ≥ 1 && count ≤ MAX_ALLOWED) errBadLimits
  SolanaM.require (ixLen == 64 + 32 * count) Err.invalidInstructionData
  let maxSell ← loadU64 ix 24
  SolanaM.require (maxSell ≤ BPS) errBadLimits
  let d := AccountView.dataPtr st
  SolanaM.require (← inList (ix + 64) (d + sBase) 0 count) errBadLimits
  AccountView.writeDataU64 st sMaxBuy (← loadU64 ix 8)
  AccountView.writeDataU64 st sDailyBuy (← loadU64 ix 16)
  AccountView.writeDataU64 st sMaxSell maxSell
  pubkeyCopy (d + sAgent) (ix + 32)
  zeroWords d sAllowed 32
  copyAllowed d (ix + 64) 0 count
  AccountView.writeDataU8 st sCount count.toUInt8
where
  copyAllowed (d src i count : UInt64) : SolanaM Unit := do
    if h : count ≤ i then
      return ()
    else
      pubkeyCopy (d + sAllowed + 32 * i) (src + 32 * i)
      copyAllowed d src (i + 1) count
  termination_by count.toNat - i.toNat
  decreasing_by
    have hlt : i < count := by
      rcases UInt64.lt_or_le i count with h' | h'
      · exact h'
      · exact absurd h' h
    have hi : i.toNat < count.toNat := UInt64.lt_iff_toNat_lt.mp hlt
    have : (i + 1).toNat = i.toNat + 1 := by
      rw [UInt64.toNat_add]; simp; have := count.toNat_lt; omega
    omega

/-! ## The relay to Jupiter (Day 0's spike) -/

/-- Walk the accounts from `cur`: store each one's pointer at `ptrs + 8 i` and its account info at
`infos + 56 i`, for `i` from `i` up to `n`. -/
def fillAccounts (cur ptrs infos i n : UInt64) : SolanaM Unit := do
  if h : n ≤ i then
    return ()
  else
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
  have hi : i.toNat < n.toNat := UInt64.lt_iff_toNat_lt.mp hlt
  have : (i + 1).toNat = i.toNat + 1 := by
    rw [UInt64.toNat_add]; simp; have := n.toNat_lt; omega
  omega

/-- Write the `m` account metas of Jupiter's instruction from the `(index, flags)` pairs at `pairs`. -/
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
  have hj : j.toNat < m.toNat := UInt64.lt_iff_toNat_lt.mp hlt
  have : (j + 1).toNat = j.toNat + 1 := by
    rw [UInt64.toNat_add]; simp; have := m.toNat_lt; omega
  omega

/-- Call Jupiter (account 8) with Jupiter's instruction, the authority `["lumi", state, bump]` signing.
All `n` accounts go in as account infos. -/
@[noinline] def callJupiter (a0 : AccountView) (n pairs m data dataLen stateKey : UInt64) (bump : UInt8) :
    SolanaM Unit := do
  -- 40 header + 64·16 metas + 40·56 infos + 40·8 pointers + 8 seed + 48 seeds + 16 signers = 3696 bytes
  let buf ← stackAlloc 3696
  let metas := buf + 40
  let infos := metas + 16 * MAX_METAS
  let ptrs := infos + 56 * MAX_ACCOUNTS
  let seedBuf := ptrs + 8 * MAX_ACCOUNTS
  let seedsArr := seedBuf + 8
  let signers := seedsArr + 48
  fillAccounts a0 ptrs infos 0 n
  fillMetas pairs ptrs metas n 0 m
  let jup ← loadU64 ptrs 64
  storeU32 seedBuf 0 tagLumi
  storeU8 seedBuf 4 bump
  storeU64 seedsArr 0 seedBuf
  storeU64 seedsArr 8 4
  storeU64 seedsArr 16 stateKey
  storeU64 seedsArr 24 32
  storeU64 seedsArr 32 (seedBuf + 4)
  storeU64 seedsArr 40 1
  storeU64 signers 0 seedsArr
  storeU64 signers 8 3
  writeInstruction buf (AccountView.keyPtr jup) metas m data dataLen
  let rc ← sysInvokeSignedC buf infos n signers 1
  SolanaM.require (rc == 0) rc

/-- From account `i` on, no account may be a token account of the vault other than the swap's input and
output: the route can't reach the rest of the vault. Every account is also checked not to repeat. -/
def scanRoute (cur auth inKey outKey i n : UInt64) : SolanaM Unit := do
  if h : n ≤ i then
    return ()
  else
    AccountView.requireNonDup cur
    if (← isTokenProgram (AccountView.ownerPtr cur)) then
      if (← AccountView.dataLen cur) ≥ 165 then
        if (← pubkeyEq (AccountView.dataPtr cur + 32) auth) then
          let k := AccountView.keyPtr cur
          SolanaM.require ((← pubkeyEq k inKey) || (← pubkeyEq k outKey)) errOtherVaultAccount
    let nxt ← AccountView.nextCursor cur
    scanRoute nxt auth inKey outKey (i + 1) n
termination_by n.toNat - i.toNat
decreasing_by
  all_goals
    have hlt : i < n := by
      rcases UInt64.lt_or_le i n with h' | h'
      · exact h'
      · exact absurd h' h
    have hi : i.toNat < n.toNat := UInt64.lt_iff_toNat_lt.mp hlt
    have : (i + 1).toNat = i.toNat + 1 := by
      rw [UInt64.toNat_add]; simp; have := n.toNat_lt; omega
    omega

/-! ## Instructions -/

/-- `open`: a new vault for the signing owner. -/
@[noinline] def openVault (a0 : AccountView) (progId ix : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen ≥ 64) Err.invalidInstructionData
  let owner := a0
  let st ← next owner
  let auth ← next st
  let baseMint ← next auth
  let vaultBase ← next baseMint
  let tokProg ← next vaultBase
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  -- the state: a fresh account, created for this program in this transaction, signed by its keypair
  SolanaM.require (← AccountView.isSigner st) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable st) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr st) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen st) == sSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 st sStatus) == 0) Err.accountAlreadyInitialized
  SolanaM.require (← isTokenProgram (AccountView.keyPtr tokProg)) Err.incorrectProgramId
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr baseMint) (AccountView.keyPtr tokProg)) errWrongAccount
  SolanaM.require ((← AccountView.dataLen baseMint) ≥ 82) errWrongAccount
  -- the vault's base account, owned by the authority, of the base mint
  let _ ← checkVaultToken vaultBase auth
  SolanaM.require (← pubkeyEq (AccountView.dataPtr vaultBase) (AccountView.keyPtr baseMint)) errBadTokenAccount
  let bump ← loadU8 ix 1
  let count := (← loadU8 ix 2).toUInt64
  let decimals ← AccountView.readDataU8 baseMint 44
  let d := AccountView.dataPtr st
  zeroWords d 0 (sSize >>> 3)
  pubkeyCopy (d + sBase) (AccountView.keyPtr baseMint)
  writeLimits st ix ixLen count
  -- the authority can sign: a signed transfer of nothing from the base account to itself. The token program
  -- accepts it only if `auth` is the address `["lumi", state, bump]`.
  tokenTransferCheckedSigned tokProg vaultBase baseMint vaultBase auth 0 decimals tagLumi (AccountView.keyPtr st)
    bump
  pubkeyCopy (d + sOwner) (AccountView.keyPtr owner)
  pubkeyCopy (d + sAuth) (AccountView.keyPtr auth)
  AccountView.writeDataU8 st sBump bump
  AccountView.writeDataU8 st sBaseDec decimals
  AccountView.writeDataU8 st sStatus 1

/-- `configure`: the owner sets the agent and the limits. -/
@[noinline] def configure (a0 : AccountView) (progId ix : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen ≥ 64) Err.invalidInstructionData
  let owner := a0
  let st ← next owner
  checkState st progId
  checkSigner owner st sOwner errNotOwner
  writeLimits st ix ixLen (← loadU8 ix 1).toUInt64

/-- `pause`: the owner pauses (1) or unpauses (0) the agent. -/
@[noinline] def pause (a0 : AccountView) (progId ix : Ptr) : SolanaM Unit := do
  let owner := a0
  let st ← next owner
  checkState st progId
  checkSigner owner st sOwner errNotOwner
  let p ← loadU8 ix 1
  AccountView.writeDataU8 st sPaused (if p == 0 then 0 else 1)

/-- `withdraw`: the owner takes `amount` of any token out, paused or not. -/
@[noinline] def withdraw (a0 : AccountView) (progId ix : Ptr) : SolanaM Unit := do
  let owner := a0
  let st ← next owner
  let auth ← next st
  let mint ← next auth
  let vaultTok ← next mint
  let dest ← next vaultTok
  let tokProg ← next dest
  checkState st progId
  checkSigner owner st sOwner errNotOwner
  let d := AccountView.dataPtr st
  SolanaM.require (← pubkeyEq (d + sAuth) (AccountView.keyPtr auth)) errWrongAccount
  SolanaM.require (← isTokenProgram (AccountView.keyPtr tokProg)) Err.incorrectProgramId
  let amount ← loadU64 ix 8
  let decimals ← AccountView.readDataU8 mint 44
  -- the token program checks the vault account is the authority's, of this mint
  tokenTransferCheckedSigned tokProg vaultTok mint dest auth amount decimals tagLumi (AccountView.keyPtr st)
    (← AccountView.readDataU8 st sBump)

/-- The day counter for `today`: the stored count, or 0 on a new day (the model's `spentOn`). -/
@[inline] def spentOn (day spent today : UInt64) : UInt64 := if day == today then spent else 0

/-- The fee on a base amount: `⌊amount × FEE_BPS / 10000⌋` (the model's `fee`). -/
@[inline] def feeOf (amount : UInt64) : SolanaM UInt64 := mulDiv64 amount FEE_BPS BPS

/-- A buy's caps (the model's `buy`): at most `maxBuy`, and the day's total at most `daily`. Returns the day's
new total. -/
@[inline] def settleBuy (spentIn maxBuy daily spent : UInt64) : SolanaM UInt64 := do
  SolanaM.require (spentIn ≤ maxBuy) errOverBuyCap
  SolanaM.require (spent ≤ daily && spentIn ≤ daily - spent) errOverDailyCap
  return spent + spentIn

/-- A sell's cap (the model's `sell`): `spentIn × 10000 ≤ maxSellBps × position`, checked as
`spentIn ≤ ⌊maxSellBps × position / 10000⌋`. -/
@[inline] def settleSell (spentIn maxSell position : UInt64) : SolanaM Unit := do
  let share ← mulDiv64 maxSell position BPS
  SolanaM.require (spentIn ≤ share) errOverSellCap

/-- `swap`: the agent trades through Jupiter, inside the owner's limits. -/
@[noinline] def swap (a0 : AccountView) (n : UInt64) (progId ix : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (n ≥ 9 && n ≤ MAX_ACCOUNTS) errTooManyAccounts
  SolanaM.require (ixLen ≥ 16) Err.invalidInstructionData
  let m := (← loadU8 ix 1).toUInt64
  SolanaM.require (m ≤ MAX_METAS && 16 + 2 * m ≤ ixLen) Err.invalidInstructionData
  let minOut ← loadU64 ix 8
  let agent := a0
  let st ← next agent
  let auth ← next st
  let inTok ← next auth
  let outTok ← next inTok
  let baseMint ← next outTok
  let feeTok ← next baseMint
  let baseProg ← next feeTok
  let jup ← next baseProg
  checkState st progId
  checkSigner agent st sAgent errNotAgent
  SolanaM.require (← AccountView.isWritable st) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 st sPaused) == 0) errPaused
  let d := AccountView.dataPtr st
  SolanaM.require (← pubkeyEq (d + sAuth) (AccountView.keyPtr auth)) errWrongAccount
  SolanaM.require (← keyIs (AccountView.keyPtr jup) JUP0 JUP1 JUP2 JUP3) errNotJupiter
  -- input and output: two different vault token accounts, of allowed mints, one of them the base
  let inMint ← checkVaultToken inTok auth
  let outMint ← checkVaultToken outTok auth
  SolanaM.require (!(← pubkeyEq inMint outMint)) errSameMint
  let count := (← AccountView.readDataU8 st sCount).toUInt64
  SolanaM.require ((← inList (d + sAllowed) inMint 0 count) && (← inList (d + sAllowed) outMint 0 count))
    errNotAllowed
  let isBuy ← pubkeyEq inMint (d + sBase)
  let isSell ← pubkeyEq outMint (d + sBase)
  SolanaM.require (isBuy || isSell) errNoBase
  -- the base mint, its token program, and the fee account: a base account of the fee owner
  SolanaM.require (← pubkeyEq (d + sBase) (AccountView.keyPtr baseMint)) errWrongAccount
  SolanaM.require (← isTokenProgram (AccountView.keyPtr baseProg)) Err.incorrectProgramId
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr feeTok) (AccountView.keyPtr baseProg)) errBadFeeAccount
  SolanaM.require ((← AccountView.dataLen feeTok) ≥ 165) errBadFeeAccount
  SolanaM.require (← pubkeyEq (AccountView.dataPtr feeTok) (d + sBase)) errBadFeeAccount
  SolanaM.require (← keyIs (AccountView.dataPtr feeTok + 32) FEE_OWNER0 FEE_OWNER1 FEE_OWNER2 FEE_OWNER3)
    errBadFeeAccount
  -- the route can't reach the rest of the vault
  scanRoute jup (AccountView.keyPtr auth) (AccountView.keyPtr inTok) (AccountView.keyPtr outTok) 8 n
  -- everything the checks after the call need, read before it: the balances, the limits, today's count
  let in0 ← AccountView.readDataU64 inTok 64
  let out0 ← AccountView.readDataU64 outTok 64
  let maxBuy ← AccountView.readDataU64 st sMaxBuy
  let daily ← AccountView.readDataU64 st sDailyBuy
  let maxSell ← AccountView.readDataU64 st sMaxSell
  let day0 ← AccountView.readDataU64 st sDay
  let spent0 ← AccountView.readDataU64 st sSpent
  let baseDec ← AccountView.readDataU8 st sBaseDec
  let bump ← AccountView.readDataU8 st sBump
  -- Jupiter, with the authority signing
  let pairs := ix + 16
  let dataOff := 16 + 2 * m
  callJupiter a0 n pairs m (ix + dataOff) (ixLen - dataOff) (AccountView.keyPtr st) bump
  -- what Jupiter did
  let _ ← checkVaultToken inTok auth
  let _ ← checkVaultToken outTok auth
  let in1 ← AccountView.readDataU64 inTok 64
  let out1 ← AccountView.readDataU64 outTok 64
  SolanaM.require (in1 ≤ in0 && out0 ≤ out1) errBadSwap
  let spentIn := in0 - in1
  let received := out1 - out0
  SolanaM.require (minOut ≤ received) errBelowMinOut
  let today := (← nowUnix) / SECONDS_PER_DAY
  let spent := spentOn day0 spent0 today
  if isBuy then
    let total ← settleBuy spentIn maxBuy daily spent
    let f ← feeOf spentIn
    if f > 0 then
      tokenTransferCheckedSigned baseProg inTok baseMint feeTok auth f baseDec tagLumi (AccountView.keyPtr st) bump
    AccountView.writeDataU64 st sSpent total
    AccountView.writeDataU64 st sDay today
  else
    settleSell spentIn maxSell in0
    let f ← feeOf received
    if f > 0 then
      tokenTransferCheckedSigned baseProg outTok baseMint feeTok auth f baseDec tagLumi (AccountView.keyPtr st) bump
    AccountView.writeDataU64 st sSpent spent
    AccountView.writeDataU64 st sDay today

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len ≥ 1) Err.invalidInstructionData
  AccountView.requireNonDup a0
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n == 6) Err.notEnoughAccountKeys
    openVault a0 progId ix.ptr ix.len
  else if op == 1 then
    SolanaM.require (n == 2) Err.notEnoughAccountKeys
    configure a0 progId ix.ptr ix.len
  else if op == 2 then
    SolanaM.require (n == 2 && ix.len == 2) Err.notEnoughAccountKeys
    pause a0 progId ix.ptr
  else if op == 3 then
    SolanaM.require (n == 7 && ix.len == 16) Err.notEnoughAccountKeys
    withdraw a0 progId ix.ptr
  else if op == 4 then
    swap a0 n progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

end Program
