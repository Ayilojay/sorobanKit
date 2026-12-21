# Contract Storage and Record Lifecycle

This document is the canonical reference for how on-chain contract storage and off-chain record lifecycles work across this repository. It covers:

- The Soroban storage cost model (rent, TTL, archival, restoration).
- The storage keys and durability classes used by each Rust contract.
- The lifecycle states and boundary conditions of every persisted record type.
- Environment-specific behavior (RPC URLs, network passphrases, cache TTLs).
- Assumptions that affect clients and operators.

It is kept in sync with the code by `tests/contract-storage-lifecycle.test.js`, which asserts that the documented keys, states, and constants match the implementation. If you change any of the referenced code, update this document and the test together.

---

## 1. Soroban storage cost model

Stellar's Soroban smart-contract host provides three storage durability classes. Each has different cost and retention characteristics:

| Durability | Persistence | Rent | Typical use |
| --- | --- | --- | --- |
| **Instance** | Stored with the contract instance; loaded on every invocation. | Paid by the contract's instance rent; must be extended as a unit. | Small, frequently-read config (admin, counters, schema version, batch limits). |
| **Persistent** | Stored as individual ledger entries keyed by `(contract, key)`. | Paid per entry; each entry has its own TTL. | Long-lived records that must survive independently (e.g., per-record state). |
| **Temporary** | Stored as individual ledger entries, but not archived — entries are simply deleted on expiry. | Cheapest; no restoration path. | Short-lived caches, nonces, ephemeral flags. |

### Who pays rent

Rent is paid by the **contract's balance** in the Soroban host. In practice this means:

- The contract account (or the sponsor that funds it) must hold enough XLM to cover rent for its instance and persistent entries.
- If rent is not extended before the TTL elapses, the entry (or the whole instance) is **archived** (persistent/instance) or **deleted** (temporary).
- Operators are responsible for funding contracts and for calling TTL-extension entry points (or running a keeper) before expiry.

### TTL extension responsibility

- **Instance storage**: TTL is extended whenever the contract is invoked and the host decides to extend, or explicitly via `env.storage().instance().extend_ttl(...)`. Contracts in this repo that rely on instance storage must be invoked (or have a keeper call a no-op entry point) before the instance TTL lapses.
- **Persistent storage**: Each entry's TTL must be extended individually via `env.storage().persistent().extend_ttl(key, threshold, extend_to)`. Contracts that write persistent entries are responsible for extending them on write or on a periodic "touch" call.
- **Temporary storage**: No extension is required for correctness; entries vanish on expiry by design.

### Expiry, archival, and recovery

- **Instance expiry**: The contract instance is archived. Reads and writes fail until the instance is **restored** via a `RestoreFootprint` operation (Soroban RPC `restoreFootprint` / `simulateTransaction` with restore). After restoration, the contract resumes normal operation.
- **Persistent entry expiry**: The individual entry is archived. Any read of that key fails (or returns missing) until the entry is restored with `RestoreFootprint`. Writes to an archived key also require restoration first.
- **Temporary entry expiry**: The entry is deleted. There is no restoration; the contract must treat a missing temporary entry as the default/empty state.

**Operator guidance**: monitor contract TTLs (via Soroban RPC `getLedgerEntries` / `getContractData` TTL fields) and extend before expiry. Restoration is possible but costs fees and requires a transaction; it is not a substitute for proactive extension.

---

## 2. Contract storage keys and durability

### 2.1 `payment_router` (`payment_router/src/lib.rs`)

- **Schema version**: stored in **instance** storage under the schema-version key. `SCHEMA_VERSION` is the current version constant; `migrate` reads the stored version and upgrades in place. Because it lives in instance storage, it is loaded on every invocation and shares the instance TTL.
- **TTL extension**: the router extends instance TTL on write paths so that active contracts do not archive between payments. Persistent entries written by the router are extended on write.
- **Durability**: configuration and version live in instance storage; per-payment records (where present) live in persistent storage so they survive independently of instance rent cycles.

> Assumption for clients: a read of router state after a long idle period may require the instance to be restored first. Clients should surface restoration errors distinctly from "not found".

### 2.2 `governance` (`contracts/governance/src/lib.rs`)

Governance uses **instance** storage for its admin lifecycle:

- `Admin` — the current administrator address.
- `PendingAdmin` — a nominated successor, set by the current admin.
- `PendingAdminUnlock` — the ledger/timestamp at which the pending admin may be accepted (a timelock on admin transfer).

Lifecycle:

1. Admin nominates a successor → `PendingAdmin` is set and `PendingAdminUnlock` is recorded.
2. Before the unlock time, acceptance is rejected (boundary condition: acceptance at exactly the unlock ledger/time is allowed).
3. After the unlock time, the pending admin accepts → `Admin` is replaced, and `PendingAdmin` / `PendingAdminUnlock` are cleared.
4. The current admin may cancel a pending nomination, clearing both keys.

Because these keys are in instance storage, they share the instance TTL. If the governance instance archives, admin operations fail until restoration.

### 2.3 `batch-router` (`contracts/batch-router/src/lib.rs`)

- `DataKey::MaxBatchItems` is stored in **instance** storage. It bounds the number of items accepted in a single batch call.
- Boundary condition: a batch with more than `MaxBatchItems` items is rejected; a batch with exactly `MaxBatchItems` items is accepted.
- Because it is instance storage, it is read on every batch invocation and shares the instance TTL.

---

## 3. Off-chain record lifecycle

### 3.1 `stellar-payment-platform` contract service (`src/services/contractService.js`)

- **Instance storage reads**: the service reads contract instance data via Soroban RPC (`getLedgerEntries` / contract data queries) to surface on-chain state to API clients.
- **Cache**: reads are cached in-process for **5 minutes** (`CACHE_TTL_MS = 5 * 60 * 1000`). This means API responses derived from contract state may be **up to 5 minutes stale**.
- **RPC / network defaults**: the service defaults to the network's public Soroban RPC endpoint and the corresponding network passphrase when environment variables are not set. See §4 for the exact defaults.

> Assumption for clients: do not treat cached contract status as authoritative for time-sensitive decisions (e.g., confirming a just-submitted transaction). Use the transaction's own status or bypass the cache.

### 3.2 `WebhookEvent` (`prisma/schema.prisma`)

`WebhookEvent` records the delivery lifecycle of outbound webhooks. Status values:

| Status | Meaning |
| --- | --- |
| `pending` | Event persisted, awaiting delivery. |
| `delivered` | Delivery succeeded (2xx response). |
| `failed` | A delivery attempt failed; eligible for retry. |
| `dead_letter` | Retries exhausted; requires operator intervention. |

Transitions:

- `pending → delivered` on successful delivery.
- `pending → failed` on a failed attempt.
- `failed → delivered` on a successful retry.
- `failed → dead_letter` when the retry budget is exhausted.
- `dead_letter` is terminal for automatic processing; operators may replay manually, which returns the record to `pending`.

**Indexes**: the schema indexes `WebhookEvent` by status and by creation time to support retry sweeps and retention cleanup.

**Retention**: delivered and dead-lettered events are subject to retention cleanup; operators should treat `dead_letter` rows as an alerting signal rather than silently deleting them.

**Boundary conditions**:

- A `delivered` event is not retried automatically.
- A `dead_letter` event is not retried automatically; replay is an explicit operator action.
- Replay of a `dead_letter` event resets it to `pending` and re-enters the normal retry flow.

---

## 4. Environment-specific behavior

| Setting | Testnet default | Mainnet default | Override |
| --- | --- | --- | --- |
| Soroban RPC URL | `https://soroban-testnet.stellar.org` | `https://mainnet.sorobanrpc.com` (or configured provider) | `SOROBAN_RPC_URL` |
| Network passphrase | `Test SDF Network ; September 2015` | `Public Global Stellar Network ; September 2015` | `NETWORK_PASSPHRASE` |
| Contract service cache TTL | 5 minutes | 5 minutes | `CONTRACT_CACHE_TTL_MS` (if set) |

- The network passphrase **must** match the RPC network; a mismatch causes signature verification failures that surface as opaque transaction errors. Always set both together.
- Cache TTL is identical across environments by default; operators may shorten it in production if staleness is unacceptable.

---

## 5. Assumptions affecting clients and operators

1. **Cached contract status may be up to 5 minutes stale.** Do not use cached reads to confirm freshly submitted transactions.
2. **Expired entries require restoration before reads.** A missing/archived read is not equivalent to "record does not exist"; clients should distinguish restoration errors from not-found.
3. **Temporary storage has no recovery path.** Treat missing temporary entries as default state.
4. **Rent is funded by the contract.** Operators must monitor and extend TTLs; archival is recoverable but costs fees and downtime.
5. **Network passphrase and RPC URL must be configured together.** Mismatches produce confusing signature errors.
6. **`dead_letter` webhook events require operator action.** They are not retried automatically and should trigger alerting.
7. **Admin transfer in governance is timelocked.** Acceptance before `PendingAdminUnlock` is rejected; clients must respect the unlock time.

---

## 6. Keeping this document accurate

`tests/contract-storage-lifecycle.test.js` asserts that:

- The `WebhookEvent` status values in `prisma/schema.prisma` match the table in §3.2.
- The `DataKey` variants referenced in the Rust contracts (including `MaxBatchItems`) exist in the source.
- The `contractService` cache TTL constant matches the documented 5 minutes.
- The documented network passphrase defaults match the service defaults.

If you change any of these, update this document and the test in the same change.