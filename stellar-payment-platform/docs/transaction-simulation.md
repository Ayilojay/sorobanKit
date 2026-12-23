# Transaction Simulation API

`POST /api/v1/payments/simulate` builds and simulates the payment router's
`route_payment` invocation against the configured Soroban network. It is
read-only: the endpoint does not sign, submit, or persist the transaction.

## Authentication

Send a valid API key using `X-API-Key`. The key must have the `write` scope;
the platform's legacy admin key is also accepted. A missing or invalid key
returns `401`, and a key without the required scope returns `403`.

## Request

```http
POST /api/v1/payments/simulate
Content-Type: application/json
X-API-Key: <api-key>
```

```json
{
  "sender": "G...",
  "recipient": "G...",
  "token_address": "C...",
  "amount": "25000000"
}
```

`amount` is a positive integer string in the token's smallest units (stroops
for Stellar assets). It is bounded to the positive `i128` range used by the
contract. The API uses the configured `CONTRACT_ID`, RPC URL, and network
passphrase; callers cannot select a different network or contract.

## Responses

A successful preflight returns the minimum resource fee (when provided by
Soroban RPC), resource cost, and simulation ledger:

```json
{
  "success": true,
  "data": {
    "status": "ready",
    "function": "route_payment",
    "minimum_fee_stroops": "100",
    "latest_ledger": 12345
  }
}
```

Expected on-chain rejections are returned as `200` with
`data.status: "rejected"` and a stable failure code. For example, insufficient
token balance returns `INSUFFICIENT_BALANCE`; transaction fee failures return
`INSUFFICIENT_FEE`. Contract validation failures include codes such as
`LIMIT_EXCEEDED`, `AMOUNT_BELOW_MINIMUM`, and `TOKEN_BLOCKED`.

Malformed fields return `422 VALIDATION_FAILED`. Missing contract
configuration returns `503 SERVICE_UNAVAILABLE`; an unavailable or invalid
Soroban RPC response returns `502 UPSTREAM_ERROR`.

Simulation is a snapshot of current ledger state. A `ready` result is not a
guarantee that a later wallet-signed transaction will succeed: balances,
contract state, and fee requirements can change before submission.

## Configuration

- `CONTRACT_ID`: deployed payment-router contract address.
- `SOROBAN_RPC_URL`: Soroban RPC endpoint (defaults to Stellar testnet).
- `NETWORK_PASSPHRASE`: configured Stellar network passphrase (defaults to
  Stellar testnet).
