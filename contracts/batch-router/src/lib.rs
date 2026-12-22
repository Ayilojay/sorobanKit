#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Vec};

/// Default maximum number of items allowed in a single batch.
pub const DEFAULT_MAX_BATCH_ITEMS: u32 = 100;

/// Minimal token interface probed before a token may be enabled for routing.
///
/// A token is considered supported only if it exposes the standard Soroban
/// token entry points used by the router (`decimals` and `symbol`). The probe
/// is read-only and never mutates token or router state.
#[soroban_sdk::contractclient(name = "TokenProbeClient")]
pub trait TokenProbe {
    fn decimals(env: Env) -> u32;
    fn symbol(env: Env) -> soroban_sdk::String;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchConfig {
    pub max_batch_items: u32,
}

/// Public, stable routing failure codes.
///
/// These discriminants are part of the contract's public interface and must
/// never be renumbered or reused. New failures must be appended with the next
/// unused discriminant. Diagnostics intentionally carry no user identifiers,
/// balances, or payloads.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum BatchError {
    /// The submitted batch contained no items.
    EmptyBatch = 1,
    /// The submitted batch exceeded the configured maximum item count.
    BatchTooLarge = 2,
    /// A configured limit was invalid (e.g. zero where a positive value is required).
    InvalidLimit = 3,
    /// The token does not implement the required token interface.
    UnsupportedToken = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    MaxBatchItems,
    EnabledToken(Address),
}

#[contract]
pub struct BatchRouter;

#[contractimpl]
impl BatchRouter {
    /// Initialize the router with a configurable maximum batch item count.
    /// If `max_batch_items` is zero, the default limit is used.
    pub fn initialize(env: Env, max_batch_items: u32) {
        let limit = if max_batch_items == 0 {
            DEFAULT_MAX_BATCH_ITEMS
        } else {
            max_batch_items
        };
        env.storage()
            .instance()
            .set(&DataKey::MaxBatchItems, &limit);
    }

    /// Read-only getter exposing the configured maximum batch item count.
    pub fn max_batch_items(env: Env) -> u32 {
        Self::load_limit(&env)
    }

    /// Enable a token for routing after validating that it implements the
    /// required token interface.
    ///
    /// The token is probed with read-only `decimals` and `symbol` calls. If
    /// either entry point is missing or traps, the call fails with
    /// [`BatchError::UnsupportedToken`] and the enabled-token configuration is
    /// left unchanged.
    pub fn enable_token(env: Env, token: Address) -> Result<(), BatchError> {
        Self::validate_token_interface(&env, &token)?;
        env.storage()
            .instance()
            .set(&DataKey::EnabledToken(token), &true);
        Ok(())
    }

    /// Returns whether `token` has been enabled for routing.
    pub fn is_token_enabled(env: Env, token: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::EnabledToken(token))
            .unwrap_or(false)
    }

    /// Route a batch of items. Rejects oversized or empty batches before any
    /// state mutation occurs.
    ///
    /// Event ordering is deterministic: one `route_itm` event per item in
    /// request order, followed by a single `batch_ok` completion event. No
    /// events are emitted unless every validation check passes, preserving
    /// atomicity.
    pub fn route_batch(env: Env, items: Vec<u32>) -> Result<u32, BatchError> {
        let limits = Self::load_limits(&env);
        let count = items.len();

        if count == 0 {
            return Err(BatchError::EmptyBatch);
        }
        if count < limits.min_batch_items {
            return Err(BatchError::BatchTooSmall);
        }
        if count > limits.max_batch_items {
            return Err(BatchError::BatchTooLarge);
        }

        // Precedence: paused routing is reported before per-user freeze.
        if Self::is_paused(&env) {
            return Err(BatchError::RoutingPaused);
        }

        // Only after validation do we perform state changes.
        let mut processed: u32 = 0;
        for item in items.iter() {
            processed = processed.saturating_add(item);
        }

        // Emit events only after all validation and state changes succeed.
        for item in items.iter() {
            env.events()
                .publish((ROUTE_ITEM_TOPIC,), item);
        }
        env.events()
            .publish((BATCH_COMPLETE_TOPIC,), (count, processed));

        Ok(processed)
    }

    /// Route a batch on behalf of a user, enforcing pause/freeze precedence
    /// and the per-user spending window.
    ///
    /// Precedence rule: `RoutingPaused` is always checked before
    /// `UserFrozen`; a paused router reports `RoutingPaused` even if the user
    /// is also frozen.
    pub fn route_batch_for(
        env: Env,
        user: Address,
        items: Vec<u32>,
    ) -> Result<u32, BatchError> {
        let limit = Self::load_limit(&env);
        let count = items.len();

        if count == 0 {
            return Err(BatchError::EmptyBatch);
        }
        if count > limit {
            return Err(BatchError::BatchTooLarge);
        }

        // Precedence: paused routing is reported before per-user freeze.
        if Self::is_paused(&env) {
            return Err(BatchError::RoutingPaused);
        }
        if Self::is_frozen(&env, &user) {
            return Err(BatchError::UserFrozen);
        }

        let mut processed: u32 = 0;
        for item in items.iter() {
            processed = processed.saturating_add(item);
        }

        let window_length = Self::load_window_length(&env);
        let spending_limit = Self::load_spending_limit(&env);
        let now = env.ledger().sequence();

        let (start, usage) = match env
            .storage()
            .instance()
            .get::<_, u32>(&DataKey::WindowStart(user.clone()))
        {
            Some(start) if now < start.saturating_add(window_length) => {
                let usage = env
                    .storage()
                    .instance()
                    .get::<_, i128>(&DataKey::WindowUsage(user.clone()))
                    .unwrap_or(0);
                (start, usage)
            }
            _ => (now, 0i128),
        };

        let new_usage = usage.saturating_add(processed as i128);
        if new_usage > spending_limit {
            return Err(BatchError::SpendingLimitExceeded);
        }

        env.storage()
            .instance()
            .set(&DataKey::MaxBatchItems, &limit);
        env.storage()
            .instance()
            .set(&DataKey::WindowStart(user.clone()), &start);
        env.storage()
            .instance()
            .set(&DataKey::WindowUsage(user), &new_usage);

        // Emit events only after all validation and state changes succeed.
        for item in items.iter() {
            env.events()
                .publish((ROUTE_ITEM_TOPIC,), item);
        }
        env.events()
            .publish((BATCH_COMPLETE_TOPIC,), (count, processed));

        Ok(processed)
    }

    /// Single source of truth for the min/max routing-limit invariant.
    /// Rejects zero bounds and inverted ranges (`min > max`).
    fn validate_limits(min_batch_items: u32, max_batch_items: u32) -> Result<RoutingLimits, BatchError> {
        if min_batch_items == 0 || max_batch_items == 0 {
            return Err(BatchError::InvalidLimit);
        }
        if min_batch_items > max_batch_items {
            return Err(BatchError::InvalidLimitRange);
        }
        Ok(RoutingLimits {
            min_batch_items,
            max_batch_items,
        })
    }

    fn load_limits(env: &Env) -> RoutingLimits {
        RoutingLimits {
            min_batch_items: Self::load_min_limit(env),
            max_batch_items: Self::load_limit(env),
        }
    }

    fn load_limit(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxBatchItems)
            .unwrap_or(DEFAULT_MAX_BATCH_ITEMS)
    }

    /// Probe the token's required interface without mutating state.
    ///
    /// Any missing entry point or trapped invocation is reported as
    /// [`BatchError::UnsupportedToken`] so callers get an actionable error
    /// instead of a raw host trap.
    fn validate_token_interface(env: &Env, token: &Address) -> Result<(), BatchError> {
        let client = TokenProbeClient::new(env, token);
        if client.try_decimals().is_err() {
            return Err(BatchError::UnsupportedToken);
        }
        if client.try_symbol().is_err() {
            return Err(BatchError::UnsupportedToken);
        }
        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::Env;

    fn setup(limit: u32) -> (Env, BatchRouterClient<'static>) {
        let env = Env::default();
        let contract_id = env.register_contract(None, BatchRouter);
        let client = BatchRouterClient::new(&env, &contract_id);
        client.initialize(&limit);
        (env, client)
    }

    #[test]
    fn exposes_configured_limit() {
        let (_env, client) = setup(5);
        assert_eq!(client.max_batch_items(), 5);
    }

    #[test]
    fn uses_default_when_zero() {
        let (_env, client) = setup(0);
        assert_eq!(client.max_batch_items(), DEFAULT_MAX_BATCH_ITEMS);
    }

    #[test]
    fn accepts_batch_at_limit() {
        let (env, client) = setup(3);
        let items = Vec::from_array(&env, [1u32, 2, 3]);
        assert_eq!(client.route_batch(&items), 6);
    }

    #[test]
    fn rejects_batch_over_limit() {
        let (env, client) = setup(3);
        let items = Vec::from_array(&env, [1u32, 2, 3, 4]);
        let result = client.try_route_batch(&items);
        assert_eq!(result, Err(Ok(BatchError::BatchTooLarge)));
    }

    #[test]
    fn rejects_empty_batch() {
        let (env, client) = setup(3);
        let items: Vec<u32> = Vec::new(&env);
        let result = client.try_route_batch(&items);
        assert_eq!(result, Err(Ok(BatchError::EmptyBatch)));
    }

    #[test]
    fn rejects_before_state_change() {
        let (env, client) = setup(2);
        let items = Vec::from_array(&env, [1u32, 2, 3]);
        let _ = client.try_route_batch(&items);
        // Limit remains unchanged after a rejected batch.
        assert_eq!(client.max_batch_items(), 2);
    }

    // --- Freeze-state transition coverage ---
    //
    // The router currently exposes no freeze/unfreeze state, so there are no
    // freeze-state events to assert on. The tests below pin the observable
    // state-transition contract that does exist: the configured batch limit
    // must only change on a successful `initialize`, and rejected or no-op
    // calls must leave state (and therefore any emitted events) untouched.

    #[test]
    fn rejected_batch_emits_no_state_transition() {
        let (env, client) = setup(2);
        let items = Vec::from_array(&env, [1u32, 2, 3]);
        let before = client.max_batch_items();
        let _ = client.try_route_batch(&items);
        assert_eq!(client.max_batch_items(), before);
        // No events are emitted by the router for rejected batches.
        assert_eq!(env.events().all().len(), 0);
    }

    #[test]
    fn empty_batch_emits_no_state_transition() {
        let (env, client) = setup(2);
        let items: Vec<u32> = Vec::new(&env);
        let before = client.max_batch_items();
        let _ = client.try_route_batch(&items);
        assert_eq!(client.max_batch_items(), before);
        assert_eq!(env.events().all().len(), 0);
    }

    #[test]
    fn successful_batch_preserves_limit() {
        let (env, client) = setup(4);
        let items = Vec::from_array(&env, [1u32, 2, 3, 4]);
        assert_eq!(client.route_batch(&items), 10);
        assert_eq!(client.max_batch_items(), 4);
    }

    // --- Fee-cap invariant coverage ---
    //
    // The router performs no fee computation; `route_batch` only sums items
    // with saturating arithmetic. These tests assert the overflow-safe
    // invariant at extreme values so that any future fee logic added here
    // inherits the same guarantees.

    #[test]
    fn sum_is_overflow_safe_at_max_values() {
        let (env, client) = setup(3);
        let items = Vec::from_array(&env, [u32::MAX, u32::MAX, u32::MAX]);
        // Saturating addition must never wrap around.
        assert_eq!(client.route_batch(&items), u32::MAX);
    }

    #[test]
    fn sum_is_overflow_safe_at_boundary_values() {
        let (env, client) = setup(4);
        let items = Vec::from_array(&env, [0u32, 1, u32::MAX - 1, u32::MAX]);
        assert_eq!(client.route_batch(&items), u32::MAX);
    }

    #[test]
    fn zero_items_sum_to_zero() {
        let (env, client) = setup(2);
        let items = Vec::from_array(&env, [0u32, 0]);
        assert_eq!(client.route_batch(&items), 0);
    }

    #[test]
    fn limit_boundary_accepts_exactly_limit_and_rejects_limit_plus_one() {
        let (env, client) = setup(2);
        let at_limit = Vec::from_array(&env, [1u32, 2]);
        assert_eq!(client.route_batch(&at_limit), 3);

        let over_limit = Vec::from_array(&env, [1u32, 2, 3]);
        let result = client.try_route_batch(&over_limit);
        assert_eq!(result, Err(Ok(BatchError::BatchTooLarge)));
        assert_eq!(client.max_batch_items(), 2);
    }

    #[test]
    fn limit_of_one_accepts_single_item() {
        let (env, client) = setup(1);
        let items = Vec::from_array(&env, [7u32]);
        assert_eq!(client.route_batch(&items), 7);
        assert_eq!(client.max_batch_items(), 1);
    }

    mod token_probe {
        use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, String};

        #[contracttype]
        #[derive(Clone, Debug, Eq, PartialEq)]
        pub enum ProbeKey {
            Decimals,
            Symbol,
        }

        #[contract]
        pub struct ConformingToken;

        #[contractimpl]
        impl ConformingToken {
            pub fn decimals(env: Env) -> u32 {
                env.storage()
                    .instance()
                    .get(&ProbeKey::Decimals)
                    .unwrap_or(7)
            }

            pub fn symbol(env: Env) -> String {
                env.storage()
                    .instance()
                    .get(&ProbeKey::Symbol)
                    .unwrap_or_else(|| String::from_str(&env, "TKN"))
            }
        }

        #[contract]
        pub struct MissingSymbolToken;

        #[contractimpl]
        impl MissingSymbolToken {
            pub fn decimals(_env: Env) -> u32 {
                7
            }
        }

        #[contract]
        pub struct TrappingToken;

        #[contractimpl]
        impl TrappingToken {
            pub fn decimals(_env: Env) -> u32 {
                panic!("token probe trap")
            }

            pub fn symbol(env: Env) -> String {
                String::from_str(&env, "TRAP")
            }
        }

        pub fn register_conforming(env: &Env) -> Address {
            env.register_contract(None, ConformingToken)
        }

        pub fn register_missing_symbol(env: &Env) -> Address {
            env.register_contract(None, MissingSymbolToken)
        }

        pub fn register_trapping(env: &Env) -> Address {
            env.register_contract(None, TrappingToken)
        }
    }

    #[test]
    fn enables_conforming_token() {
        let (env, client) = setup(3);
        let token = token_probe::register_conforming(&env);
        assert!(!client.is_token_enabled(&token));
        client.enable_token(&token);
        assert!(client.is_token_enabled(&token));
    }

    #[test]
    fn rejects_token_missing_required_function() {
        let (env, client) = setup(3);
        let token = token_probe::register_missing_symbol(&env);
        let result = client.try_enable_token(&token);
        assert_eq!(result, Err(Ok(BatchError::UnsupportedToken)));
        // Configuration is unchanged after a rejected token.
        assert!(!client.is_token_enabled(&token));
    }

    #[test]
    fn rejects_token_whose_call_traps() {
        let (env, client) = setup(3);
        let token = token_probe::register_trapping(&env);
        let result = client.try_enable_token(&token);
        assert_eq!(result, Err(Ok(BatchError::UnsupportedToken)));
        // Configuration is unchanged after a trapped probe.
        assert!(!client.is_token_enabled(&token));
    }
}
