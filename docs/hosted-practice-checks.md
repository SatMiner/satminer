# Hosted practice checks

Run the public gateway smoke check from the project root using Node.js 20 or later.

```sh
node scripts/check-hosted-practice.mjs
```

The default run checks that `/health` reports server practice with live assets disabled, that a ledger read without a cookie is rejected, and that a cross-origin session request is rejected. The cross-origin probe sends an invalid session body so the check cannot create an account even if that guard is misconfigured. These checks do not create a session or submit an action.

Use `SATMINER_PUBLIC_URL` only to target an authorized SatMiner HTTPS deployment configured for server practice. The default is `https://satminer.io`.

## Simulated round and latency check

```sh
node scripts/check-hosted-practice.mjs --rounds 10
```

This opt-in run creates one anonymous practice session and commits 100 simulated base units per round. It checks the secure same-site session cookie, ledger debits and credits, action replay, settlement receipts, and session resume. It counts first-layer and later collapses separately. A run with no surviving layers has no successful extraction timing or replay result. The script never submits a token transaction or logs cookie values.

The output reports sample sizes and p50, p95, and maximum times for successful Commit and Extract responses. End-to-end timings cover the HTTP request and complete response. Gateway-to-origin timings come from `Server-Timing` when available. Neither timing includes the intentional round opening countdown, reads, or retry checks. Results reflect the caller's connection, region, and request load.
