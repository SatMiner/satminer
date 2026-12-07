# SatMiner

[SatMiner](https://satminer.io) is a Bitcoin-themed mining protocol preview with two-position practice rounds. The homepage visualizes confirmed Bitcoin block hashes and shows recent unconfirmed transactions from the public mempool. Practice uses simulated WBTC.

- [Open the console](https://satminer.io/mine)
- [Verify a practice outcome](https://satminer.io/verify)
- [Download the brand kit](https://satminer.io/brand)

## Run locally

Requires Node.js 20 or newer.

```sh
npm start
npm test
npm run check
```

Open http://127.0.0.1:4173. The local server defaults to shared practice with a durable ledger. Add `?mode=local` to `/mine` for browser practice. `PORT` sets the local port. `SATMINER_LEDGER_FILE` can point to a different file for the single-writer practice ledger.

## Practice rounds and verification

Both positions share the same round. The server checks maximum payouts against the available simulated reserve before accepting a commit. Extraction records the receipt and credits the balance together. Retries use a request identifier to avoid charging twice.

[Round calculation](lib/round-math.mjs) includes the SHA-256 draw, collapse threshold, multiplier curve, and fixed-point cap rounding. The verifier recomputes a recorded layer from its input. This checks the calculation. Independent proof of input selection and complete round history requires additional evidence. Practice rounds never transfer or issue BTC or WBTC.

## Hosting

`node scripts/build-vercel.mjs` builds the public files. Vercel serves the clean page URLs and read-only Bitcoin and WBTC data. The hosted console uses explicitly labeled browser practice. A durable ledger host is required for public server-backed practice.

The Bitcoin cube and grid display the selected block hash from [mempool.space](https://mempool.space/docs/api/rest). The transaction sample and WBTC price feed have separate read-only APIs. Neither can affect commitments, extractions or practice outcomes.

The bundled Geist fonts and Three.js retain their original notices in `app/fonts` and `app/vendor`.
