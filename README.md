# XRP Agent Tollgate

Cloudflare Workers based `HTTP 402 Payment Required` gateway for machine-to-machine XRP access control.

## What it does

1. An agent requests a protected JSON feed.
2. The Worker answers with `402 Payment Required`.
3. The response includes:
   - destination wallet
   - required XRP amount in drops
   - one-time challenge ID
4. The buyer sends an XRPL payment and places the challenge ID in an XRPL memo.
5. The buyer retries the same HTTP request with:
   - `X-Payment-Hash: <xrpl transaction hash>`
   - `X-Payment-Challenge: <challenge id>`
6. The Worker verifies:
   - transaction validated on XRPL
   - `tesSUCCESS`
   - destination matches your wallet
   - delivered amount is high enough
   - challenge ID memo matches
   - transaction hash has not already been used
7. The Worker returns the JSON payload.

## Project layout

- `src/index.js`: Tollgate Worker logic
- `wrangler.toml`: Worker config
- `examples/buyer-agent.js`: Buyer-side 402 flow sample
- `examples/buyer-agent-xrpl.js`: Buyer agent that signs and submits XRPL payments

## Endpoints

- `GET /catalog`
- `GET /feed/whale-flows`
- `GET /feed/agent-reputation`
- `GET /feed/routing-hints`

## Environment

Update `wrangler.toml` or set secrets/vars in Cloudflare:

- `XRP_RPC_URL`: Rippled JSON-RPC endpoint
- `XRP_DESTINATION`: your receiving XRP wallet
- `PRICE_DROPS`: price in drops (`1000` = `0.001 XRP`)
- `CHALLENGE_TTL_SECONDS`: lifetime of the payment challenge

Create and bind a KV namespace named `PAYMENT_CACHE`.

## Local flow

Request without payment headers:

```powershell
curl http://127.0.0.1:8787/feed/whale-flows
```

After receiving the challenge, pay on XRPL with the challenge ID placed in a memo, then retry:

```powershell
curl http://127.0.0.1:8787/feed/whale-flows `
  -H "X-Payment-Hash: <XRPL_TX_HASH>" `
  -H "X-Payment-Challenge: <CHALLENGE_ID>"
```

## Important implementation note

Using only a transaction hash is replay-prone. This implementation binds every purchase to a short-lived challenge ID and requires that ID to be present in the XRPL transaction memo before unlocking the data.

## Product menu

`GET /catalog` returns the active products and their prices in drops.

Current built-in products:

- `whale-flows` - `1000` drops
- `agent-reputation` - `1500` drops
- `routing-hints` - `750` drops

Example requests:

```powershell
curl "http://127.0.0.1:8787/feed/whale-flows?window=15m&min_amount_drops=7000000"
curl "http://127.0.0.1:8787/feed/agent-reputation?address=rExampleAgentWallet123456789"
curl "http://127.0.0.1:8787/feed/routing-hints?market=xrpl&urgency=high"
```

## Buyer agent flow

The buyer agent follows a strict two-step protocol:

1. `GET /feed/<product>`
2. Read the `402` body and headers:
   - `pay_to`
   - `amount_drops`
   - `challenge_id`
3. Send an XRPL payment:
   - destination = `pay_to`
   - amount = `amount_drops`
   - memo = `challenge_id`
4. Retry the same HTTP request with:
   - `X-Payment-Hash`
   - `X-Payment-Challenge`
5. Receive the unlocked JSON feed.

Sample buyer script:

```powershell
$env:TOLLGATE_URL="http://127.0.0.1:8787/feed/whale-flows"
$env:XRPL_PAYMENT_HASH="<VALIDATED_XRPL_PAYMENT_HASH>"
node .\examples\buyer-agent.js
```

The sample script intentionally does not sign XRPL payments for you. In production, plug your own payment bot, signer service, wallet daemon, or custody layer into `submitXrplPayment()`.

## XRPL-powered buyer example

For a direct machine-to-machine purchase flow, use the XRPL-backed example:

```powershell
npm install
$env:TOLLGATE_URL="http://127.0.0.1:8787/feed/whale-flows"
$env:XRPL_SERVER="wss://s.altnet.rippletest.net:51233"
$env:XRPL_SECRET="<YOUR_TESTNET_SECRET>"
node .\examples\buyer-agent-xrpl.js
```

What it does:

1. Requests the protected feed
2. Receives the `402` challenge
3. Connects to XRPL over WebSocket
4. Signs and submits a `Payment` transaction
5. Encodes the challenge ID into `MemoData`
6. Waits for validation
7. Retries the HTTP request with the validated payment hash

Recommended usage:

- Use XRPL testnet first
- Fund a dedicated buyer wallet
- Keep the seller wallet separate from the buyer wallet
- Rotate credentials outside source control

## End-to-end contract

Seller Worker challenge:

```json
{
  "error": "payment_required",
  "asset": "XRP",
  "pay_to": "rYOUR_XRP_WALLET_ADDRESS",
  "amount_drops": "1000",
  "challenge_id": "3e7d7c25-7e89-4d9c-9c8a-91e4fd9cb0e4",
  "expires_at": "2026-05-02T12:00:00.000Z"
}
```

Buyer retry headers:

```http
X-Payment-Hash: <XRPL_TX_HASH>
X-Payment-Challenge: <CHALLENGE_ID>
```

Seller verification rules:

1. Challenge exists and is not expired
2. Challenge product matches requested product
3. Transaction is validated on XRPL
4. Transaction result is `tesSUCCESS`
5. Destination equals configured seller wallet
6. Delivered XRP amount is at least the listed price
7. Memo contains the exact challenge ID
8. Payment hash has not been spent before

Unlocked payload behavior:

- `whale-flows` filters deterministic sample flow data by query string
- `agent-reputation` computes a rule-based score from the requested identifier
- `routing-hints` returns deterministic route preferences from simple request parameters

## Production notes

- Keep prices in drops to avoid decimal ambiguity.
- Use short challenge TTLs to reduce replay windows.
- Treat each unlocked feed call as single-use unless you intentionally add a session layer.
- XRPL memo content is public. Do not place secrets in the memo.
- If you sell premium data, move `PRODUCT_CATALOG` payload generation behind a deterministic fetcher instead of hard-coded sample JSON.
- If you introduce external APIs later, preserve deterministic output shape even when the upstream source is unavailable.
- Do not use a hot production wallet secret in local scripts without an external secret manager or signing boundary.

## Testnet execution checklist

Use these steps in order on XRPL testnet before touching mainnet.

1. Install dependencies

```powershell
npm install
```

2. Create a Cloudflare KV namespace for payment cache

```powershell
npx wrangler kv namespace create PAYMENT_CACHE
```

3. Copy the returned namespace ID into `wrangler.toml`

4. Prepare a seller wallet

- Create or import a dedicated XRPL testnet wallet
- Put its classic address into `XRP_DESTINATION`
- Keep the seller wallet separate from the buyer wallet

5. Prepare a buyer wallet

- Fund an XRPL testnet wallet from the XRPL testnet faucet
- Export its seed into `XRPL_SECRET` or `XRPL_SEED`

6. Point both sides to testnet

- Worker RPC: set `XRP_RPC_URL` to a testnet JSON-RPC endpoint
- Buyer script: set `XRPL_SERVER` to the matching testnet WebSocket endpoint

Recommended testnet values:

```toml
XRP_RPC_URL = "https://s.altnet.rippletest.net:51234/"
XRP_DESTINATION = "rYOUR_TESTNET_SELLER_WALLET"
PRICE_DROPS = "1000"
CHALLENGE_TTL_SECONDS = "90"
```

```powershell
$env:XRPL_SERVER="wss://s.altnet.rippletest.net:51233"
$env:XRPL_SECRET="<YOUR_TESTNET_BUYER_SECRET>"
```

7. Start the Worker locally

```powershell
npx wrangler dev
```

8. Confirm the catalog is reachable

```powershell
curl http://127.0.0.1:8787/catalog
```

9. Run the XRPL-backed buyer example

```powershell
$env:TOLLGATE_URL="http://127.0.0.1:8787/feed/whale-flows"
node .\examples\buyer-agent-xrpl.js
```

10. Verify the happy path

- First HTTP call returns `402`
- Buyer sends XRPL payment with memo = `challenge_id`
- Transaction validates with `tesSUCCESS`
- Second HTTP call returns `200`
- Response JSON contains `paid_with` and unlocked `data`

11. Verify rejection cases

- Reuse the same `X-Payment-Hash` and expect rejection
- Omit `X-Payment-Challenge` and expect a fresh `402`
- Send too little XRP and expect `403 payment_invalid`
- Let the challenge expire and expect `403 challenge_missing_or_expired`

## Deployment order

Once testnet is clean, deploy in this order.

1. Create production KV namespace

```powershell
npx wrangler kv namespace create PAYMENT_CACHE
```

2. Update `wrangler.toml`

- Replace the placeholder KV namespace ID
- Set the production `XRP_DESTINATION`
- Set your chosen `PRICE_DROPS`
- Confirm `compatibility_date` is current enough for your runtime

3. Choose the XRPL network

- Mainnet RPC example: `https://s1.ripple.com:51234/`
- Mainnet buyer WebSocket example: `wss://s1.ripple.com`

4. Deploy the Worker

```powershell
npx wrangler deploy
```

5. Smoke test the deployed endpoint

```powershell
curl https://<your-worker-subdomain>/catalog
curl https://<your-worker-subdomain>/feed/whale-flows
```

6. Run a real end-to-end purchase against the deployed URL

- Use a small price first
- Confirm the 402 headers and body
- Confirm the XRPL payment memo matches the challenge
- Confirm the unlocked response arrives only once per payment hash

7. Tighten operations before public traffic

- Move secrets out of ad hoc shell history
- Add logging for failed verification reasons
- Decide retention period for payment hash cache
- Add rate limits if you expect challenge floods
- Replace sample deterministic payloads with your actual product logic

## Troubleshooting table

Use this table against the exact commands in the testnet checklist.

| Step | Symptom | Likely cause | What to check | Fix |
| --- | --- | --- | --- | --- |
| `npm install` | `Cannot find package 'xrpl'` or install fails | Dependencies not installed or registry/network issue | Confirm `package.json` includes `xrpl` and your shell has package registry access | Run `npm install` again on a network-enabled machine |
| `npx wrangler kv namespace create PAYMENT_CACHE` | Wrangler command not found | Wrangler not installed locally yet | Check whether `npx wrangler --version` works | Run `npm install` first, then retry with `npx wrangler ...` |
| `npx wrangler kv namespace create PAYMENT_CACHE` | Auth error from Cloudflare | Not logged into Cloudflare | Check `npx wrangler whoami` | Run `npx wrangler login` and retry |
| `npx wrangler dev` | Worker fails to start because KV binding is invalid | Placeholder namespace ID still in `wrangler.toml` | Open `wrangler.toml` and verify the `PAYMENT_CACHE` namespace ID | Replace the placeholder with the real namespace ID |
| `curl http://127.0.0.1:8787/catalog` | Connection refused | Wrangler dev server is not running or port changed | Check the terminal where `wrangler dev` is running | Restart `npx wrangler dev` and use the printed local URL |
| `curl http://127.0.0.1:8787/feed/whale-flows` | Returns `500 internal_error` immediately | Worker env vars are wrong or missing | Check `XRP_DESTINATION`, `XRP_RPC_URL`, and KV binding | Fix `wrangler.toml` vars and restart the Worker |
| `curl http://127.0.0.1:8787/feed/whale-flows` | Returns `402`, but no `challenge_id` in body | Unexpected code change or malformed response | Inspect `src/index.js` challenge response shape | Restore the `issuePaymentChallenge()` response contract |
| `node .\examples\buyer-agent-xrpl.js` | `Missing XRPL signer credentials` | `XRPL_SECRET` or `XRPL_SEED` not set | Check your environment variables in the same shell session | Set `XRPL_SECRET` or `XRPL_SEED` and rerun |
| `node .\examples\buyer-agent-xrpl.js` | Cannot connect to WebSocket server | Wrong `XRPL_SERVER` or network/firewall issue | Confirm testnet WebSocket URL | Set `XRPL_SERVER=wss://s.altnet.rippletest.net:51233` and retry |
| `node .\examples\buyer-agent-xrpl.js` | Payment submit fails before validation | Buyer wallet unfunded or secret invalid | Check the buyer wallet on XRPL testnet faucet or explorer | Fund the wallet again or replace the secret |
| `node .\examples\buyer-agent-xrpl.js` | Payment result is not `tesSUCCESS` | Insufficient balance, malformed transaction, or network mismatch | Inspect the reported XRPL transaction result code | Fund the buyer wallet, verify testnet endpoints, and retry |
| Buyer script second request | Returns `403 payment_invalid` with `destination_mismatch` | Seller wallet in Worker does not match the paid destination | Compare challenge `pay_to` with `XRP_DESTINATION` in Worker config | Update Worker config or pay the exact challenged destination |
| Buyer script second request | Returns `403 payment_invalid` with `amount_below_price` | Paid less than `amount_drops` | Compare XRPL payment amount to challenge amount | Resend with exact or higher drops amount |
| Buyer script second request | Returns `403 payment_invalid` with `challenge_memo_missing` | Challenge ID was not encoded into XRPL memo | Inspect the submitted transaction memo fields | Ensure the buyer script uses `MemoData = hex(challenge_id)` |
| Buyer script second request | Returns `403 payment_invalid` with `transaction_not_validated` | Retry happened before XRPL final validation | Check whether the transaction is still pending | Wait for validation and retry the HTTP request |
| Buyer script second request | Returns `403 payment_invalid` with `challenge_missing_or_expired` | Challenge TTL elapsed before payment retry | Compare current time to `expires_at` from the 402 response | Request a fresh challenge and pay again immediately |
| Buyer script second request | Returns `403 payment_invalid` with `payment_hash_already_spent` | Same payment hash reused | Check whether this transaction already unlocked a request | Send a new payment for a new challenge |
| Deployed Worker purchase | Returns `500 internal_error` only in deployed environment | Production env differs from local testnet env | Compare deployed vars and KV binding with local ones | Reconcile `wrangler.toml`, secrets, and namespace IDs before redeploy |
| Deployed Worker purchase | `402` works but unlock never succeeds | Mainnet/testnet mismatch between Worker RPC and buyer network | Check `XRP_RPC_URL`, `XRPL_SERVER`, and the actual network of the tx hash | Put both buyer and Worker on the same XRPL network |

## Quick debug sequence

When stuck, debug in this order:

1. `GET /catalog` works
2. `GET /feed/...` returns `402`
3. `challenge_id` exists
4. Buyer wallet is funded
5. Buyer submits payment with memo
6. XRPL tx result is `tesSUCCESS`
7. Worker and buyer are on the same network
8. Retry request includes both payment headers
9. Unlock returns `200`
