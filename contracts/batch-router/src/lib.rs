#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Vec};

/// Default maximum number of items allowed in a single batch.
pub const DEFAULT_MAX_BATCH_ITEMS: u32 = 100;

/// Default per-user spending window length, in ledgers.
pub const DEFAULT_SPENDING_WINDOW_LEDGERS: u32 = 17_280;

/// Default per-user spending limit per window.
pub const DEFAULT_SPENDING_LIMIT: i128 = 1_000_000;

/// Topic of the per-item routing event. Emitted once per item, in request
/// order, only after all validation has succeeded.
pub const ROUTE_ITEM_TOPIC: soroban_sdk::Symbol = symbol_short!("route_itm");

/// Topic of the batch-completion event. Emitted once per accepted batch,
/// strictly after every per-item event.
pub const BATCH_COMPLETE_TOPIC: soroban_sdk::Symbol = symbol_short!("batch_ok");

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
    /// Routing is paused. Takes precedence over `UserFrozen`.
    RoutingPaused = 4,
    /// The calling user is frozen. Only reported when routing is not paused.
    UserFrozen = 5,
    /// The user's spending window limit would be exceeded by this batch.
    SpendingLimitExceeded = 6,
}

/// Read-only snapshot of a user's spending window. Returned by
/// [`BatchRouter::spending_window`] without mutating accounting state.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendingWindow {
    /// Length of the window in ledgers.
    pub window_length: u32,
    /// Maximum spend allowed per window.
    pub limit: i128,
    /// Spend already recorded in the current window.
    pub current_usage: i128,
    /// Ledger sequence at which the current window resets.
    pub reset_at: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    MaxBatchItems,
    Paused,
    WindowLength,
    SpendingLimit,
    Frozen(Address),
    WindowStart(Address),
    WindowUsage(Address),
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

    /// Pause or resume routing. Pausing takes precedence over per-user freeze.
    pub fn set_paused(env: Env, paused: bool) {
        env.storage().instance().set(&DataKey::Paused, &paused);
    }

    /// Freeze or unfreeze a specific user's routing.
    pub fn set_frozen(env: Env, user: Address, frozen: bool) {
        env.storage()
            .instance()
            .set(&DataKey::Frozen(user), &frozen);
    }

    /// Configure the per-user spending window length (in ledgers) and limit.
    /// A zero window length falls back to the default; a negative limit is
    /// rejected with `InvalidLimit`.
    pub fn set_spending_window(
        env: Env,
        window_length: u32,
        limit: i128,
    ) -> Result<(), BatchError> {
        if limit < 0 {
            return Err(BatchError::InvalidLimit);
        }
        let length = if window_length == 0 {
            DEFAULT_SPENDING_WINDOW_LEDGERS
        } else {
            window_length
        };
        env.storage().instance().set(&DataKey::WindowLength, &length);
        env.storage().instance().set(&DataKey::SpendingLimit, &limit);
        Ok(())
    }

    /// Read-only view of a user's spending window metadata. Never mutates
    /// accounting state: if the user has no recorded window, the current
    /// usage is reported as zero and the reset time is computed from the
    /// current ledger without persisting anything.
    pub fn spending_window(env: Env, user: Address) -> SpendingWindow {
        let window_length = Self::load_window_length(&env);
        let limit = Self::load_spending_limit(&env);
        let now = env.ledger().sequence();

        match env
            .storage()
            .instance()
            .get::<_, u32>(&DataKey::WindowStart(user))
        {
            Some(start) => {
                let reset_at = start.saturating_add(window_length);
                if now >= reset_at {
                    // Window has elapsed; usage is effectively zero.
                    SpendingWindow {
                        window_length,
                        limit,
                        current_usage: 0,
                        reset_at: now.saturating_add(window_length),
                    }
                } else {
                    let usage = env
                        .storage()
                        .instance()
                        .get::<_, i128>(&DataKey::WindowUsage(user))
                        .unwrap_or(0);
                    SpendingWindow {
                        window_length,
                        limit,
                        current_usage: usage,
                        reset_at,
                    }
                }
            }
            None => SpendingWindow {
                window_length,
                limit,
                current_usage: 0,
                reset_at: now.saturating_add(window_length),
            },
        }
    }

    /// Route a batch of items. Rejects oversized or empty batches before any
    /// state mutation occurs.
    ///
    /// Event ordering is deterministic: one `route_itm` event per item in
    /// request order, followed by a single `batch_ok` completion event. No
    /// events are emitted unless every validation check passes, preserving
    /// atomicity.
    pub fn route_batch(env: Env, items: Vec<u32>) -> Result<u32, BatchError> {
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

        // Only after validation do we perform state changes.
        let mut processed: u32 = 0;
        for item in items.iter() {
            processed = processed.saturating_add(item);
        }
        env.storage()
            .instance()
            .set(&DataKey::MaxBatchItems, &limit);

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

    fn load_limit(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxBatchItems)
            .unwrap_or(DEFAULT_MAX_BATCH_ITEMS)
    }

    fn load_window_length(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::WindowLength)
            .unwrap_or(DEFAULT_SPENDING_WINDOW_LEDGERS)
    }

    fn load_spending_limit(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::SpendingLimit)
            .unwrap_or(DEFAULT_SPENDING_LIMIT)
    }

    fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    fn is_frozen(env: &Env, user: &Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Frozen(user.clone()))
            .unwrap_or(false)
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

    #[test]
    fn emits_item_events_in_order_then_completion() {
        let (env, client) = setup(3);
        let items = Vec::from_array(&env, [4u32, 5, 6]);
        assert_eq!(client.route_batch(&items), 15);

        let events = env.events().all();
        // Three per-item events followed by one completion event.
        assert_eq!(events.len(), 4);
        for (i, item) in [4u32, 5, 6].iter().enumerate() {
            let (_, topics, data) = events.get(i as u32).unwrap();
            assert_eq!(topics.len(), 1);
            assert_eq!(topics.get(0).unwrap(), ROUTE_ITEM_TOPIC.into_val(&env));
            assert_eq!(u32::from_val(&env, &data), *item);
        }
        let (_, topics, data) = events.get(3).unwrap();
        assert_eq!(topics.get(0).unwrap(), BATCH_COMPLETE_TOPIC.into_val(&env));
        let (count, processed): (u32, u32) = FromVal::from_val(&env, &data);
        assert_eq!(count, 3);
        assert_eq!(processed, 15);
    }

    #[test]
    fn emits_no_events_on_rejected_batch() {
        let (env, client) = setup(2);
        let items = Vec::from_array(&env, [1u32, 2, 3]);
        let _ = client.try_route_batch(&items);
        assert_eq!(env.events().all().len(), 0);
    }

    #[test]
    fn spending_window_defaults_for_missing_user() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        let window = client.spending_window(&user);
        assert_eq!(window.window_length, DEFAULT_SPENDING_WINDOW_LEDGERS);
        assert_eq!(window.limit, DEFAULT_SPENDING_LIMIT);
        assert_eq!(window.current_usage, 0);
        assert_eq!(
            window.reset_at,
            env.ledger().sequence() + DEFAULT_SPENDING_WINDOW_LEDGERS
        );
    }

    #[test]
    fn spending_window_view_does_not_mutate_state() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        let first = client.spending_window(&user);
        let second = client.spending_window(&user);
        assert_eq!(first, second);
        assert_eq!(first.current_usage, 0);
    }

    #[test]
    fn spending_window_reports_usage_and_resets_at_boundary() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        client.set_spending_window(&10, &100);
        env.ledger().set_sequence_number(5);

        let items = Vec::from_array(&env, [10u32, 20]);
        assert_eq!(client.route_batch_for(&user, &items), 30);

        let window = client.spending_window(&user);
        assert_eq!(window.current_usage, 30);
        assert_eq!(window.reset_at, 15);

        // Just before the reset boundary the usage is still visible.
        env.ledger().set_sequence_number(14);
        assert_eq!(client.spending_window(&user).current_usage, 30);

        // At the boundary the window has elapsed and usage reads as zero.
        env.ledger().set_sequence_number(15);
        let reset = client.spending_window(&user);
        assert_eq!(reset.current_usage, 0);
        assert_eq!(reset.reset_at, 25);
    }

    #[test]
    fn spending_window_rejects_negative_limit() {
        let (_env, client) = setup(3);
        let result = client.try_set_spending_window(&10, &-1);
        assert_eq!(result, Err(Ok(BatchError::InvalidLimit)));
    }

    #[test]
    fn spending_window_enforces_limit() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        client.set_spending_window(&10, &25);
        let items = Vec::from_array(&env, [10u32, 20]);
        let result = client.try_route_batch_for(&user, &items);
        assert_eq!(result, Err(Ok(BatchError::SpendingLimitExceeded)));
        assert_eq!(client.spending_window(&user).current_usage, 0);
    }

    #[test]
    fn paused_takes_precedence_over_frozen() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        client.set_paused(&true);
        client.set_frozen(&user, &true);
        let items = Vec::from_array(&env, [1u32]);
        let result = client.try_route_batch_for(&user, &items);
        assert_eq!(result, Err(Ok(BatchError::RoutingPaused)));
    }

    #[test]
    fn paused_only_reports_routing_paused() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        client.set_paused(&true);
        let items = Vec::from_array(&env, [1u32]);
        let result = client.try_route_batch_for(&user, &items);
        assert_eq!(result, Err(Ok(BatchError::RoutingPaused)));
    }

    #[test]
    fn frozen_only_reports_user_frozen() {
        let (env, client) = setup(3);
        let user = Address::generate(&env);
        client.set_frozen(&user, &true);
        let items = Vec::from_array(&env, [1u32]);
        let result = client.try_route_batch_for(&user, &items);
        assert_eq!(result, Err(Ok(BatchError::UserFrozen)));
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(BatchError::EmptyBatch as u32, 1);
        assert_eq!(BatchError::BatchTooLarge as u32, 2);
        assert_eq!(BatchError::InvalidLimit as u32, 3);
        assert_eq!(BatchError::RoutingPaused as u32, 4);
        assert_eq!(BatchError::UserFrozen as u32, 5);
        assert_eq!(BatchError::SpendingLimitExceeded as u32, 6);
    }
}
