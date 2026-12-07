# Devnet funding and settlement test

The test runner exercises SOL and test USDC funding, Commit A+B, Extract A and B, on-chain checkpoint, and withdrawal of test WBTC. It uses fixed test liquidity and fresh mints. Jupiter routes on Solana mainnet, so the test uses a fixture liquidity co-signer. The player approves one transaction for the conversion, deposit, and session allocation. The swap deposits its full output through a temporary program-controlled SPL token account. The session allocates only the signed minimum and leaves any surplus available to withdraw. The runner checks the deposit receipt, replay rejection, slippage rollback and withdrawal.

The vault controls test WBTC. The owner can withdraw unlocked WBTC without an operator signature. An active session permits the operator to checkpoint only its allocated stake and reserved house WBTC. If the session expires before checkpointing, the owner can recover the original allocation. Off-chain wins are available to withdraw after checkpointing.

The test runs a private loopback HTTP API for round actions. Session admission reads finalized chain state and verifies the digest authorized by the player in the funding transaction. Commit and Extract update a durable ledger without RPC calls. There is no public browser pilot yet. The test uses deterministic round inputs to reproduce a known successful extraction. Deploying the test vault does not enable real-money rounds on SatMiner.

## Build and test without a validator

```sh
cargo build-sbf --manifest-path programs/devnet-vault/Cargo.toml -- --locked
npm ci --prefix scripts/devnet --ignore-scripts
npm --prefix scripts/devnet run flow -- --in-process "$PWD/programs/devnet-vault/target/deploy/satminer_devnet_vault.so"
```

Pass an absolute artifact path to the last command if the file was emitted elsewhere. The in-process test runs the compiled SBF program and SPL Token instructions. Its transaction signatures belong to that test runtime. The vault account and instruction layouts are documented in the [vault README](../programs/devnet-vault/README.md).

## Run against public devnet

Use a newly generated fee payer and program keypair stored outside the repo and funded with devnet SOL. The program build and setup require devnet rent and fees. The source includes a mainnet Portal WBTC exclusion, and the runner checks the public devnet genesis hash before using the payer.

```sh
solana --url https://api.devnet.solana.com --keypair "$DEVNET_PAYER" program deploy \
  --use-rpc --program-id "$DEVNET_PROGRAM_KEYPAIR" \
  --upgrade-authority "$DEVNET_PAYER" --fee-payer "$DEVNET_PAYER" "$VAULT_ARTIFACT"
npm --prefix scripts/devnet run flow -- --devnet "$DEVNET_PAYER" "$DEVNET_PROGRAM_ID"
```

The runner prints the test receipts and saves its generated public-devnet player key and journal in a private temporary directory for recovery. Keep the original signature if finality is interrupted. The runner exercises spending and withdrawal only with explicitly funded test accounts.

Sources: [Solana devnet and faucets](https://solana.com/developers/docs/references/clusters), [Jupiter swap network support](https://github.com/solana-foundation/solana-developer-platform/blob/main/.env.example).
