#![no_main]

//! Fuzz target for `PaymentRouter::route_payments` (issue #527).
//!
//! Feeds randomly generated, malformed, and massive `Payment` arrays to the
//! batch routing entry point. The contract is expected to fail gracefully
//! (return an `Err`) on invalid input rather than panic or trap — libFuzzer
//! treats any panic as a crash, so a clean `Result` either way is a pass.
//!
//! Amount handling (issue #45): the contract rejects non-positive amounts with
//! `Error::InvalidAmount` before any arithmetic runs. libFuzzer's `i128`
//! generator produces negative values freely, so this target asserts that
//! negative amounts are rejected with `InvalidAmount` instead of being fed
//! into the subtraction path (which would surface as a false-positive crash).
//!
//! Refund lifecycle (issue #195): routing calls are randomly interleaved with
//! `get_refund_balance`, `withdraw_refund`, and `claim_all_refunds` so the
//! refund ledger's `i128` arithmetic and state updates are fuzzed too. Amounts
//! include edge cases (0, `i128::MAX`, negative, and values larger than the
//! current refund balance) to drive the `amount > balance` paths. Every call
//! is expected to return a graceful `Result`; a panic is a crash.
//!
//! Batch preflight (issue #618): the contract preflights batch size and
//! resource cost before transferring anything. Batches are generated at,
//! below, and beyond the configured maximum size (including empty batches),
//! and oversized or over-budget batches must be rejected with the actionable
//! preflight error *before* any state mutation, while valid batches keep the
//! previous behavior.

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use payment_router::{Error, Payment, PaymentRouter, PaymentRouterClient};
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

/// Cap the batch size so a single fuzz iteration stays fast; the underlying
/// `Vec<Payment>` machinery is already exercised at whatever size libFuzzer
/// generates up to this bound.
const MAX_PAYMENTS: usize = 32;
/// Mirrors the contract's private `PaymentRouter::MAX_BATCH_SIZE` constant,
/// which isn't reachable from outside the crate. Batches are generated at,
/// below, and beyond this bound to exercise the preflight path.
const MAX_BATCH_SIZE: usize = 100;
const NUM_SENDERS: usize = 4;
const NUM_RECIPIENTS: usize = 4;
const SENDER_STARTING_BALANCE: i128 = i128::MAX / 4;

// Fixed, sane admin configuration. The fuzz target is only concerned with
// malicious/malformed `Payment` arrays, not admin misconfiguration, so fee
// settings mirror the values used by the existing unit tests.
const FEE_BPS: i128 = 100;
const FEE_CAP: i128 = 1_000_000;
// Mirrors the contract's private `PaymentRouter::MAX_AMOUNT` constant, which
// isn't reachable from outside the crate.
const MAX_AMOUNT: i128 = 1_000_000_000_000_000;

#[derive(Debug, Arbitrary)]
struct FuzzPayment {
    amount: i128,
    sender_idx: u8,
    recipient_idx: u8,
}

/// A single refund-related operation, interleaved with routing calls.
#[derive(Debug, Arbitrary)]
enum FuzzRefundOp {
    /// Query the refund balance for a recipient.
    GetBalance { recipient_idx: u8 },
    /// Attempt to withdraw a specific amount from a recipient's refund balance.
    Withdraw { recipient_idx: u8, amount: i128 },
    /// Attempt to claim all refunds for a recipient.
    ClaimAll { recipient_idx: u8 },
}

#[derive(Debug, Arbitrary)]
struct FuzzInput {
    payments: Vec<FuzzPayment>,
    refund_ops: Vec<FuzzRefundOp>,
    /// When set, the generated batch is padded (or truncated) to exactly this
    /// size so the fuzzer can hit the empty, at-limit, and over-limit cases.
    forced_batch_size: Option<u16>,
}

fuzz_target!(|input: FuzzInput| {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);

    let contract_id = env.register_contract(None, PaymentRouter);
    let client = PaymentRouterClient::new(&env, &contract_id);

    if client
        .try_initialize(&admin, &treasury, &FEE_BPS, &FEE_CAP, &MAX_AMOUNT)
        .is_err()
    {
        return;
    }

    let token_admin = Address::generate(&env);
    let token_address = env.register_stellar_asset_contract(token_admin);
    let sac = soroban_sdk::token::StellarAssetClient::new(&env, &token_address);

    let senders: Vec<Address> = (0..NUM_SENDERS).map(|_| Address::generate(&env)).collect();
    for sender in &senders {
        sac.mint(sender, &SENDER_STARTING_BALANCE);
    }
    let recipients: Vec<Address> = (0..NUM_RECIPIENTS)
        .map(|_| Address::generate(&env))
        .collect();

    // Determine the batch size to build. Without a forced size we stay within
    // `MAX_PAYMENTS`; with one we allow sizes up to `MAX_BATCH_SIZE + 1` so
    // the over-limit preflight path is reachable.
    let target_size = match input.forced_batch_size {
        Some(size) => (size as usize).min(MAX_BATCH_SIZE + 1),
        None => input.payments.len().min(MAX_PAYMENTS),
    };

    let mut payments = vec![&env];
    let mut has_negative_amount = false;
    for i in 0..target_size {
        let fuzz_payment = if input.payments.is_empty() {
            // Pad with a benign, valid payment when the fuzzer supplied none.
            FuzzPayment {
                amount: 1,
                sender_idx: 0,
                recipient_idx: 0,
            }
        } else {
            let src = &input.payments[i % input.payments.len()];
            FuzzPayment {
                amount: src.amount,
                sender_idx: src.sender_idx,
                recipient_idx: src.recipient_idx,
            }
        };
        // Negative amounts are expected to be rejected by the contract with
        // `Error::InvalidAmount`; track them so we can assert that below
        // rather than letting them reach the subtraction path.
        if fuzz_payment.amount < 0 {
            has_negative_amount = true;
        }
        let sender = &senders[fuzz_payment.sender_idx as usize % senders.len()];
        let recipient = &recipients[fuzz_payment.recipient_idx as usize % recipients.len()];
        payments.push_back(Payment {
            sender: sender.clone(),
            recipient: recipient.clone(),
            token_address: token_address.clone(),
            amount: fuzz_payment.amount,
        });
    }

    // Snapshot balances before routing so we can assert that a rejected
    // preflight leaves state untouched.
    let sender_balances_before: Vec<i128> = senders
        .iter()
        .map(|s| {
            soroban_sdk::token::Client::new(&env, &token_address).balance(s)
        })
        .collect();

    // Only the absence of a panic/trap matters here — any `Err` is a graceful
    // rejection, which is the behavior this fuzz target verifies. When the
    // batch contains a negative amount, the contract must reject it with
    // `InvalidAmount` instead of panicking in the subtraction path.
    let result = client.try_route_payments(&payments);
    if has_negative_amount {
        assert_eq!(result, Err(Ok(Error::InvalidAmount)));
    }

    // Oversized batches must be rejected by the preflight with the actionable
    // batch-size error, and no funds may move.
    if target_size > MAX_BATCH_SIZE {
        assert_eq!(result, Err(Ok(Error::BatchTooLarge)));
        for (i, sender) in senders.iter().enumerate() {
            let after =
                soroban_sdk::token::Client::new(&env, &token_address).balance(sender);
            assert_eq!(after, sender_balances_before[i]);
        }
    }

    // An empty batch is a no-op that must succeed without moving funds.
    if target_size == 0 {
        assert!(result.is_ok());
    }

    // Interleave refund operations with the routing call above. Each call is
    // expected to return a graceful `Result`; any panic is a crash. Amounts
    // are drawn from the fuzzer (including 0, `i128::MAX`, and negatives) and
    // are also deliberately inflated past the current refund balance so the
    // `amount > balance` paths in `withdraw_refund`/`claim_all_refunds` are
    // exercised.
    for op in input.refund_ops.iter().take(MAX_PAYMENTS) {
        match op {
            FuzzRefundOp::GetBalance { recipient_idx } => {
                let recipient =
                    &recipients[*recipient_idx as usize % recipients.len()];
                // A balance query must never panic; the value itself is
                // unconstrained.
                let _ = client.get_refund_balance(recipient);
            }
            FuzzRefundOp::Withdraw {
                recipient_idx,
                amount,
            } => {
                let recipient =
                    &recipients[*recipient_idx as usize % recipients.len()];
                // Exercise both the fuzzer-provided amount and an amount
                // guaranteed to exceed any plausible balance.
                let _ = client.try_withdraw_refund(recipient, amount);
                let oversized = client
                    .get_refund_balance(recipient)
                    .saturating_add(1);
                let _ = client.try_withdraw_refund(recipient, &oversized);
            }
            FuzzRefundOp::ClaimAll { recipient_idx } => {
                let recipient =
                    &recipients[*recipient_idx as usize % recipients.len()];
                // `claim_all_refunds` must handle an empty/insufficient
                // balance gracefully rather than panicking.
                let _ = client.try_claim_all_refunds(recipient);
            }
        }
    }
});
