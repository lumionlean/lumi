// The Lumi vault in LiteSVM (Agave's runtime, the real SPL Token program, and a stand-in for Jupiter):
//   cargo run --release --bin vault -- ../build/lumi.so ../build/mock.so [steps]
//
// First fixed scenarios and attacks, then a long random run: the owner and the agent (and strangers) act in
// random order, and after every step the program must agree with the model (`Lumi/Model.lean`, mirrored in
// `Model` below): the same success or failure, and on success the same balances, counters and fees.

use {
    litesvm::LiteSVM,
    solana_account::Account,
    solana_address::Address,
    solana_clock::Clock,
    solana_instruction::{account_meta::AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_signer::Signer,
    solana_transaction::Transaction,
};

const TOKEN: Address = solana_address::address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SYSTEM: Address = solana_address::address!("11111111111111111111111111111111");
/// The exchange the vault may call and the fee owner, as built in (env LUMI_EXCHANGE / LUMI_FEE_OWNER for
/// a network build; by default the mainnet build: Jupiter, and the placeholder 0xfe×32).
fn jup() -> Address {
    std::env::var("LUMI_EXCHANGE").ok().map(|s| s.parse().unwrap()).unwrap_or(solana_address::address!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"))
}
fn fee_owner() -> Address {
    std::env::var("LUMI_FEE_OWNER").ok().map(|s| s.parse().unwrap()).unwrap_or(Address::new_from_array([0xfe; 32]))
}
const FEE_BPS: u64 = 20;
const STATE_LEN: usize = 432;
const DAY: i64 = 86400;

// Mints: 0 USDC (the base), 1 BONK, 2 WIF, 3 BAD (never allowed).
const DECIMALS: [u8; 4] = [6, 5, 6, 9];
const N_MINTS: usize = 4;

// ---------- token accounts, written byte by byte ----------

fn mint_data(decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[36..44].copy_from_slice(&(1u64 << 62).to_le_bytes());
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

fn amount_of(svm: &LiteSVM, key: &Address) -> u64 {
    let a = svm.get_account(key).unwrap();
    u64::from_le_bytes(a.data[64..72].try_into().unwrap())
}

// ---------- the model, mirrored ----------

#[derive(Clone, Debug, PartialEq)]
struct Limits {
    max_buy: u64,
    daily_buy: u64,
    max_sell_bps: u64,
    allowed: Vec<usize>,
}

#[derive(Clone, Debug)]
struct Model {
    agent: usize, // index into the wallets
    limits: Limits,
    paused: bool,
    day: u64,
    spent: u64,
    bal: [u64; N_MINTS],
    fees: u64,
}

fn fee(a: u64) -> u64 {
    (a as u128 * FEE_BPS as u128 / 10000) as u64
}

impl Model {
    fn spent_on(&self, now: u64) -> u64 {
        if now / DAY as u64 == self.day { self.spent } else { 0 }
    }

    /// The model's `swap`, given what the stand-in for Jupiter will do.
    fn swap(&self, caller: usize, now: u64, i: usize, o: usize, s: u64, r: u64, min_out: u64) -> Option<Model> {
        if caller != self.agent || self.paused || i == o { return None; }
        if !self.limits.allowed.contains(&i) || !self.limits.allowed.contains(&o) { return None; }
        if min_out > r { return None; }
        let mut v = self.clone();
        let today = self.spent_on(now);
        if i == 0 {
            if s > self.limits.max_buy || today + s > self.limits.daily_buy { return None; }
            let f = fee(s);
            if s + f > self.bal[0] { return None; }
            v.bal[0] -= s + f;
            v.bal[o] += r;
            v.fees += f;
            v.spent = today + s;
        } else if o == 0 {
            if s > self.bal[i] { return None; }
            if (s as u128) * 10000 > self.limits.max_sell_bps as u128 * self.bal[i] as u128 { return None; }
            let f = fee(r);
            v.bal[i] -= s;
            v.bal[0] += r - f;
            v.fees += f;
            v.spent = today;
        } else {
            return None;
        }
        v.day = now / DAY as u64;
        Some(v)
    }
}

// ---------- the world ----------

struct World {
    svm: LiteSVM,
    program: Address,
    payer: Keypair,
    wallets: Vec<Keypair>, // 0 owner, 1 agent, 2 stranger, 3 another agent
    state: Address,
    auth: Address,
    bump: u8,
    mints: Vec<Address>,
    vault_tok: Vec<Address>,
    owner_tok: Vec<Address>,
    pool_tok: Vec<Address>,
    pool_auth: Vec<(Address, u8)>,
    fee_tok: Address,
}

fn err_of(r: &Result<u64, String>) -> String {
    match r { Ok(_) => "ok".into(), Err(e) => e.clone() }
}

impl World {
    fn new(lumi: &str, mock: &str) -> World {
        let mut svm = LiteSVM::new();
        let program = Address::new_unique();
        svm.add_program_from_file(program, lumi).unwrap();
        svm.add_program_from_file(jup(), mock).unwrap();
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000 * 1_000_000_000).unwrap();
        let wallets: Vec<Keypair> = (0..4).map(|_| Keypair::new()).collect();
        for w in &wallets {
            svm.airdrop(&w.pubkey(), 10 * 1_000_000_000).unwrap();
        }
        let state = Address::new_unique();
        let (auth, bump) = Address::find_program_address(&[b"lumi", state.as_ref()], &program);
        let mut mints = vec![];
        let mut vault_tok = vec![];
        let mut owner_tok = vec![];
        let mut pool_tok = vec![];
        let mut pool_auth = vec![];
        for k in 0..N_MINTS {
            let m = Address::new_unique();
            put(&mut svm, &m, &TOKEN, mint_data(DECIMALS[k]));
            let pa = Address::find_program_address(&[b"pool", m.as_ref()], &jup());
            let v = Address::new_unique();
            put(&mut svm, &v, &TOKEN, token_data(&m, &auth, 0));
            let o = Address::new_unique();
            put(&mut svm, &o, &TOKEN, token_data(&m, &wallets[0].pubkey(), 0));
            let p = Address::new_unique();
            put(&mut svm, &p, &TOKEN, token_data(&m, &pa.0, 1u64 << 60));
            mints.push(m);
            vault_tok.push(v);
            owner_tok.push(o);
            pool_tok.push(p);
            pool_auth.push(pa);
        }
        let fee_tok = Address::new_unique();
        put(&mut svm, &fee_tok, &TOKEN, token_data(&mints[0], &fee_owner(), 0));
        let mut c: Clock = svm.get_sysvar();
        c.unix_timestamp = 20000 * DAY + 3600;
        svm.set_sysvar(&c);
        World { svm, program, payer, wallets, state, auth, bump, mints, vault_tok, owner_tok, pool_tok, pool_auth, fee_tok }
    }

    fn now(&self) -> u64 {
        let c: Clock = self.svm.get_sysvar();
        c.unix_timestamp as u64
    }

    fn advance(&mut self, secs: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp += secs;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }

    fn send(&mut self, ixs: Vec<Instruction>, signers: &[usize], extra: &[&Keypair]) -> Result<u64, String> {
        let mut keys: Vec<&Keypair> = vec![&self.payer];
        for &s in signers { keys.push(&self.wallets[s]); }
        keys.extend_from_slice(extra);
        let msg = Message::new(&ixs, Some(&self.payer.pubkey()));
        let tx = Transaction::new(&keys, msg, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        match r {
            Ok(m) => Ok(m.compute_units_consumed),
            Err(e) => Err(format!("{:?}", e.err)),
        }
    }

    fn limits_data(op: u8, head: u8, l: &Limits, agent: &Address, mints: &[Address], bump: Option<u8>) -> Vec<u8> {
        let mut d = vec![0u8; 8];
        d[0] = op;
        match bump {
            Some(b) => { d[1] = b; d[2] = l.allowed.len() as u8; }
            None => { d[1] = l.allowed.len() as u8; }
        }
        let _ = head;
        d.extend_from_slice(&l.max_buy.to_le_bytes());
        d.extend_from_slice(&l.daily_buy.to_le_bytes());
        d.extend_from_slice(&l.max_sell_bps.to_le_bytes());
        d.extend_from_slice(agent.as_ref());
        for &k in &l.allowed { d.extend_from_slice(mints[k].as_ref()); }
        d
    }

    fn open_ixs(&self, owner: usize, agent: usize, l: &Limits, bump: u8, state: &Keypair) -> Vec<Instruction> {
        let lamports = self.svm.minimum_balance_for_rent_exemption(STATE_LEN);
        let mut create = vec![0u8; 4];
        create[0] = 0; // CreateAccount
        create.extend_from_slice(&lamports.to_le_bytes());
        create.extend_from_slice(&(STATE_LEN as u64).to_le_bytes());
        create.extend_from_slice(self.program.as_ref());
        let create = Instruction {
            program_id: SYSTEM,
            accounts: vec![AccountMeta::new(self.wallets[owner].pubkey(), true), AccountMeta::new(state.pubkey(), true)],
            data: create,
        };
        let open = Instruction {
            program_id: self.program,
            accounts: vec![
                AccountMeta::new(self.wallets[owner].pubkey(), true),
                AccountMeta::new(state.pubkey(), true),
                AccountMeta::new_readonly(self.auth, false),
                AccountMeta::new_readonly(self.mints[0], false),
                AccountMeta::new(self.vault_tok[0], false),
                AccountMeta::new_readonly(TOKEN, false),
            ],
            data: Self::limits_data(0, 0, l, &self.wallets[agent].pubkey(), &self.mints, Some(bump)),
        };
        vec![create, open]
    }

    fn configure_ix(&self, caller: usize, agent: &Address, l: &Limits) -> Instruction {
        Instruction {
            program_id: self.program,
            accounts: vec![AccountMeta::new_readonly(self.wallets[caller].pubkey(), true), AccountMeta::new(self.state, false)],
            data: Self::limits_data(1, 0, l, agent, &self.mints, None),
        }
    }

    fn pause_ix(&self, caller: usize, p: bool) -> Instruction {
        Instruction {
            program_id: self.program,
            accounts: vec![AccountMeta::new_readonly(self.wallets[caller].pubkey(), true), AccountMeta::new(self.state, false)],
            data: vec![2, p as u8],
        }
    }

    fn withdraw_ix(&self, caller: usize, k: usize, amount: u64) -> Instruction {
        let mut d = vec![3u8, 0, 0, 0, 0, 0, 0, 0];
        d.extend_from_slice(&amount.to_le_bytes());
        Instruction {
            program_id: self.program,
            accounts: vec![
                AccountMeta::new_readonly(self.wallets[caller].pubkey(), true),
                AccountMeta::new_readonly(self.state, false),
                AccountMeta::new_readonly(self.auth, false),
                AccountMeta::new_readonly(self.mints[k], false),
                AccountMeta::new(self.vault_tok[k], false),
                AccountMeta::new(self.owner_tok[k], false),
                AccountMeta::new_readonly(TOKEN, false),
            ],
            data: d,
        }
    }

    /// A swap of `i` for `o` through the stand-in: it takes `s` and gives `r`.
    fn swap_ix(&self, sw: &Swap) -> Instruction {
        let (i, o) = (sw.i, sw.o);
        let auth = sw.auth.unwrap_or(self.auth);
        let fee_tok = sw.fee_tok.unwrap_or(self.fee_tok);
        let target = sw.target.unwrap_or(jup());
        // the stand-in's accounts, as Jupiter would list them
        let mut route: Vec<(Address, bool, bool)> = vec![
            (auth, false, true),
            (self.vault_tok[i], true, false),
            (self.mints[i], false, false),
            (self.pool_tok[i], true, false),
            (self.pool_tok[o], true, false),
            (self.mints[o], false, false),
            (self.vault_tok[o], true, false),
            (self.pool_auth[o].0, false, false),
            (TOKEN, false, false),
        ];
        if let Some(x) = sw.extra { route.push((x, true, false)); }
        // the vault's own accounts first, then anything else the route names, then padding
        let mut keys: Vec<(Address, bool, bool)> = vec![
            (self.wallets[sw.caller].pubkey(), false, true),
            (self.state, true, false),
            (auth, false, false),
            (self.vault_tok[i], true, false),
            (self.vault_tok[o], true, false),
            (self.mints[0], false, false),
            (fee_tok, true, false),
            (TOKEN, false, false),
            (target, false, false),
        ];
        let mut pairs = vec![];
        for (k, w, s) in &route {
            let idx = match keys.iter().position(|(a, _, _)| a == k) {
                Some(p) => { if *w { keys[p].1 = true; } p }
                None => { keys.push((*k, *w, false)); keys.len() - 1 }
            };
            pairs.push(idx as u8);
            pairs.push((*w as u8) | ((*s as u8) << 1));
        }
        for _ in 0..sw.pad { keys.push((Address::new_unique(), false, false)); }
        let mut d = vec![4u8, route.len() as u8, 0, 0, 0, 0, 0, 0];
        d.extend_from_slice(&sw.min_out.to_le_bytes());
        d.extend_from_slice(&pairs);
        // the stand-in's own instruction data
        d.extend_from_slice(&[sw.mode, self.pool_auth[o].1, 0, 0, 0, 0, 0, 0]);
        d.extend_from_slice(&sw.s.to_le_bytes());
        d.extend_from_slice(&sw.r.to_le_bytes());
        Instruction {
            program_id: self.program,
            accounts: keys.iter().map(|(a, w, s)| AccountMeta { pubkey: *a, is_signer: *s, is_writable: *w }).collect(),
            data: d,
        }
    }

    fn vault_bals(&self) -> [u64; N_MINTS] {
        let mut b = [0u64; N_MINTS];
        for k in 0..N_MINTS { b[k] = amount_of(&self.svm, &self.vault_tok[k]); }
        b
    }

    fn state_u64(&self, off: usize) -> u64 {
        let a = self.svm.get_account(&self.state).unwrap();
        u64::from_le_bytes(a.data[off..off + 8].try_into().unwrap())
    }

    fn fund(&mut self, k: usize, amount: u64) {
        let cur = amount_of(&self.svm, &self.vault_tok[k]);
        let v = self.vault_tok[k];
        put(&mut self.svm, &v, &TOKEN, token_data(&self.mints[k], &self.auth.clone(), cur + amount));
    }
}

#[derive(Clone)]
struct Swap {
    caller: usize,
    i: usize,
    o: usize,
    s: u64,
    r: u64,
    min_out: u64,
    mode: u8,
    extra: Option<Address>,
    auth: Option<Address>,
    fee_tok: Option<Address>,
    target: Option<Address>,
    pad: usize,
}

fn sw(caller: usize, i: usize, o: usize, s: u64, r: u64, min_out: u64) -> Swap {
    Swap { caller, i, o, s, r, min_out, mode: 0, extra: None, auth: None, fee_tok: None, target: None, pad: 0 }
}

fn base_limits() -> Limits {
    Limits { max_buy: 100_000_000, daily_buy: 250_000_000, max_sell_bps: 5000, allowed: vec![0, 1, 2] }
}

/// A world with an open vault: owner 0, agent 1, 1,000 USDC in.
fn opened(lumi: &str, mock: &str) -> (World, Model) {
    let mut w = World::new(lumi, mock);
    let st = Keypair::new();
    w.state = st.pubkey();
    let (auth, bump) = Address::find_program_address(&[b"lumi", w.state.as_ref()], &w.program);
    w.auth = auth;
    w.bump = bump;
    // vault accounts for the new authority
    for k in 0..N_MINTS {
        let v = w.vault_tok[k];
        put(&mut w.svm, &v, &TOKEN, token_data(&w.mints[k], &auth, 0));
    }
    let l = base_limits();
    let ixs = w.open_ixs(0, 1, &l, bump, &st);
    let r = w.send(ixs, &[0], &[&st]);
    assert!(r.is_ok(), "open failed: {r:?}");
    w.fund(0, 1_000_000_000);
    let m = Model {
        agent: 1, limits: l, paused: false, day: 0, spent: 0,
        bal: [1_000_000_000, 0, 0, 0], fees: 0,
    };
    (w, m)
}

struct Tally { pass: u32, fail: u32 }

impl Tally {
    fn check(&mut self, name: &str, ok: bool, info: String) {
        if ok { self.pass += 1; println!("PASS {name}"); } else { self.fail += 1; println!("FAIL {name}: {info}"); }
    }
}

fn custom(r: &Result<u64, String>, code: u32) -> bool {
    matches!(r, Err(e) if e.contains(&format!("Custom({code})")))
}

fn fixed(t: &mut Tally, lumi: &str, mock: &str) {
    // ---- open ----
    {
        let mut w = World::new(lumi, mock);
        let st = Keypair::new();
        let (auth, bump) = Address::find_program_address(&[b"lumi", st.pubkey().as_ref()], &w.program);
        w.state = st.pubkey();
        w.auth = auth;
        let v = w.vault_tok[0];
        put(&mut w.svm, &v, &TOKEN, token_data(&w.mints[0], &auth, 0));
        let ixs = w.open_ixs(0, 1, &base_limits(), bump.wrapping_add(1), &st);
        let r = w.send(ixs, &[0], &[&st]);
        t.check("open with a wrong bump fails", r.is_err(), err_of(&r));
        let mut l = base_limits();
        l.allowed = vec![1, 2];
        let ixs = w.open_ixs(0, 1, &l, bump, &st);
        let r = w.send(ixs, &[0], &[&st]);
        t.check("open without the base allowed fails", custom(&r, 11), err_of(&r));
        let ixs = w.open_ixs(0, 1, &base_limits(), bump, &st);
        let r = w.send(ixs, &[0], &[&st]);
        t.check("open", r.is_ok(), err_of(&r));
        let st2 = Keypair::new();
        let open2 = w.open_ixs(0, 1, &base_limits(), bump, &st2).pop().unwrap();
        let mut open2 = open2;
        open2.accounts[1] = AccountMeta::new(st.pubkey(), true);
        let r = w.send(vec![open2], &[0], &[&st]);
        t.check("open twice fails", r.is_err(), err_of(&r));
    }

    // ---- the devnet faucet: the stand-in mints test tokens whose authority is its pool address ----
    {
        let mut w = World::new(lumi, mock);
        let m = Address::new_unique();
        let (pa, pb) = Address::find_program_address(&[b"pool", m.as_ref()], &jup());
        let mut d = mint_data(6);
        d[0] = 1; // mint authority set
        d[4..36].copy_from_slice(pa.as_ref());
        put(&mut w.svm, &m, &TOKEN, d);
        let dest = Address::new_unique();
        put(&mut w.svm, &dest, &TOKEN, token_data(&m, &w.wallets[2].pubkey(), 0));
        let faucet = |bump: u8, amount: u64| {
            let mut data = vec![3u8, bump, 0, 0, 0, 0, 0, 0];
            data.extend_from_slice(&amount.to_le_bytes());
            data.extend_from_slice(&0u64.to_le_bytes());
            Instruction {
                program_id: jup(),
                accounts: vec![
                    AccountMeta::new_readonly(pa, false),
                    AccountMeta::new(m, false),
                    AccountMeta::new(dest, false),
                    AccountMeta::new_readonly(TOKEN, false),
                ],
                data,
            }
        };
        let r = w.send(vec![faucet(pb, 5_000_000)], &[], &[]);
        t.check("the faucet mints test tokens", r.is_ok() && amount_of(&w.svm, &dest) == 5_000_000, err_of(&r));
        let r = w.send(vec![faucet(pb.wrapping_sub(1), 1)], &[], &[]);
        t.check("the faucet with a wrong bump fails", r.is_err(), err_of(&r));
    }

    // ---- swaps ----
    let (mut w, _) = opened(lumi, mock);
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 100_000_000, 5_000_000, 4_900_000))], &[1], &[]);
    t.check("buy 100 USDC of BONK", r.is_ok() && w.vault_bals()[1] == 5_000_000
        && w.vault_bals()[0] == 1_000_000_000 - 100_000_000 - 200_000
        && amount_of(&w.svm, &w.fee_tok) == 200_000, format!("{} {:?}", err_of(&r), w.vault_bals()));
    if let Ok(cu) = r { println!("     buy used {cu} CU"); }
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 100_000_001, 1, 0))], &[1], &[]);
    t.check("over the per-buy cap", custom(&r, 7), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 100_000_000, 1, 0))], &[1], &[]);
    t.check("second buy of 100", r.is_ok(), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 100_000_000, 1, 0))], &[1], &[]);
    t.check("third buy passes the daily cap of 250", custom(&r, 8), err_of(&r));
    w.advance(DAY);
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 100_000_000, 1, 0))], &[1], &[]);
    t.check("next day the counter starts again", r.is_ok() && w.state_u64(168) == 100_000_000, err_of(&r));
    let half = w.vault_bals()[1] / 2;
    let r = w.send(vec![w.swap_ix(&sw(1, 1, 0, half + 1, 1_000_000, 0))], &[1], &[]);
    t.check("sell over half the position", custom(&r, 9), err_of(&r));
    let before = w.vault_bals();
    let r = w.send(vec![w.swap_ix(&sw(1, 1, 0, half, 1_000_000, 0))], &[1], &[]);
    let after = w.vault_bals();
    t.check("sell half: base grows by what came in less 0.2%",
        r.is_ok() && after[0] == before[0] + 1_000_000 - 2_000 && after[1] == before[1] - half,
        format!("{} {before:?} {after:?}", err_of(&r)));
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 10, 99, 100))], &[1], &[]);
    t.check("less than the agent's minimum", custom(&r, 10), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(2, 0, 1, 10, 10, 0))], &[2], &[]);
    t.check("a stranger can't swap", custom(&r, 2), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(0, 0, 1, 10, 10, 0))], &[0], &[]);
    t.check("the owner can't swap either", custom(&r, 2), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 3, 10, 10, 0))], &[1], &[]);
    t.check("a token not allowed", custom(&r, 5), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(1, 1, 2, 10, 10, 0))], &[1], &[]);
    t.check("token for token, no base", custom(&r, 6), err_of(&r));

    // ---- attacks through the route ----
    let mut s = sw(1, 0, 1, 10, 10, 0);
    s.mode = 1;
    s.extra = Some(w.vault_tok[2]);
    let r = w.send(vec![w.swap_ix(&s)], &[1], &[]);
    t.check("route names another vault account", custom(&r, 14), err_of(&r));
    let mut s = sw(1, 0, 1, 10, 10, 0);
    s.mode = 2;
    let r = w.send(vec![w.swap_ix(&s)], &[1], &[]);
    t.check("route leaves a delegate on the vault", custom(&r, 13), err_of(&r));
    let fake = Address::new_unique();
    w.svm.add_program_from_file(fake, mock).unwrap();
    let mut s = sw(1, 0, 1, 10, 10, 0);
    s.target = Some(fake);
    let r = w.send(vec![w.swap_ix(&s)], &[1], &[]);
    t.check("a program other than Jupiter", custom(&r, 15), err_of(&r));
    let mut s = sw(1, 0, 1, 10, 10, 0);
    s.auth = Some(Address::new_unique());
    let r = w.send(vec![w.swap_ix(&s)], &[1], &[]);
    t.check("a fake authority", custom(&r, 12), err_of(&r));
    let other_fee = Address::new_unique();
    put(&mut w.svm, &other_fee, &TOKEN, token_data(&w.mints[0], &w.wallets[2].pubkey(), 0));
    let mut s = sw(1, 0, 1, 10, 10, 0);
    s.fee_tok = Some(other_fee);
    let r = w.send(vec![w.swap_ix(&s)], &[1], &[]);
    t.check("a fee account of someone else", custom(&r, 18), err_of(&r));
    let mut s = sw(1, 0, 1, 1_000_000, 10, 0);
    s.pad = 40 - 13;
    let ix = w.swap_ix(&s);
    let n = ix.accounts.len();
    let r = w.send(vec![ix], &[1], &[]);
    t.check(&format!("a swap with {n} accounts"), n == 40 && r.is_ok(), err_of(&r));
    let mut s = sw(1, 0, 1, 1_000_000, 10, 0);
    s.pad = 41 - 13;
    let r = w.send(vec![w.swap_ix(&s)], &[1], &[]);
    t.check("41 accounts", custom(&r, 16), err_of(&r));

    // ---- the owner ----
    let r = w.send(vec![w.withdraw_ix(1, 0, 1)], &[1], &[]);
    t.check("the agent can't withdraw", custom(&r, 1), err_of(&r));
    let r = w.send(vec![w.pause_ix(1, false)], &[1], &[]);
    t.check("the agent can't unpause", custom(&r, 1), err_of(&r));
    let ag = w.wallets[1].pubkey();
    let mut big = base_limits();
    big.max_buy = u64::MAX;
    let r = w.send(vec![w.configure_ix(1, &ag, &big)], &[1], &[]);
    t.check("the agent can't raise its limits", custom(&r, 1), err_of(&r));
    let r = w.send(vec![w.pause_ix(0, true)], &[0], &[]);
    t.check("the owner pauses", r.is_ok(), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 10, 10, 0))], &[1], &[]);
    t.check("paused: no swap", custom(&r, 3), err_of(&r));
    let all = w.vault_bals()[0];
    let r = w.send(vec![w.withdraw_ix(0, 0, all)], &[0], &[]);
    t.check("paused: the owner withdraws everything", r.is_ok() && w.vault_bals()[0] == 0
        && amount_of(&w.svm, &w.owner_tok[0]) == all, err_of(&r));
    let r = w.send(vec![w.pause_ix(0, false)], &[0], &[]);
    t.check("the owner unpauses", r.is_ok(), err_of(&r));
    w.fund(0, 50_000_000);
    let new_agent = w.wallets[3].pubkey();
    let r = w.send(vec![w.configure_ix(0, &new_agent, &base_limits())], &[0], &[]);
    t.check("the owner replaces the agent", r.is_ok(), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(1, 0, 1, 10, 10, 0))], &[1], &[]);
    t.check("the old agent is refused", custom(&r, 2), err_of(&r));
    let r = w.send(vec![w.swap_ix(&sw(3, 0, 1, 10, 10, 0))], &[3], &[]);
    t.check("the new agent can swap", r.is_ok(), err_of(&r));
    let mut l = base_limits();
    l.max_sell_bps = 10001;
    let r = w.send(vec![w.configure_ix(0, &new_agent, &l)], &[0], &[]);
    t.check("a sell share over 100% is refused", custom(&r, 11), err_of(&r));
}

// ---------- the random run ----------

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 { self.next() % n }
}

fn random_run(t: &mut Tally, lumi: &str, mock: &str, steps: usize, seed: u64) {
    let (mut w, mut m) = opened(lumi, mock);
    let mut rng = Rng(seed);
    let mut agree = 0u32;
    let mut oks = 0u32;
    let mut swaps_ok = 0u32;
    let mut buys_ok = 0u32;
    for step in 0..steps {
        let k = rng.below(100);
        let now = w.now();
        let (r, expect): (Result<u64, String>, Option<Model>) = if k < 60 {
            // a swap, usually by the agent
            let caller = if rng.below(10) < 8 { m.agent } else { rng.below(4) as usize };
            let i = rng.below(N_MINTS as u64) as usize;
            let o = if rng.below(4) == 0 { rng.below(N_MINTS as u64) as usize } else if i == 0 { 1 + rng.below(3) as usize } else { 0 };
            let bal = m.bal[i].max(1);
            let s = match rng.below(4) { 0 => rng.below(bal + 1), 1 => rng.below(bal / 2 + 1), 2 => rng.below(m.limits.max_buy.max(1) + 1), _ => rng.below(1000) };
            let r_out = rng.below(50_000_000);
            let min_out = if rng.below(5) == 0 { r_out + rng.below(10) } else { rng.below(r_out + 1) };
            let ix = w.swap_ix(&sw(caller, i, o, s, r_out, min_out));
            let r = w.send(vec![ix], &[caller], &[]);
            if r.is_ok() { swaps_ok += 1; if i == 0 { buys_ok += 1; } }
            (r, m.swap(caller, now, i, o, s, r_out, min_out))
        } else if k < 70 {
            let amount = rng.below(500_000_000);
            let key = rng.below(N_MINTS as u64) as usize;
            w.fund(key, amount);
            m.bal[key] += amount;
            (Ok(0), Some(m.clone()))
        } else if k < 78 {
            let caller = if rng.below(4) == 0 { 1 } else { 0 };
            let key = rng.below(N_MINTS as u64) as usize;
            let amount = rng.below(m.bal[key] + 2);
            let ix = w.withdraw_ix(caller, key, amount);
            let exp = if caller == 0 && amount <= m.bal[key] {
                let mut v = m.clone(); v.bal[key] -= amount; Some(v)
            } else { None };
            (w.send(vec![ix], &[caller], &[]), exp)
        } else if k < 84 {
            let caller = if rng.below(4) == 0 { 1 } else { 0 };
            let p = rng.below(3) == 0;
            let exp = if caller == 0 { let mut v = m.clone(); v.paused = p; Some(v) } else { None };
            (w.send(vec![w.pause_ix(caller, p)], &[caller], &[]), exp)
        } else if k < 90 {
            let caller = if rng.below(4) == 0 { 1 } else { 0 };
            let agent = if rng.below(3) == 0 { 3 } else { 1 };
            let mut allowed = vec![];
            for x in 0..N_MINTS { if rng.below(3) != 0 { allowed.push(x); } }
            if allowed.is_empty() { allowed.push(1); }
            let l = Limits {
                max_buy: rng.below(300_000_000), daily_buy: rng.below(600_000_000),
                max_sell_bps: rng.below(11000), allowed,
            };
            let valid = l.max_sell_bps <= 10000 && l.allowed.contains(&0);
            let exp = if caller == 0 && valid {
                let mut v = m.clone(); v.agent = agent; v.limits = l.clone(); Some(v)
            } else { None };
            let ag = w.wallets[agent].pubkey();
            (w.send(vec![w.configure_ix(caller, &ag, &l)], &[caller], &[]), exp)
        } else {
            let secs = [600, 3600, DAY / 2, DAY, 2 * DAY][rng.below(5) as usize];
            w.advance(secs);
            (Ok(0), Some(m.clone()))
        };
        let same = match (&r, &expect) {
            (Ok(_), Some(v)) => {
                let b = w.vault_bals();
                let fees = amount_of(&w.svm, &w.fee_tok);
                let ok = b == v.bal && fees == v.fees && w.state_u64(168) == v.spent && w.state_u64(160) == v.day;
                if ok { m = v.clone(); }
                ok
            }
            (Err(_), None) => true,
            _ => false,
        };
        if same { agree += 1; if r.is_ok() { oks += 1; } } else {
            t.check(&format!("random step {step}"), false, format!("program {} model {}", err_of(&r), expect.is_some()));
            return;
        }
    }
    t.check(&format!("random run, seed {seed}: {agree} steps agree with the model ({oks} succeeded, {swaps_ok} swaps of which {buys_ok} buys)"), true, String::new());
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let lumi = args.get(1).cloned().unwrap_or("../build/lumi.so".into());
    let mock = args.get(2).cloned().unwrap_or("../build/mock.so".into());
    let steps: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(2000);
    let mut t = Tally { pass: 0, fail: 0 };
    fixed(&mut t, &lumi, &mock);
    for seed in [0x9e3779b97f4a7c15u64, 0x2545f4914f6cdd1d, 0xd1b54a32d192ed03] {
        random_run(&mut t, &lumi, &mock, steps, seed);
    }
    println!("{} passed, {} failed", t.pass, t.fail);
    if t.fail > 0 { std::process::exit(1); }
}
