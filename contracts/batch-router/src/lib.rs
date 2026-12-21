#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, symbol_short, Env, Symbol, Vec};

/// Default maximum number of items allowed in a single batch.
pub const DEFAULT_MAX_BATCH_ITEMS: u32 = 100;

/// Default minimum number of items allowed in a single batch.
pub const DEFAULT_MIN_BATCH_ITEMS: u32 = 1;

/// Stable, versioned topic emitted when a timelocked routing-limit policy
/// change is applied. Payload is `(old_min, old_max, new_min, new_max)`.
pub const ROUTING_LIMITS_UPDATED_TOPIC: Symbol = symbol_short!("rlim_upd");

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchConfig {
    pub max_batch_items: u32,
}

/// Active routing limits, exposed as a single read-only view.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RoutingLimits {
    pub min_batch_items: u32,
    pub max_batch_items: u32,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum BatchError {
    EmptyBatch = 1,
    BatchTooLarge = 2,
    InvalidLimit = 3,
    BatchTooSmall = 4,
    InvalidLimitRange = 5,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    MaxBatchItems,
    MinBatchItems,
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

    /// Read-only getter exposing the configured minimum batch item count.
    pub fn min_batch_items(env: Env) -> u32 {
        Self::load_min_limit(&env)
    }

    /// Read-only getter exposing the active routing limits as a single view.
    pub fn routing_limits(env: Env) -> RoutingLimits {
        Self::load_limits(&env)
    }

    /// Apply a timelocked routing-limit policy change. The new bounds are
    /// validated as a single invariant before any state is written; on
    /// failure the stored limits are left untouched. Emits an event carrying
    /// both the previous and the new values.
    pub fn apply_routing_limits(
        env: Env,
        min_batch_items: u32,
        max_batch_items: u32,
    ) -> Result<RoutingLimits, BatchError> {
        let previous = Self::load_limits(&env);
        let next = Self::validate_limits(min_batch_items, max_batch_items)?;

        env.storage()
            .instance()
            .set(&DataKey::MinBatchItems, &next.min_batch_items);
        env.storage()
            .instance()
            .set(&DataKey::MaxBatchItems, &next.max_batch_items);

        env.events().publish(
            (ROUTING_LIMITS_UPDATED_TOPIC,),
            (
                previous.min_batch_items,
                previous.max_batch_items,
                next.min_batch_items,
                next.max_batch_items,
            ),
        );

        Ok(next)
    }

    /// Route a batch of items. Rejects oversized or empty batches before any
    /// state mutation occurs.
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

        // Only after validation do we perform state changes.
        let mut processed: u32 = 0;
        for item in items.iter() {
            processed = processed.saturating_add(item);
        }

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

    fn load_min_limit(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MinBatchItems)
            .unwrap_or(DEFAULT_MIN_BATCH_ITEMS)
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
    fn getters_expose_default_limits() {
        let (_env, client) = setup(0);
        assert_eq!(client.min_batch_items(), DEFAULT_MIN_BATCH_ITEMS);
        assert_eq!(client.max_batch_items(), DEFAULT_MAX_BATCH_ITEMS);
        let limits = client.routing_limits();
        assert_eq!(limits.min_batch_items, DEFAULT_MIN_BATCH_ITEMS);
        assert_eq!(limits.max_batch_items, DEFAULT_MAX_BATCH_ITEMS);
    }

    #[test]
    fn getters_expose_configured_limits() {
        let (_env, client) = setup(7);
        let limits = client.routing_limits();
        assert_eq!(limits.min_batch_items, DEFAULT_MIN_BATCH_ITEMS);
        assert_eq!(limits.max_batch_items, 7);
    }

    #[test]
    fn getters_reflect_post_update_state() {
        let (_env, client) = setup(5);
        let updated = client.apply_routing_limits(&2, &8);
        assert_eq!(updated.min_batch_items, 2);
        assert_eq!(updated.max_batch_items, 8);
        assert_eq!(client.min_batch_items(), 2);
        assert_eq!(client.max_batch_items(), 8);
        let limits = client.routing_limits();
        assert_eq!(limits.min_batch_items, 2);
        assert_eq!(limits.max_batch_items, 8);
    }

    #[test]
    fn accepts_valid_limit_pair() {
        let (_env, client) = setup(5);
        let updated = client.apply_routing_limits(&1, &4);
        assert_eq!(updated.min_batch_items, 1);
        assert_eq!(updated.max_batch_items, 4);
    }

    #[test]
    fn accepts_equal_limit_pair() {
        let (_env, client) = setup(5);
        let updated = client.apply_routing_limits(&3, &3);
        assert_eq!(updated.min_batch_items, 3);
        assert_eq!(updated.max_batch_items, 3);
    }

    #[test]
    fn accepts_boundary_limit_pair() {
        let (_env, client) = setup(5);
        let updated = client.apply_routing_limits(&1, &u32::MAX);
        assert_eq!(updated.min_batch_items, 1);
        assert_eq!(updated.max_batch_items, u32::MAX);
    }

    #[test]
    fn rejects_inverted_limit_pair_without_state_change() {
        let (_env, client) = setup(5);
        let result = client.try_apply_routing_limits(&6, &2);
        assert_eq!(result, Err(Ok(BatchError::InvalidLimitRange)));
        let limits = client.routing_limits();
        assert_eq!(limits.min_batch_items, DEFAULT_MIN_BATCH_ITEMS);
        assert_eq!(limits.max_batch_items, 5);
    }

    #[test]
    fn rejects_zero_min_without_state_change() {
        let (_env, client) = setup(5);
        let result = client.try_apply_routing_limits(&0, &5);
        assert_eq!(result, Err(Ok(BatchError::InvalidLimit)));
        assert_eq!(client.max_batch_items(), 5);
        assert_eq!(client.min_batch_items(), DEFAULT_MIN_BATCH_ITEMS);
    }

    #[test]
    fn rejects_zero_max_without_state_change() {
        let (_env, client) = setup(5);
        let result = client.try_apply_routing_limits(&1, &0);
        assert_eq!(result, Err(Ok(BatchError::InvalidLimit)));
        assert_eq!(client.max_batch_items(), 5);
        assert_eq!(client.min_batch_items(), DEFAULT_MIN_BATCH_ITEMS);
    }

    #[test]
    fn rejects_batch_below_min_limit() {
        let (env, client) = setup(5);
        client.apply_routing_limits(&3, &5);
        let items = Vec::from_array(&env, [1u32, 2]);
        let result = client.try_route_batch(&items);
        assert_eq!(result, Err(Ok(BatchError::BatchTooSmall)));
    }

    #[test]
    fn emits_old_and_new_values_on_update() {
        let (env, client) = setup(5);
        client.apply_routing_limits(&2, &8);

        let events = env.events().all();
        let last = events.last().expect("expected an event");
        let (contract_id, topics, data) = last;
        assert_eq!(contract_id, client.address);
        assert_eq!(topics.len(), 1);
        assert_eq!(topics.get(0), Some(ROUTING_LIMITS_UPDATED_TOPIC.into_val(&env)));
        let payload: (u32, u32, u32, u32) = data.into_val(&env);
        // Previous values (defaults) followed by the new values.
        assert_eq!(payload, (DEFAULT_MIN_BATCH_ITEMS, 5, 2, 8));
    }

    #[test]
    fn emits_previous_values_on_second_update() {
        let (env, client) = setup(5);
        client.apply_routing_limits(&2, &8);
        client.apply_routing_limits(&3, &9);

        let events = env.events().all();
        let last = events.last().expect("expected an event");
        let (_contract_id, _topics, data) = last;
        let payload: (u32, u32, u32, u32) = data.into_val(&env);
        assert_eq!(payload, (2, 8, 3, 9));
    }
}
