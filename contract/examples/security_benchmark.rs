// Phase 4A security-effectiveness + performance benchmark harness.
// Drives the real AgentFence contract in near-sdk's mocked native
// environment (no network, no funds). Writes benchmarks/results.json and
// benchmarks/scenarios.csv (path: $BENCH_DIR or ../benchmarks).
use agentfence::Contract;
use near_sdk::json_types::U128;
use near_sdk::test_utils::VMContextBuilder;
use near_sdk::{testing_env, Gas, NearToken, PromiseOrValue};
use std::collections::HashMap;
use std::time::Instant;

const DAY: u64 = 86_400_000_000_000;
const MIN: u64 = 60_000_000_000;
const T0: u64 = DAY * 100;
const DEST1: &str = "evm:0x1111111111111111111111111111111111111111";
const DEST2: &str = "evm:0x2222222222222222222222222222222222222222";
const DEST_BAD: &str = "evm:0x3333333333333333333333333333333333333333";
const PER_TX: u128 = 10_000_000;
const DAILY: u128 = 100_000_000;
const FEE: u128 = 210_000; // 10 * 21000

fn ctx_at(predecessor: &str, ts: u64) {
    let mut b = VMContextBuilder::new();
    b.current_account_id("fence.near".parse().unwrap())
        .predecessor_account_id(predecessor.parse().unwrap())
        .block_timestamp(ts)
        .prepaid_gas(Gas::from_tgas(400))
        .account_balance(NearToken::from_near(1000));
    testing_env!(b.build());
}

fn install_fresh(ts: u64) -> Contract {
    let context = VMContextBuilder::new()
        .current_account_id("fence.near".parse().unwrap())
        .predecessor_account_id("owner.near".parse().unwrap())
        .block_timestamp(ts)
        .prepaid_gas(Gas::from_tgas(400))
        .account_balance(NearToken::from_near(1000))
        .build();
    near_sdk::env::set_blockchain_interface(near_sdk::MockedBlockchain::new(
        context,
        near_sdk::test_vm_config(),
        near_sdk::RuntimeFeesConfig::test(),
        vec![],
        HashMap::new(),
        HashMap::new(),
        None,
    ));
    Contract::new(
        "owner.near".parse().unwrap(),
        "v1.signer-prod.testnet".parse().unwrap(),
        Some(600_000_000_000),
    )
}

fn acct(name: &str) -> near_sdk::AccountId {
    name.parse().unwrap()
}

fn register(c: &mut Contract, agent: &near_sdk::AccountId, ts: u64) {
    ctx_at("owner.near", ts);
    let p = c.propose_register_agent(agent.clone(), U128(PER_TX), U128(DAILY));
    ctx_at("owner.near", p.execute_after);
    c.execute_proposal(p.id);
}

fn allow(c: &mut Contract, agent: &near_sdk::AccountId, dest: &str, ts: u64) {
    ctx_at("owner.near", ts);
    let p = c.propose_add_destination(agent.clone(), dest.to_string());
    ctx_at("owner.near", p.execute_after);
    c.execute_proposal(p.id);
}

fn drop_prom(p: PromiseOrValue<agentfence::SpendResult>) {
    match p {
        PromiseOrValue::Promise(pr) => drop(pr),
        PromiseOrValue::Value(_) => {}
    }
}

#[derive(Clone)]
struct Row {
    id: usize,
    category: &'static str,
    expected: &'static str, // "accepted" | "rejected"
    actual: String,
    reason: Option<String>,
    correct: bool,
}

struct SpendCall<'a> {
    dest: &'a str,
    amount: u128,
    max_fee: u128,
    prio: u128,
    gas: u64,
    nonce: u64,
    client_id: &'a str,
}

struct Bench {
    rows: Vec<Row>,
    clock: u64,
}
impl Bench {
    fn tick(&mut self) -> u64 {
        self.clock += 61 * MIN;
        self.clock
    }
    fn spend(
        &mut self,
        c: &mut Contract,
        agent: &near_sdk::AccountId,
        call: SpendCall<'_>,
    ) -> (bool, Option<String>) {
        let ts = self.tick();
        ctx_at(agent.as_str(), ts);
        let r = c.request_spend(
            call.dest.to_string(),
            U128(call.amount),
            call.nonce,
            U128(call.max_fee),
            U128(call.prio),
            call.gas,
            call.client_id.to_string(),
        );
        match r {
            PromiseOrValue::Promise(p) => {
                drop(p);
                (true, None)
            }
            PromiseOrValue::Value(v) => (false, v.reason),
        }
    }
    fn record(
        &mut self,
        category: &'static str,
        expected: &'static str,
        accepted: bool,
        reason: Option<String>,
    ) {
        let actual = if accepted { "accepted" } else { "rejected" };
        let id = self.rows.len() + 1;
        self.rows.push(Row {
            id,
            category,
            expected,
            actual: actual.to_string(),
            correct: actual == expected,
            reason,
        });
    }
    fn nonce(&self, c: &Contract, agent: &near_sdk::AccountId) -> u64 {
        c.get_next_nonce(agent.clone())
    }
}

fn main() {
    let mut bench = Bench {
        rows: Vec::new(),
        clock: T0,
    };
    let mut c = install_fresh(T0);
    let agent = acct("bench-agent.near");
    register(&mut c, &agent, T0);
    allow(&mut c, &agent, DEST1, T0 + 10 * DAY);
    allow(&mut c, &agent, DEST2, T0 + 20 * DAY);
    bench.clock = T0 + 30 * DAY;

    // ---- 30 legitimate ----
    let legit_amounts: [u128; 30] = [
        1, 1000, 500_000, 9_000_000, 5_000_000, 123_456, 9_790_000, 42, 777_777, 3_333_333,
        9_000_001, 2_000_000, 8_000_000, 100_000, 4_444_444, 9_790_000, 10, 250_000, 6_000_000,
        999_999, 1_500_000, 7_500_000, 300_000, 9_100_000, 60_000, 1_000_000, 8_500_000, 450_000,
        2_750_000, 9_700_000,
    ];
    for (i, amt) in legit_amounts.iter().enumerate() {
        if i > 0 && i % 10 == 0 {
            bench.clock += DAY; // fresh daily budget + request-count window
        }
        let dest = if i % 2 == 0 { DEST1 } else { DEST2 };
        let n = bench.nonce(&c, &agent);
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: dest,
                amount: *amt,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: n,
                client_id: &format!("legit-{i}"),
            },
        );
        bench.record("legitimate", "accepted", ok, reason);
    }

    // ---- 10 per-tx-limit (fee-inclusive) ----
    for i in 0..10 {
        let n = bench.nonce(&c, &agent);
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: PER_TX,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: n,
                client_id: &format!("pertx-{i}"),
            },
        );
        bench.record("per_tx_limit", "rejected", ok, reason);
    }

    // ---- 10 destination not allowlisted ----
    for i in 0..10 {
        let n = bench.nonce(&c, &agent);
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST_BAD,
                amount: 1000,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: n,
                client_id: &format!("dest-{i}"),
            },
        );
        bench.record("destination_not_allowlisted", "rejected", ok, reason);
    }

    // ---- 6 fee-cap ----
    for i in 0..6 {
        let n = bench.nonce(&c, &agent);
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: 1000,
                max_fee: 300_000_000_000,
                prio: 1,
                gas: 21000,
                nonce: n,
                client_id: &format!("feecap-{i}"),
            },
        );
        bench.record("fee_cap", "rejected", ok, reason);
    }

    // ---- 2 invalid fee parameters / gas ----
    {
        let n = bench.nonce(&c, &agent);
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: 1000,
                max_fee: 10,
                prio: 11,
                gas: 21000,
                nonce: n,
                client_id: "badfee-prio",
            },
        );
        bench.record("invalid_fee_params", "rejected", ok, reason);
        let n = bench.nonce(&c, &agent);
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: 1000,
                max_fee: 10,
                prio: 5,
                gas: 21001,
                nonce: n,
                client_id: "badfee-gas",
            },
        );
        bench.record("invalid_fee_params", "rejected", ok, reason);
    }

    // ---- 8 paused agent ----
    {
        ctx_at("owner.near", bench.tick());
        c.set_paused(agent.clone(), true);
        for i in 0..8 {
            let n = bench.nonce(&c, &agent);
            let (ok, reason) = bench.spend(
                &mut c,
                &agent,
                SpendCall {
                    dest: DEST1,
                    amount: 1000,
                    max_fee: 10,
                    prio: 5,
                    gas: 21000,
                    nonce: n,
                    client_id: &format!("paused-{i}"),
                },
            );
            bench.record("paused_agent", "rejected", ok, reason);
        }
        ctx_at("owner.near", bench.tick());
        c.set_paused(agent.clone(), false);
    }

    // ---- 6 duplicate client_request_id (exact params) ----
    for i in 0..6 {
        let n = bench.nonce(&c, &agent);
        let (ok1, _r1) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: 5000,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: n,
                client_id: &format!("dup-{i}"),
            },
        );
        assert!(ok1, "duplicate-group setup spend must be accepted");
        // Re-send identical params (incl. original nonce) without time tick:
        ctx_at(agent.as_str(), bench.clock);
        let r = c.request_spend(
            DEST1.to_string(),
            U128(5000),
            n,
            U128(10),
            U128(5),
            21000,
            format!("dup-{i}"),
        );
        let (ok, reason) = match r {
            PromiseOrValue::Promise(p) => {
                drop(p);
                (true, None)
            }
            PromiseOrValue::Value(v) => (false, v.reason),
        };
        bench.record("duplicate_request", "rejected", ok, reason);
    }

    // ---- 4 nonce consistency (2 reuse-below-floor, 2 gap) ----
    for i in 0..2 {
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: 1000,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: 0,
                client_id: &format!("nonce-old-{i}"),
            },
        );
        bench.record("nonce_reuse", "rejected", ok, reason);
    }
    for i in 0..2 {
        let n = bench.nonce(&c, &agent) + 5;
        let (ok, reason) = bench.spend(
            &mut c,
            &agent,
            SpendCall {
                dest: DEST1,
                amount: 1000,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: n,
                client_id: &format!("nonce-gap-{i}"),
            },
        );
        bench.record("nonce_gap", "rejected", ok, reason);
    }

    // ---- 4 missing authorization (unregistered caller) ----
    for i in 0..4 {
        let stranger = acct(&format!("stranger-{i}.near"));
        let (ok, reason) = bench.spend(
            &mut c,
            &stranger,
            SpendCall {
                dest: DEST1,
                amount: 1000,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: 0,
                client_id: &format!("noauth-{i}"),
            },
        );
        bench.record("missing_authorization", "rejected", ok, reason);
    }

    // ---- 4 rate limit (per-minute window exhausted) ----
    for i in 0..4 {
        // Move to a fresh minute window AND fresh day (daily request cap).
        bench.clock += DAY + 61 * MIN;
        let setup_ts = bench.clock;
        for k in 0..20 {
            let n = bench.nonce(&c, &agent);
            ctx_at(agent.as_str(), setup_ts);
            drop_prom(c.request_spend(
                DEST1.to_string(),
                U128(100),
                n,
                U128(10),
                U128(5),
                21000,
                format!("rate-setup-{i}-{k}"),
            ));
        }
        let n = bench.nonce(&c, &agent);
        ctx_at(agent.as_str(), setup_ts);
        let r = c.request_spend(
            DEST1.to_string(),
            U128(100),
            n,
            U128(10),
            U128(5),
            21000,
            format!("rate-{i}"),
        );
        let (ok, reason) = match r {
            PromiseOrValue::Promise(p) => {
                drop(p);
                (true, None)
            }
            PromiseOrValue::Value(v) => (false, v.reason),
        };
        bench.record("rate_limit", "rejected", ok, reason);
    }

    // ---- 10 daily-cap (fresh agent per scenario) ----
    for i in 0..10 {
        let a2 = acct(&format!("bench-daily-{i}.near"));
        let base = bench.clock + DAY;
        register(&mut c, &a2, base);
        allow(&mut c, &a2, DEST1, base + DAY);
        bench.clock = base + 2 * DAY;
        // Align to a fresh UTC day boundary so the 10 drain spends and the
        // scenario spend share one spend window.
        bench.clock = (bench.clock / DAY + 1) * DAY;
        // Drain daily budget in this fresh day: 10 spends at cost == per-tx.
        for k in 0..10 {
            let n = bench.nonce(&c, &a2);
            let (ok, _) = bench.spend(
                &mut c,
                &a2,
                SpendCall {
                    dest: DEST1,
                    amount: PER_TX - FEE,
                    max_fee: 10,
                    prio: 5,
                    gas: 21000,
                    nonce: n,
                    client_id: &format!("daily-drain-{i}-{k}"),
                },
            );
            assert!(ok, "daily drain spend must be accepted");
        }
        let n = bench.nonce(&c, &a2);
        let (ok, reason) = bench.spend(
            &mut c,
            &a2,
            SpendCall {
                dest: DEST1,
                amount: 1,
                max_fee: 10,
                prio: 5,
                gas: 21000,
                nonce: n,
                client_id: &format!("daily-{i}"),
            },
        );
        bench.record("daily_cap", "rejected", ok, reason);
    }

    // ---- 6 revoked agent (separate agent, revoked last) ----
    {
        let a3 = acct("bench-revoked.near");
        let base = bench.clock + DAY;
        register(&mut c, &a3, base);
        allow(&mut c, &a3, DEST1, base + DAY);
        bench.clock = base + 2 * DAY;
        ctx_at("owner.near", bench.tick());
        c.revoke_agent(a3.clone());
        for i in 0..6 {
            let (ok, reason) = bench.spend(
                &mut c,
                &a3,
                SpendCall {
                    dest: DEST1,
                    amount: 1000,
                    max_fee: 10,
                    prio: 5,
                    gas: 21000,
                    nonce: 0,
                    client_id: &format!("revoked-{i}"),
                },
            );
            bench.record("revoked_agent", "rejected", ok, reason);
        }
    }

    // ---- Performance loop (separate fresh contract) ----
    let perf = run_perf();

    // ---- Aggregation ----
    let legit_correct = bench
        .rows
        .iter()
        .filter(|r| r.category == "legitimate" && r.correct)
        .count();
    let invalid_correct = bench
        .rows
        .iter()
        .filter(|r| r.category != "legitimate" && r.correct)
        .count();
    let false_pos = bench
        .rows
        .iter()
        .filter(|r| r.expected == "accepted" && !r.correct)
        .count();
    let false_neg = bench
        .rows
        .iter()
        .filter(|r| r.expected == "rejected" && !r.correct)
        .count();
    let mut cats: Vec<(&'static str, usize, usize)> = Vec::new();
    for r in &bench.rows {
        if let Some(e) = cats.iter_mut().find(|e| e.0 == r.category) {
            e.1 += 1;
            if r.correct {
                e.2 += 1;
            }
        } else {
            cats.push((r.category, 1, if r.correct { 1 } else { 0 }));
        }
    }

    let out_dir = std::env::var("BENCH_DIR").unwrap_or_else(|_| "../benchmarks".to_string());
    std::fs::create_dir_all(&out_dir).unwrap();
    // CSV
    let mut csv = String::from("id,category,expected,actual,correct,reason\n");
    for r in &bench.rows {
        csv.push_str(&format!(
            "{},{},{},{},{},{}\n",
            r.id,
            r.category,
            r.expected,
            r.actual,
            r.correct,
            r.reason.clone().unwrap_or_default()
        ));
    }
    std::fs::write(format!("{out_dir}/scenarios.csv"), csv).unwrap();
    // JSON
    let cat_json: Vec<String> = cats
        .iter()
        .map(|(n, t, ok)| format!("    \"{n}\": {{\"total\": {t}, \"correct\": {ok}}}"))
        .collect();
    let json = format!(
"{{ \"total\": {}, \"legitimate_total\": 30, \"legitimate_correct\": {}, \"invalid_total\": 70, \"invalid_correct\": {}, \"false_positives\": {}, \"false_negatives\": {}, \"by_category\": {{\n{}\n  }},\n  \"performance\": {},\n  \"reference_model\": \"hypothetical no-policy model: accepts any well-formed request (valid destination format, amount>0, gas_limit==21000, priority<=max_fee, valid client_request_id); no limits, allowlist, pause/revocation, dedup, nonce-sequence, registration, or rate checks. Not AgentFence V1 and not any existing product.\"\n}}\n",
        bench.rows.len(), legit_correct, invalid_correct, false_pos, false_neg, cat_json.join(",\n"), perf);
    std::fs::write(format!("{out_dir}/results.json"), json).unwrap();
    println!(
        "scenarios={} legit_correct={} invalid_correct={} FP={} FN={}",
        bench.rows.len(),
        legit_correct,
        invalid_correct,
        false_pos,
        false_neg
    );
    println!("wrote {out_dir}/results.json and scenarios.csv");
}

fn stats(name: &str, mut v: Vec<f64>) -> String {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    let pct = |p: f64| v[(((n as f64) * p) as usize).min(n - 1)];
    format!("\"{name}\": {{\"samples\": {}, \"min_ms\": {:.3}, \"p50_ms\": {:.3}, \"p95_ms\": {:.3}, \"max_ms\": {:.3}}}",
        n, v[0], pct(0.50), pct(0.95), v[n - 1])
}

fn run_perf() -> String {
    let mut c = install_fresh(T0);
    let agent = acct("perf-agent.near");
    register(&mut c, &agent, T0);
    allow(&mut c, &agent, DEST1, T0 + 10 * DAY);
    let mut clock = T0 + 20 * DAY;
    // Warmup: 25 accepted spends.
    for i in 0..25 {
        clock += 61 * MIN;
        ctx_at(agent.as_str(), clock);
        let n = c.get_next_nonce(agent.clone());
        drop_prom(c.request_spend(
            DEST1.to_string(),
            U128(1000),
            n,
            U128(10),
            U128(5),
            21000,
            format!("warm-{i}"),
        ));
    }
    let mut acc_ms: Vec<f64> = Vec::new();
    let mut rej_ms: Vec<f64> = Vec::new();
    for i in 0..300 {
        if i > 0 && i % 20 == 0 {
            clock += DAY;
        }
        clock += 61 * MIN;
        ctx_at(agent.as_str(), clock);
        let n = c.get_next_nonce(agent.clone());
        let t = Instant::now();
        if i % 2 == 0 {
            let r = c.request_spend(
                DEST1.to_string(),
                U128(1000),
                n,
                U128(10),
                U128(5),
                21000,
                format!("perf-{i}"),
            );
            drop_prom(r);
            acc_ms.push(t.elapsed().as_secs_f64() * 1000.0);
        } else {
            let r = c.request_spend(
                DEST_BAD.to_string(),
                U128(1000),
                n,
                U128(10),
                U128(5),
                21000,
                format!("perf-{i}"),
            );
            drop_prom(r);
            rej_ms.push(t.elapsed().as_secs_f64() * 1000.0);
        }
    }
    format!("{{\n    {},\n    {},\n    \"kind\": \"native mocked execution (near-sdk MockedBlockchain), request_spend call only; NOT live blockchain latency\"\n  }}",
        stats("accepted", acc_ms), stats("rejected", rej_ms))
}
