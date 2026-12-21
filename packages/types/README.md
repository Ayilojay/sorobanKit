# @refund/types

Shared TypeScript types and generated Soroban contract bindings for the refund contract.

## Smart Contract

### `get_refund_balance(user: Address, token: Address) -> i128`

Returns the refund balance for `user` in `token`.

> **Auth required:** `get_refund_balance` now calls `user.require_auth()`. Only the
> account holder (or a delegated signer) can query their own refund balance. Callers
> must supply a valid authorization entry for `user`; invoking without auth returns
> an auth error.

```ts
// The generated client requires the `user` auth entry to be present.
const balance = await contract.get_refund_balance({ user, token });
```

### `withdraw_refund` / `claim_all_refunds`

These already require auth and are unchanged.

## Versioned event schemas

Soroban events emitted by the contract are versioned so consumers can decode
payloads across contract upgrades. Each event symbol carries a `_v<N>` suffix
and the payload is a versioned struct. New versions are additive: the contract
emits the latest version, and consumers must continue to decode older versions.

### Payment events

| Symbol | Payload |
| --- | --- |
| `payment_v1` | `{ user: Address, token: Address, amount: i128 }` |
| `payment_v2` | `{ user: Address, token: Address, amount: i128, memo: Option<Bytes> }` |

### Refund events

| Symbol | Payload |
| --- | --- |
| `refund_v1` | `{ user: Address, token: Address, amount: i128 }` |
| `refund_v2` | `{ user: Address, token: Address, amount: i128, reason: Option<Bytes> }` |

### Admin / governance events

| Symbol | Payload |
| --- | --- |
| `admin_v1` | `{ action: Symbol, actor: Address }` |
| `admin_v2` | `{ action: Symbol, actor: Address, target: Option<Address> }` |

### Compatibility

- The `_v<N>` suffix is part of the event symbol; parsers should match on the
  base name and read the trailing version rather than matching exact strings.
- Payload fields are only ever added, never removed or reordered, so a decoder
  for `_v1` remains valid for `_v2` payloads (extra fields are ignored).
- Parser fixtures under the contract test suite cover both `_v1` and `_v2`
  symbols for payment, refund, and admin events.

## API and contract compatibility policy

This section is the single source of truth for how the public HTTP API, the
shared TypeScript types in this package, and the Soroban contract interface
(events, functions, error codes) may change. It reflects the current
implementation; where behavior differs by environment, that is called out
explicitly.

### What counts as a public contract

- **HTTP API** — request/response shapes, status codes, and error envelopes
  exposed by the backend service.
- **Shared types** — exported types and generated bindings in `@refund/types`.
- **Contract interface** — public contract functions, emitted event symbols and
  payloads, and numeric error codes.

Anything not listed above (internal modules, unexported helpers, log formats)
may change without notice.

### Compatibility rules

- **Additive by default.** New optional fields, new endpoints, new event
  versions, and new error codes may be added in a minor release. Existing
  fields are never removed, renamed, or reordered within a major version.
- **Breaking changes require a major version.** Removing/renaming a field,
  changing a field's type or meaning, tightening validation, or changing an
  error code's numeric value is breaking and must ship behind a new major
  version (or a new `_v<N>` event symbol for contract events).
- **Error codes are append-only.** Numeric codes are never reused or
  renumbered; retired codes stay reserved.
- **Auth requirements are part of the contract.** Adding `require_auth()` to a
  previously unauthenticated function is a breaking change for callers and must
  be documented in the changelog and reflected in regenerated bindings.

### Deprecation and rollout

1. **Announce** — document the deprecated field/function/event in this README
   and the changelog, naming the replacement and the target removal version.
2. **Support both** — keep the old and new shapes working simultaneously for at
   least one minor release. For events, emit the new `_v<N>` symbol while
   consumers continue to decode older versions.
3. **Remove** — remove the deprecated surface only in the next major version,
   after the support window has elapsed.

Rollout for contract changes: regenerate bindings from the compiled WASM,
commit them alongside the contract change, and let the ABI compatibility checks
(below) gate the release. Rollout for HTTP changes: deploy the additive change
first, then update clients; never require clients to upgrade before the server
accepts the new shape.

### Environment-specific behavior

- **Local / test** — the backend may run against a local Soroban network and
  stub auth; auth failures surface as contract errors rather than HTTP 401.
- **Staging / production** — `get_refund_balance` and withdrawal functions
  enforce `require_auth()`; callers must supply a valid authorization entry or
  receive an auth error. Error envelopes never include credentials, signing
  material, or private payloads.
- **Assumptions for integrators** — clients must tolerate unknown extra fields
  in responses and event payloads, and must not depend on field ordering in
  serialized payloads.

## Regenerating bindings

After contract changes, regenerate the TypeScript bindings so the client
invocation reflects the current auth requirements.

## ABI compatibility tests

The generated bindings are checked against the compiled WASM artifact so that
ABI drift (renamed functions, reordered arguments, changed events, or new/removed
error codes) fails CI instead of silently breaking consumers.

### What is compared

Bindings are generated from the compiled WASM and diffed against the checked-in
output in this package. The comparison covers:

- **Public functions** — names and presence.
- **Argument order** — positional argument names and order per function.
- **Events** — emitted event names and their field shapes.
- **Error codes** — numeric codes and their symbolic names.

Any mismatch between the freshly generated bindings and the checked-in output is
reported as a failure with the offending symbol.

### Consumer fixture

A small consumer fixture imports the generated bindings and is compiled and
decoded in CI. This proves the checked-in bindings are actually usable (typecheck
+ decode round-trip), not merely textually identical.

### Running the checks

```sh
# Regenerate bindings from the compiled WASM artifact
pnpm --filter @refund/types generate

# Compare generated output against the checked-in bindings
pnpm --filter @refund/types test:abi

# Compile and decode the consumer fixture
pnpm --filter @refund/types test:consumer
```

If `test:abi` reports a diff, regenerate the bindings and commit the updated
output together with the contract change that caused it.
