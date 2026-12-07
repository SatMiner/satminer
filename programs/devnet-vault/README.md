# SatMiner devnet vault

This program escrows an isolated, 8-decimal SPL test mint. It rejects the Portal WBTC mainnet mint. Use an independently created fixture mint with its freeze authority unset. The program has no general withdrawal or token authority for the operator.

## Accounts

- Config PDA seeds are `["vault", operator, mint]`.
- The vault is the SPL associated token account for the config PDA and the fixture mint. Create it before Initialize.
- A user PDA uses `["user", config, owner]`. The first Deposit pays its rent.

The fixed account ABI starts with version byte `1`. Pubkeys are raw 32-byte values and integers are unsigned 64-bit little-endian values.

| Account | Size | Fields and byte offsets |
| --- | ---: | --- |
| Config | 113 | operator 1, mint 33, vault ATA 65, free house reserve 97, total accounted vault funds 105 |
| User | 137 | config 1, owner 33, free funds 65, allocated stake 73, allocated house reserve 81, epoch 89, expiry slot 97, session digest 105 |
| Swap deposit receipt | 41 | owner 1, actual credited amount 33 |

## Instructions

All instruction data starts with a one-byte opcode and accepts only the exact length below. `S` denotes a signer and `W` a writable account.

| Opcode | Data after opcode | Accounts in order |
| --- | --- | --- |
| 0 Initialize | Empty | operator SW, config W, mint, vault ATA, system program |
| 1 Deposit | amount | owner SW, config W, user PDA W, owner WBTC ATA W, vault ATA W, mint, SPL Token program, system program |
| 2 Withdraw free funds | amount | owner S, config W, user PDA W, owner WBTC ATA W, vault ATA W, mint, SPL Token program, system program |
| 3 Fund house reserve | amount | operator S, config W, operator WBTC ATA W, vault ATA W, mint, SPL Token program |
| 4 Allocate session | stake, reserve, expiry slot, 32-byte session digest | owner S, config W, user PDA W |
| 5 Checkpoint and close session | epoch, final user amount | operator S, config W, user PDA W |
| 6 Refund expired allocation | epoch | owner S, config W, user PDA W |
| 7 Begin swap deposit | nonce, minimum output, last valid slot | owner SW, config W, user PDA W, staging account W, vault ATA W, mint, SPL Token program, system program, receipt W, Instructions sysvar |
| 8 Finish swap deposit | nonce, minimum output, last valid slot | same as Begin swap deposit |

Direct deposits transfer the exact amount from the signing owner's ATA. A swap deposit initializes an empty SPL token account, receives the swap output and credits the entire resulting amount to the owner if it meets the signed minimum. Begin requires a matching top-level Finish in the same transaction. Finish returns the staging rent to the owner and writes a permanent receipt to prevent nonce reuse. A failed minimum or late transaction rolls back the swap. Network fees may still apply.

The receipt PDA seeds are `["receipt", user PDA, nonce]`. The nonce is an eight-byte little-endian integer. The temporary account seeds are `["swap-stage", receipt PDA, owner]`. The slot deadline can be at most 300 slots ahead when the instructions execute. The owner funds the first user account and each receipt. A separate allocation in the same transaction can use the minimum guaranteed deposit or a smaller amount, leaving any surplus withdrawable.

Only the owner can allocate funds. The owner can keep free funds withdrawable while the operator settles only the explicit session stake and reserved house liquidity. One allocation may be active per owner and vault. The expiry must be at most 9,000 slots in the future. After expiry, the owner can refund the original stake and the reserved liquidity returns to the house. An expired session cannot be checkpointed by the operator. Off-chain winnings depend on the operator's checkpoint.

Deposit and withdrawal retries use the original transaction signature until finality or definitive failure. Allocation epochs prevent stale or repeated checkpoints. Tokens sent directly into the vault do not produce ledger credit. The devnet fixture has no instruction to remove house reserve liquidity.
