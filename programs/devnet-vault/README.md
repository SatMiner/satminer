# SatMiner vault

The default build escrows an isolated, eight-decimal SPL test mint and rejects Portal WBTC. Use an independently created fixture mint with its freeze authority unset. The `mainnet-vault` feature is a separate build restricted to the legacy SPL Portal WBTC mint `3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh`, with eight decimals and no freeze authority. Use a distinct program ID for each build.

## Accounts

- The default config PDA seeds are `["vault", operator, mint]`. The mainnet-feature config PDA seeds are `["vault-mainnet", mint]`.
- The vault is the SPL associated token account for the config PDA and the fixture mint. Create it before Initialize.
- A user PDA uses `["user", config, owner]`. The first Deposit pays its rent.

Pubkeys are raw 32-byte values and integers are unsigned 64-bit little-endian values.

| Account | Version | Size | Fields and byte offsets |
| --- | ---: | ---: | --- |
| Fixture config | 1 | 113 | operator 1, mint 33, vault ATA 65, free house reserve 97, total accounted vault funds 105 |
| Mainnet-feature config | 2 | 146 | admin 1, mint 33, vault ATA 65, free house reserve 97, total accounted vault funds 105, settlement authority 113, deposits and allocations paused flag 145 |
| User | 1 | 137 | config 1, owner 33, free funds 65, allocated stake 73, allocated house reserve 81, epoch 89, expiry slot 97, session digest 105 |
| Swap deposit receipt | 1 | 41 | owner 1, actual credited amount 33 |

## Instructions

All instruction data starts with a one-byte opcode and accepts only the exact length below. `S` denotes a signer and `W` a writable account.

| Opcode | Data after opcode | Accounts in order |
| --- | --- | --- |
| 0 Initialize fixture | Empty | operator SW, config W, mint, vault ATA, system program |
| 0 Initialize mainnet feature | Empty | admin SW, config W, mint, vault ATA, system program, Loader v3 ProgramData, settlement authority S |
| 1 Deposit | amount | owner SW, config W, user PDA W, owner WBTC ATA W, vault ATA W, mint, SPL Token program, system program |
| 2 Withdraw free funds | amount | owner S, config W, user PDA W, owner WBTC ATA W, vault ATA W, mint, SPL Token program, system program |
| 3 Fund house reserve | amount | admin or fixture operator S, config W, same signer's WBTC ATA W, vault ATA W, mint, SPL Token program |
| 4 Allocate session | stake, reserve, expiry slot, 32-byte session digest | owner S, config W, user PDA W |
| 5 Checkpoint and close session | epoch, final user amount | settlement authority or fixture operator S, config W, user PDA W |
| 6 Refund expired allocation | epoch | owner S, config W, user PDA W |
| 7 Begin swap deposit | nonce, minimum output, last valid slot | owner SW, config W, user PDA W, staging account W, vault ATA W, mint, SPL Token program, system program, receipt W, Instructions sysvar |
| 8 Finish swap deposit | nonce, minimum output, last valid slot | same as Begin swap deposit |
| 9 Set pause | one byte, 0 or 1 | admin S, config W |
| 10 Rotate settlement authority | Empty | admin S, config W, replacement settlement authority S |
| 11 Withdraw unallocated house reserve | amount | admin S, config W, admin's WBTC ATA W, vault ATA W, mint, SPL Token program |

Opcodes 9 through 11 are available in the mainnet feature. Initialize requires the canonical Loader v3 ProgramData upgrade authority to sign as admin. The separate settlement authority also signs at initialization and rotation. Initialization pauses deposits and new allocations. The pause leaves owner withdrawals, expired-session refunds, and existing settlement available. Admin withdrawal draws only unallocated house reserve into the admin's associated WBTC account.

Direct deposits transfer the exact amount from the signing owner's ATA. A swap deposit initializes an empty SPL token account, receives the swap output and credits the entire resulting amount to the owner if it meets the signed minimum. Begin requires a matching top-level Finish in the same transaction. Finish returns the staging rent to the owner and writes a permanent receipt to prevent nonce reuse. A failed minimum or late transaction rolls back the swap. Network fees may still apply.

The receipt PDA seeds are `["receipt", user PDA, nonce]`. The nonce is an eight-byte little-endian integer. The temporary account seeds are `["swap-stage", receipt PDA, owner]`. The slot deadline can be at most 300 slots ahead when the instructions execute. The owner funds the first user account and each receipt. A separate allocation in the same transaction can use the minimum guaranteed deposit or a smaller amount, leaving any surplus withdrawable.

Only the owner can allocate funds. The owner can keep free funds withdrawable while the settlement authority settles only the explicit session stake and reserved house liquidity. One allocation may be active per owner and vault. The default expiry is at most 9,000 slots in the future. The mainnet-feature limits are 100,000 atomic units of stake, 2,000,000 atomic units of house reserve, reserve at most twenty times stake, and 1,200 slots to expiry. The mainnet feature caps both individual deposits and the owner's combined free and allocated stake immediately after deposit at 200,000 atomic units. The application quote limit may be lower. Reconciled winnings remain withdrawable above the funding cap.

After expiry, the owner can refund the original stake and the reserved liquidity returns to the house. Off-chain winnings depend on the settlement authority's checkpoint before expiry.

Deposit and withdrawal retries use the original transaction signature until finality or definitive failure. Allocation epochs prevent stale or repeated checkpoints. Tokens sent directly into the vault do not produce ledger credit. The devnet fixture has no instruction to remove house reserve liquidity.

The live-binary checks use the same locally built SBF bytes in LiteSVM with a synthetic mint and loader authority. They do not start a validator or use network state.

```sh
cargo-build-sbf --manifest-path programs/devnet-vault/Cargo.toml --features mainnet-vault --sbf-out-dir /tmp/satminer-mainnet-sbf -- --locked
node scripts/devnet/check-mainnet-feature.mjs /tmp/satminer-mainnet-sbf/satminer_devnet_vault.so
```
