import Kit

/-!
# A stand-in for Jupiter, for tests only

LiteSVM has no Jupiter, so the tests load this program at Jupiter's address. It swaps against a pool at a
price the test chooses, and can also misbehave, to show the vault catches it.

`[mode, poolBump, _×6, amountIn u64, amountOut u64]` (24 bytes).
Accounts: user authority (S), user input (W), input mint, pool input (W), pool output (W), output mint,
user output (W), pool authority `["pool", output mint]`, token program, then one more account for mode 1.

* mode 0: take `amountIn` from the user, give `amountOut` from the pool.
* mode 1: also take `amountIn` from the extra account, another of the user's token accounts.
* mode 2: swap, then approve the pool authority as a delegate on the user's input account.
* mode 3 (devnet faucet): mint `amountIn` test tokens. Accounts: pool authority `["pool", mint]` (the mint's
  authority), mint (W), destination token account (W), token program.

On devnet this program stands in for Jupiter with test tokens whose mint authority is its pool address, so
anyone can get test tokens and the pools can be filled. Never for real tokens: it pays whatever price it is
told.
-/

open LeanSVM LeanSVM.CPI Kit

namespace Mock

/-- "pool" as a little-endian u32. -/
abbrev tagPool : UInt32 := 0x6c6f6f70

/-- SPL Token `Approve` (opcode 4): `[source (W), delegate, owner (S)]`, signed by the caller's signer. -/
@[noinline] def approve (tokProg src delegate owner : AccountView) (amount : UInt64) : SolanaM Unit := do
  let buf ← stackAlloc 272
  let metas := buf + 40
  let infos := buf + 88
  let data := buf + 256
  storeU8 data 0 4
  storeU64 data 1 amount
  writeMeta metas src 1 0
  writeMeta (metas + 16) delegate 0 0
  writeMeta (metas + 32) owner 0 1
  writeAccountInfo infos src
  writeAccountInfo (infos + 56) delegate
  writeAccountInfo (infos + 112) owner
  writeInstruction buf (AccountView.keyPtr tokProg) metas 3 data 9
  let rc ← sysInvokeSignedC buf infos 3 0 0
  SolanaM.require (rc == 0) rc

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, _progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len == 24) Err.invalidInstructionData
  let mode ← loadU8 ix.ptr 0
  if mode == 3 then
    SolanaM.require (n ≥ 4) Err.notEnoughAccountKeys
    let mint ← AccountView.nextCursor a0
    let dest ← AccountView.nextCursor mint
    let tokProg ← AccountView.nextCursor dest
    let bump ← loadU8 ix.ptr 1
    let amount ← loadU64 ix.ptr 8
    tokenMintToSigned tokProg mint dest a0 amount tagPool (AccountView.keyPtr mint) bump
  else
  SolanaM.require (n ≥ 9) Err.notEnoughAccountKeys
  let user := a0
  let userIn ← AccountView.nextCursor user
  let inMint ← AccountView.nextCursor userIn
  let poolIn ← AccountView.nextCursor inMint
  let poolOut ← AccountView.nextCursor poolIn
  let outMint ← AccountView.nextCursor poolOut
  let userOut ← AccountView.nextCursor outMint
  let poolAuth ← AccountView.nextCursor userOut
  let tokProg ← AccountView.nextCursor poolAuth
  let bump ← loadU8 ix.ptr 1
  let amountIn ← loadU64 ix.ptr 8
  let amountOut ← loadU64 ix.ptr 16
  let inDec ← AccountView.readDataU8 inMint 44
  let outDec ← AccountView.readDataU8 outMint 44
  tokenTransferChecked tokProg userIn inMint poolIn user amountIn inDec
  tokenTransferCheckedSigned tokProg poolOut outMint userOut poolAuth amountOut outDec tagPool
    (AccountView.keyPtr outMint) bump
  if mode == 1 then
    SolanaM.require (n ≥ 10) Err.notEnoughAccountKeys
    let extra ← AccountView.nextCursor tokProg
    tokenTransferChecked tokProg extra inMint poolIn user amountIn inDec
  else if mode == 2 then
    approve tokProg userIn poolAuth user amountIn

end Mock
