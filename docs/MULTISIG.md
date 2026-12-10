# Multisig

Ratchet's contracts answer to a multisig instead of the treasury's hot key: two of three owners must approve every change to the index launchers and the prop AMM hooks. The treasury key, which lives in the deployment so the agent can trade, can no longer change what those contracts allow or who runs them.

| | |
|---|---|
| Multisig | [`0xB19DB3043423AC4A61001fe993deCF3a2d2b28d0`](https://robinhoodchain.blockscout.com/address/0xB19DB3043423AC4A61001fe993deCF3a2d2b28d0), the same address on Robinhood Chain and Elysium |
| Kind | Safe v1.4.1 (SafeL2 `0x29fc…C762`, factory `0x4e1D…ec67`, fallback handler `0xfd07…Ec99`, MultiSendCallOnly `0x9641…02e2`, all deployed by Safe on both chains) |
| Owners | `0x5C6Ff916202218afA229ED84bdE2716982fa9e1d`, `0x4b4f874a9a1155B46519744579bC70660b368689`, `0xF9922f4C3cc1Ecc3F95961f60DB6A8706dA09963` |
| Approvals needed | 2 of 3 |
| Status | **In charge on both chains since 2026-12-10.** The owners' approval ran on Robinhood Chain in [`0x6322…f355`](https://robinhoodchain.blockscout.com/tx/0x632222887a3b67ea353120eff4217dc2a3cceec4b08098b8e3245d626ffdf355) and on Elysium in [`0x2314…66aa`](https://elyscan.live/tx/0x2314becf283b6a5b1080780a794d037b12aef202975699ebc23671cfb7d966aa). |

The multisig owns, on each chain: the index launcher, the first index launcher (Bellows Core) and the prop AMM hook. The treasury still receives the protocol fees (the launchers' `treasury` setting is unchanged), anyone can still pay them out with `claimProtocol`, and the prop AMM's operator key can still pause quoting at once (`pause` is the operator's). What moves to the owners: index assets and terms, pausing index launches, the prop AMM's limits, operator, deposits and withdrawals, and handing the contracts on.

## Approving

Owners approve on the site's Multisig page (`/#/safe`) with MetaMask or Rabby: the page asks the wallet to switch to the right chain and to sign a "SafeTx" message (EIP-712, no gas). The server keeps a signature only if it recovers to an owner. Once two owners have approved, an admin runs it with `safeExec`; the treasury sends it and pays the gas. Safe's own web app does not list these chains, so the page does what it would do: the same message, the same hash (checked against the multisig's `getTransactionHash` by `npm run safe-test`).

## Admin actions

```
POST /api/admin {"action":"safeStatus","chain":"robinhood"}
POST /api/admin {"action":"safeCreate","chain":"robinhood","args":{"send":true}}        owner action
POST /api/admin {"action":"safeHandOver","chain":"robinhood","args":{"send":true}}      owner action
POST /api/admin {"action":"safeExec","chain":"robinhood","args":{"id":"…","send":true}}
```

- `safeCreate`: the treasury creates the multisig through Safe's factory (the address follows from the owners, the threshold and salt 0).
- `safeHandOver`: the treasury names the multisig as the next owner of every contract it still owns (`transferOwnership`), and proposes to the multisig to accept them all in one transaction (`acceptOwnership` through MultiSendCallOnly). The whole handover is simulated first, the treasury's steps and then the multisig's.
- `safeExec`: runs a proposal once enough owners approved it, after checking the signatures again and that it is the multisig's turn (nonce).
- Every other owner action takes `"via":"safe"` (for example `{"action":"indexAsset","chain":"elysium","args":{"asset":"0x…","via":"safe"}}`): instead of a treasury transaction, it becomes a proposal, checked as the multisig would run it. Proposals wait in line per chain, each with its own turn. Deploys stay with the treasury; a new deploy is handed over with `safeHandOver`. Deposits into a prop AMM hook come from the multisig, so send it the coins first.

`GET /api/safe` shows the multisig on each chain, what it owns and the proposals; `POST /api/safe/sign {id, signature}` adds an owner's approval. Proposals are kept in `DATA_DIR/safe/proposals.json`.

## Tests

`CHAIN=robinhood npm run safe-test` (and `elysium`) runs the takeover against the real contracts in one `eth_simulateV1` request: a test multisig with three throwaway owners takes over both launchers and the hook; one approval is refused, a stranger's is refused, two run it in any order, the same approvals cannot run it twice, and the old owner has no control left. It also checks that the factory puts the real multisig at the pinned address and, once it exists, that it has the three owners and needs two approvals. Now that the real multisig owns the contracts, the takeover also shows it can hand them on. CI runs it on both chains.
