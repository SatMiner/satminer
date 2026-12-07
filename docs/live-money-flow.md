# SatMiner mainnet vault and money flow

The production-feature vault, funding transaction builder, live round service, and console are implemented in this branch. The release manifest stays blocked until the program and funded reserve are verified on Solana mainnet. The hosted console currently runs practice rounds.

## Fund the console

A user chooses SOL, USDC, or Portal WBTC. SOL and USDC use Jupiter Swap V2 with the exact legacy SPL Portal WBTC mint `3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh`. The unsigned transaction contains the swap, deposit, and optional round allocation. A wallet signs once. The interface shows the quoted and minimum WBTC, the amount allocated to rounds, and the SOL required for fees and account funding.

The vault creates an empty token account for each swap and requires its matching Finish instruction in the same transaction. Finish transfers the actual WBTC to the vault, returns temporary account rent, and records the owner and amount under a nonce-bound receipt. An unsuccessful swap, minimum-output check, or allocation rolls back the deposit. Network fees may still apply. Direct WBTC deposits use a checked SPL transfer and finalize against the exact signed transaction and token deltas.

Wallet holdings, withdrawable WBTC, and round allocations are separate. Preparing an amount changes none of them. A transfer only becomes final after the service validates its original signature and on-chain state. The service writes the signed transaction to durable storage before broadcast, and retries reuse those exact bytes. The browser can resume a pending receipt after reload in the same tab.

[Jupiter Swap V2 Build](https://developers.jup.ag/docs/swap/build) · [Solana transactions](https://solana.com/developers/docs/core/transactions)

## Commit, extract, and withdraw

The wallet binds a random session capability to a specific vault allocation. It authorizes only the bounded stake, house reserve, and expiry. Commit and Extract authenticate that capability and write the accepted action to the round ledger without a wallet request, swap, or Solana RPC call. Each action has a short acceptance window and a stable ID for retries. The ledger reserves the maximum payout when accepting the commitment.

Ending a session queues its checkpoint in the round journal. A separate worker builds and signs the settlement transaction with the scoped settlement key. The worker records the exact signed bytes before sending them and confirms the same signature after restart. It pauses new commitments if settlement readiness deteriorates. Finalized free funds can be withdrawn with the owner’s wallet approval, including while deposits and new allocations are paused.

The operator controls round timing and submits the on-chain checkpoint. Successful extraction receipts depend on that checkpoint. If the session expires without a checkpoint, the owner can recover the original allocation, and the house reserve becomes available again. The public practice verifier describes practice mechanics. The live round service has no independent randomness or on-chain ordering proof.

## Deployment configuration

Build the `mainnet-vault` feature as described in the [vault ABI](../programs/devnet-vault/README.md). Deploy with a dedicated funded payer, explicit program and buffer signers, and a distinct admin. Initialize the program paused. Fund the house reserve before enabling deposits. A maximum 0.001 WBTC pilot allocation reserves up to 0.01 WBTC through the service. Keep sufficient free reserve for the intended number of simultaneous sessions.

`node scripts/mainnet-bootstrap.mjs --help` documents the read-only status check and unsigned initialization and reserve instructions. The status command checks finalized rent, the exact mint, program hash, authority, balances and account locations. The tool accepts public keys and leaves signing and submission outside the tool.

The long-running origin uses a private persistent SQLite database on one host with Node 22.13 or newer. The operator provides the finalized mainnet RPC, Jupiter API key, configured public authority addresses, reviewed build byte count and SHA256, scoped settlement key file, and approved wallet exclusions file. The live origin listens on loopback. Its HTTPS gateway uses a project-specific proxy secret and verifies that the backend and public release refer to the same program ID. Only the scoped settlement key goes on the origin host.

The live origin variable names are `SATMINER_ENABLE_LIVE`, `SATMINER_LIVE_DB`, `SATMINER_LIVE_RPC`, `SATMINER_SETTLEMENT_KEY_FILE`, `SATMINER_SETTLEMENT_AUTHORITY`, `SATMINER_VAULT_PROGRAM`, `SATMINER_VAULT_ADMIN`, `SATMINER_UPGRADE_AUTHORITY`, `SATMINER_VAULT_SHA256`, `SATMINER_VAULT_BYTES`, `SATMINER_EXCLUSIONS_FILE`, `SATMINER_JUPITER_API_KEY`, and `SATMINER_LIVE_PROXY_KEY`. The Vercel gateway also needs `SATMINER_LIVE_ORIGIN` and the same proxy key.

Before publishing the verified manifest and opening deposits, verify the deployed loader authority, compiled bytecode, exact mint, funded reserve, and settlement signer. Simulate complete SOL and USDC transactions against the deployed vault and verify a capped round and owner withdrawal. The initial service keeps 512 historical session records per database, and stops admitting new funding at capacity. Plan archival before expanding the pilot.
