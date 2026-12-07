# SatMiner mainnet canary

Use two fresh operator-controlled test wallets, one for SOL and one for USDC. Use a capped amount, the verified Portal WBTC vault, and an access-restricted origin with its own persistent journal. The public release manifest can stay blocked during the canary. When the vault is paused, the on-chain program rejects funding even from a private origin. If the operator separately authorizes the live test, briefly open the vault and restrict access to the test origin. On-chain instructions are public during this window. Reapply the vault pause after testing.

## Check and simulate

Run `node scripts/mainnet-canary.mjs --help`. Supply the public deployment program, payer, admin, and settlement addresses plus the permanent exclusions file. Supply the current upgrade authority if it differs from the admin. Keep the RPC URL and Jupiter API key in the environment.

- `status` checks finalized deployment bytes and authorities, Portal WBTC ownership and backing, free WBTC reserve and the settlement signer’s SOL. `readyForPrivateCanary` covers these prerequisites. `readyToSimulate` also requires the vault to accept deposits. Neither verifies that the private origin is ready or changes configuration.
- `simulate` takes `--sol-owner`, `--usdc-owner`, `--sol-amount` in lamports, and `--usdc-amount` in six-decimal USDC atoms. It uses the normal live funding controller and composer for both assets, checks the unsigned transactions and returns approval count, estimated and minimum WBTC, allocation, fees, and timing. Use only the designated, funded test wallets. An accepted simulation does not move funds.

## Run privately and collect evidence

The live gateway currently pins the browser origin to `satminer.io`. A stock Vercel preview does not exercise it. Use a verified, private gateway with the same live controller and composer. Signed wallet transactions and checkpointing are separate operator actions outside this script.

For each test wallet, use the fresh first session and first round. Get the deposit transaction from the private gateway, approve the single wallet request, and wait until the deposit receipt is finalized. Commit one test position and extract when the server reports the round active. If it collapses before extraction, record this as a failed attempt and retry with a fresh test wallet. End the round session and wait for the settlement signature to finalize. Withdraw the entire available balance, including any deposited WBTC above the signed minimum. Wait for the withdrawal to finalize.

If using the private API directly, use `/api/live/prepare` then `/api/live/submit` for the one-approval deposit and withdrawal. The deposit’s session digest binds the wallet-approved allocation to the browser’s session token. After deposit finality, open the session using `/api/live/session` and track its state through `/api/live/snapshot`. Send Commit, Extract and Close to `/api/live/actions` using the same session token. Record `/api/live/receipt` finality for each funding, settlement, and withdrawal before progressing. The checked-in wallet client handles session capability generation and preserves the exact transaction message across wallet approval.

Record each Commit, Extract, and Close response’s `receipt` fields from the private gateway plus client-observed `elapsedMs`. Store only the receipt fields below. The authorization token, signed transaction bytes, wallet seed and any credentials should remain outside the evidence file.

The example values below show the format. Substitute real amounts, time, addresses, and signatures. An optional second extraction is allowed when both positions are committed and no other credit intervenes.

```json
{
  "schema": 1,
  "program": "PROGRAM_PUBLIC_KEY",
  "flows": [
    {
      "asset": "SOL",
      "owner": "SOL_CANARY_PUBLIC_KEY",
      "inputAtoms": "10000000",
      "depositSignature": "DEPOSIT_TX_SIGNATURE",
      "settlementSignature": "SETTLEMENT_TX_SIGNATURE",
      "withdrawalSignature": "WITHDRAWAL_TX_SIGNATURE",
      "commit": { "requestId": "commit-id", "action": "commit", "acceptedAt": 1790000000000, "roundId": "1", "balanceAfter": "900", "elapsedMs": 125 },
      "extracts": [
        { "requestId": "extract-id", "action": "extract", "acceptedAt": 1790000003200, "roundId": "1", "position": "A", "paid": "105", "balanceAfter": "1005", "elapsedMs": 132 }
      ],
      "close": { "requestId": "close-id", "action": "close", "acceptedAt": 1790000003600, "balanceAfter": "1005", "elapsedMs": 100 }
    },
    { "asset": "USDC", "owner": "USDC_CANARY_PUBLIC_KEY", "inputAtoms": "3000000" }
  ]
}
```

Fill the same signature and action fields for the USDC flow. Run `verify` with the two public wallet addresses and `--evidence /absolute/path/to/evidence.json`. It verifies the three finalized signatures per wallet, the single-signer swap and allocation, exact Portal WBTC credited, checkpoint amount, full return to the owner, and the recorded ledger arithmetic. The round timing and acceptance times come from the private origin and client recordings. They are evidence for the canary and do not independently prove fairness or latency for other users.
