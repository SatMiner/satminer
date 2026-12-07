# SatMiner wallet and settlement design

SatMiner currently reads finalized wallet holdings and offers wallet-to-wallet swaps. The hosted rounds use simulated WBTC. Live deposits, rounds, and withdrawals require a Solana vault program, a separate WBTC ledger, and the verification below.

## What the user sees

| Surface | Display | Action |
| --- | --- | --- |
| Wallet | Connected address and Solana mainnet holdings in Portal WBTC, SOL, and USDC. Show when balances were read. | Connect, switch accounts, refresh, or disconnect. |
| Console | SatMiner funds available to commit, funds in open positions, and transfers awaiting confirmation. Mark how much can be withdrawn on-chain. | Deposit, commit or extract, withdraw. |
| Deposit | One ticket. Choose WBTC, SOL, or USDC, enter an amount, and display the resulting WBTC, minimum credit, and fees inline. | One wallet approval per deposit, including an explicitly chosen session allocation if the user enables it. |
| Withdrawal | Spendable on-chain WBTC, amount, fee, and the connected wallet's destination. | Approve a transfer to the owner's associated WBTC account. |
| Activity | Deposits, round receipts, checkpoints, and withdrawals. Each settled transfer links to the Solana transaction. | Resume a pending transfer after reload using its original receipt. |

Display wallet holdings separately from the SatMiner balance. A confirmed swap to the wallet leaves the SatMiner balance unchanged. A deposit shows **Confirming** until the backend validates the finalized receipt. Then show **Credited** and the amount available for a round. A withdrawal awaiting confirmation keeps its original transaction visible. Restore the amount to the balance only once the transfer's failure is definitive. Show unavailable wallet reads separately from zero balances.

## One transaction for funding

- Use the exact Portal WBTC mint `3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh`, eight decimals, and the SPL Token program. Bind funding to the verified cluster and deployed SatMiner program in the release manifest.
- WBTC deposits use a wallet-signed vault instruction that transfers the exact amount with `TransferChecked` and writes a deposit receipt. The receipt binds owner, mint, nonce, amount, and program.
- For SOL or USDC, build the Jupiter Swap V2 route with a fixed WBTC output and an intent-specific program-owned WBTC staging account. Put the swap and SatMiner deposit instructions in the same wallet-approved transaction. The deposit instruction checks owner and nonce, deadline, exact account owner and mint, and actual WBTC received against the displayed minimum. Credit the increase from the verified initial balance. This avoids crediting unsolicited transfers. Move the received WBTC into the vault and issue the receipt in the same transaction. A failed deposit reverses both balance movements, with network fees still possible.
- A wallet connection shares an address. Use a one-time, expiring Sign In With Solana challenge to authenticate the owner for persistent live sessions. The signed transaction authorizes the money movement. Wallet discovery and reading balances require no transaction approval.
- The reconciler checks finalized Solana data and the vault balance change. Deduplicate by cluster, program, and intent nonce, and by transaction signature and event index. A browser callback may prompt reconciliation. The receipt and transfer on-chain determine when to credit and how much.

Sources: [Jupiter Swap V2 Build](https://developers.jup.ag/docs/swap/build), [Solana transactions](https://solana.com/developers/docs/core/transactions), [Solana wallet authentication](https://solana.com/developers/docs/frontend/messages-and-auth).

## Instant rounds and withdrawable balances

Use a program-controlled customer vault and a funded house reserve. Keep the live ledger in a durable, transactional database with an append-only journal and integer WBTC base units. Practice sessions stay in their own ledger and cannot create real credits.

In the first devnet pilot, a user can sign a short-lived session allocation with a maximum loss, per-position limit, and expiry. Bind it to the owner's wallet, the program, and a scoped session key. Within that allocation, Commit and Extract use a signed, expiring request identifier to acknowledge a durable ledger write without a fresh wallet popup, chain confirmation, or swap. Before accepting Commit, lock the stake and reserve the maximum additional payout. Extract, collapse, or refund releases those amounts exactly once. The database transaction returns the same receipt on retry.

Checkpoints move settled round results to the on-chain withdrawable balance. The on-chain session allocation and its corresponding internal balance represent the same WBTC. Reconcile without double-counting. Verified assets must cover free customer balances, withdrawal holds, and maximum open obligations, including any settlement refunds.

Owners can withdraw finalized free WBTC to their associated account even when new deposits and rounds are paused. Until checkpointed, session funds and off-chain winnings depend on operator settlement. The first pilot must disclose that dependency. Automatic withdrawal of the latest off-chain balance during an operator outage would require a separate on-chain dispute mechanism. A withdrawal holds the amount once and tracks the same transaction across retries. If the confirmation response is lost, reconcile that signature before releasing the hold or building a replacement.

## Round fairness

Publish the round rules, input commitment, and ordering policy before taking stakes. Record the accepted layer and action sequence in signed durable receipts. A seed commitment can prove consistency with the later reveal. Independent randomness and verifiable action ordering are required to substantiate a broader fairness claim. Specify the refund behavior for a missing randomness input or a failed round checkpoint.

## Checks before accepting mainnet funds

1. Deploy an isolated version to public Solana devnet with test assets. Exercise direct deposits, atomic swap-and-deposit using route fixtures, both positions, and withdrawal from finalized funds. Separately simulate SOL and USDC mainnet routes against the verified vault accounts.
2. Verify malformed or expired quotes, slippage, wrong mint, bounced transaction, duplicate receipt, unsolicited transfers, and replayed authorization. Exercise concurrent Commit and Withdraw, reserve exhaustion, reconnect, and recovery after a service crash.
3. Demonstrate reconciliation from the chain and a ledger restore. Check that the withdrawal path for finalized funds works during an operator outage and that the relayer cannot redirect or sweep idle user funds.
4. Review the vault program, session permissions, solvency, randomness, and withdrawal path independently. Publish program IDs, build artifacts, and the operator's permissions. Confirm market eligibility for real-money rounds before enabling them.
5. Fund the house reserve, verify the deposit destination, and begin with a capped release. Keep user-facing status and transaction history accurate during downtime and payout delays.
