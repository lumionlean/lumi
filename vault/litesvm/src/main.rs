// Day 0 spike in LiteSVM (Agave's runtime with the real SPL Token program):
//   cargo run --release -- ../build/spike.so
// The vault relays a TransferChecked to SPL Token and signs for itself, first with 4 accounts,
// then with 40 accounts in the instruction and 40 in the relayed one, as a wide Jupiter route would need.

use {
    litesvm::LiteSVM,
    solana_account::Account,
    solana_address::Address,
    solana_instruction::{account_meta::AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_signer::Signer,
    solana_transaction::Transaction,
};

const TOKEN: Address = solana_address::address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

fn mint_data(decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[36..44].copy_from_slice(&(1u64 << 60).to_le_bytes());
    d[44] = decimals;
    d[45] = 1;
    d
}

fn token_data(mint: &Address, owner: &Address, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    d
}

fn put(svm: &mut LiteSVM, key: &Address, owner: &Address, data: Vec<u8>) {
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(*key, Account { lamports, data, owner: *owner, executable: false, rent_epoch: 0 })
        .unwrap();
}

fn balance(svm: &LiteSVM, key: &Address) -> u64 {
    let a = svm.get_account(key).unwrap();
    u64::from_le_bytes(a.data[64..72].try_into().unwrap())
}

struct Ctx {
    svm: LiteSVM,
    program: Address,
    payer: Keypair,
    vault: Address,
    bump: u8,
    mint: Address,
    vault_tok: Address,
    dest_tok: Address,
}

fn setup(so: &str) -> Ctx {
    let mut svm = LiteSVM::new();
    let program = Address::new_unique();
    svm.add_program_from_file(program, so).unwrap();
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    let (vault, bump) = Address::find_program_address(&[b"lumi"], &program);
    let mint = Address::new_unique();
    put(&mut svm, &mint, &TOKEN, mint_data(6));
    let vault_tok = Address::new_unique();
    put(&mut svm, &vault_tok, &TOKEN, token_data(&mint, &vault, 1_000_000));
    let dest_tok = Address::new_unique();
    put(&mut svm, &dest_tok, &TOKEN, token_data(&mint, &Address::new_unique(), 0));
    Ctx { svm, program, payer, vault, bump, mint, vault_tok, dest_tok }
}

/// Relay instruction: accounts = [vault, target, rest…]; pairs index into them.
fn relay_ix(c: &Ctx, bump: u8, rest: &[AccountMeta], pairs: &[(u8, u8)], data: &[u8]) -> Instruction {
    let mut accounts = vec![AccountMeta::new_readonly(c.vault, false), AccountMeta::new_readonly(TOKEN, false)];
    accounts.extend_from_slice(rest);
    let mut d = vec![0u8, bump, pairs.len() as u8];
    for &(i, f) in pairs {
        d.push(i);
        d.push(f);
    }
    d.extend_from_slice(data);
    Instruction { program_id: c.program, accounts, data: d }
}

fn transfer_checked(amount: u64, decimals: u8) -> Vec<u8> {
    let mut d = vec![12u8];
    d.extend_from_slice(&amount.to_le_bytes());
    d.push(decimals);
    d
}

fn send(c: &mut Ctx, ix: Instruction, extra: &[&Keypair]) -> Result<u64, String> {
    let mut signers: Vec<&Keypair> = vec![&c.payer];
    signers.extend_from_slice(extra);
    let msg = Message::new(&[ix], Some(&c.payer.pubkey()));
    let tx = Transaction::new(&signers, msg, c.svm.latest_blockhash());
    let r = c.svm.send_transaction(tx);
    c.svm.expire_blockhash();
    match r {
        Ok(m) => Ok(m.compute_units_consumed),
        Err(e) => Err(format!("{:?} {:?}", e.err, e.meta.logs.iter().rev().take(2).collect::<Vec<_>>())),
    }
}

fn main() {
    let so = std::env::args().nth(1).unwrap_or("../build/spike.so".into());
    let mut pass = 0;
    let mut fail = 0;
    let mut check = |name: &str, ok: bool, info: String| {
        println!("{} {name} {info}", if ok { "PASS" } else { "FAIL" });
        if ok { pass += 1 } else { fail += 1 }
    };

    // 1. narrow: 4 metas, vault signs
    let mut c = setup(&so);
    let rest = vec![
        AccountMeta::new(c.vault_tok, false),
        AccountMeta::new_readonly(c.mint, false),
        AccountMeta::new(c.dest_tok, false),
    ];
    // indices: 0 vault, 1 token program, 2 vault_tok, 3 mint, 4 dest_tok
    let pairs = [(2, 1), (3, 0), (4, 1), (0, 2)];
    let ix = relay_ix(&c, c.bump, &rest, &pairs, &transfer_checked(250_000, 6));
    let r = send(&mut c, ix, &[]);
    let moved = balance(&c.svm, &c.dest_tok);
    check("narrow relay, vault signs", r.is_ok() && moved == 250_000, format!("{r:?} dest={moved}"));

    // 2. wide: 40 accounts in the instruction, 40 metas in the relayed TransferChecked
    let mut wide = rest.clone();
    for _ in 0..35 {
        wide.push(AccountMeta::new_readonly(Address::new_unique(), false));
    }
    let mut wpairs: Vec<(u8, u8)> = pairs.to_vec();
    for i in 5..40u8 {
        wpairs.push((i, 0));
    }
    wpairs.push((4, 1)); // an account repeated in the relayed list, as Jupiter routes do
    let ix = relay_ix(&c, c.bump, &wide, &wpairs, &transfer_checked(100_000, 6));
    let n = ix.accounts.len();
    let r = send(&mut c, ix, &[]);
    let moved = balance(&c.svm, &c.dest_tok);
    check(
        &format!("wide relay, {n} accounts, {} metas", wpairs.len()),
        r.is_ok() && moved == 350_000,
        format!("{r:?} dest={moved}"),
    );

    // 3. wrong bump: the vault can't sign
    let ix = relay_ix(&c, c.bump.wrapping_sub(1), &rest, &pairs, &transfer_checked(1, 6));
    let r = send(&mut c, ix, &[]);
    check("wrong bump refused", r.as_ref().is_err_and(|e| e.contains("InstructionError")), format!("{r:?}"));

    // 4. signer flag on an account nobody signed for
    let mut bad = pairs.to_vec();
    bad[0] = (2, 3); // vault_tok writable + signer
    let ix = relay_ix(&c, c.bump, &rest, &bad, &transfer_checked(1, 6));
    let r = send(&mut c, ix, &[]);
    check("unsigned signer refused", r.as_ref().is_err_and(|e| e.contains("InstructionError")), format!("{r:?}"));

    // 5. 41 accounts: over the limit
    let mut over = wide.clone();
    over.push(AccountMeta::new_readonly(Address::new_unique(), false));
    let ix = relay_ix(&c, c.bump, &over, &pairs, &transfer_checked(1, 6));
    let r = send(&mut c, ix, &[]);
    check("41 accounts refused", r.as_ref().is_err_and(|e| e.contains("Custom(1)")), format!("{r:?}"));

    // 6. index out of range
    let mut oob = pairs.to_vec();
    oob[1] = (9, 0);
    let ix = relay_ix(&c, c.bump, &rest, &oob, &transfer_checked(1, 6));
    let r = send(&mut c, ix, &[]);
    check("bad index refused", r.as_ref().is_err_and(|e| e.contains("Custom(2)")), format!("{r:?}"));

    let _ = (&c.program, &c.mint);
    println!("{pass} passed, {fail} failed");
    if fail > 0 {
        std::process::exit(1);
    }
}
