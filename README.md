<!-- PROJECT LOGO -->
<br />
<div align="center">
  <a >
    <img src="https://archive.cetus.zone/assets/image/logo.png" alt="Logo" width="100" height="100">
  </a>

  <h3 align="center">Cetus Plus Swap Aggregator</h3>

  <p align="center">
    Integrating Cetus-Aggregator-SDK: A Comprehensive Guide, Please see details in document.
    <br />
    <a href="https://cetus-1.gitbook.io/cetus-developer-docs/developer/cetus-plus-aggregator"><strong>Explore the document »</strong>
    </a>
  </p>
</div>

# Welcome to Cetus Plus Swap Aggregator

Cetus plus swap aggregator is a high-speed and easy-to-integrate solution designed to optimize your trading experience on the Sui blockchain. This aggregator integrates multiple mainstream decentralized exchanges (DEX) on the Sui chain, including various types of trading platforms, providing users with the best trading prices and the lowest slippage.

Core Advantages:

High-Speed Transactions: Thanks to advanced algorithms and efficient architecture, our aggregator can execute transactions at lightning speed, ensuring users get the best opportunities in a rapidly changing market.

Easy Integration: The aggregator is designed to be simple and easy to integrate. Whether you are an individual developer or a large project team, you can quickly connect and deploy.

Multi-Platform Support: Currently, we have integrated multiple mainstream DEXs on the Sui chain, including cetus, kriya, kriyav3, flowx, flowxv3, turbos, aftermath, haedal, volo, afsui, bluemove, deepbookv3, scallop, suilend, bluefin, haedalpmm, haedalhmmv2, alphafi, springsui, steamm, steamm_omm, steamm_omm_v2, metastable, obric, hawal, momentum, magma, fullsail, cetusdlmm, ferradlmm, ferraclmm, bolt, allowing users to enjoy a diversified trading experience on a single platform.

Sponsored Transactions: The SDK can build swap PTBs that do not use the user's gas coin, allowing a separate sponsor account to pay transaction gas.

By using our aggregator, you can trade more efficiently and securely on the Sui blockchain, fully leveraging the various opportunities brought by decentralized finance (DeFi).

# Aggregator SDK

## Install

The SDK is published to npm registry. To use the SDK in your project, you can

```
npm install @cetusprotocol/aggregator-sdk
```

### Node.js versions

The SDK's Node.js engine range is `^22.0.0 || ^24.0.0 || ^26.15.1`. Node.js 26 versions before 26.15.1 are excluded because of [CVE-2026-143945 in `JSON.parse()`](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability). If you use an affected version, upgrade and restart your Node.js processes and containers.

Use Node.js 24.x for development, CI, and deployment with the current dependencies: `@pythnetwork/hermes-client` 3.1.0 declares Node.js `^24.0.0`, so strict engine checks reject Node.js 22.x and 26.x for that dependency even though they can satisfy the SDK's own range.

npm treats `engines` as a warning by default. To reject incompatible versions during installation, add the following to your consuming project's `.npmrc`:

```ini
engine-strict=true
```

Pin the Node.js version in your CI and container configuration as well; the SDK's engine declaration does not change the runtime used by your application.

## Usage

### 1. Init client with rpc and package config

```typescript
const client = new AggregatorClient({})
```

### 2. Get best router swap result from aggregator service

```typescript
const amount = new BN(1000000)
const from = "0x2::sui::SUI"
const target =
  "0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS"

const routerRes = await client.findRouters({
  from,
  target,
  amount,
  byAmountIn: true, // true means fix input amount, false means fix output amount
})
```

### 3. Confirm and do fast swap

```typescript
const txb = new Transaction()

if (routerRes != null) {
  await client.fastRouterSwap({
    router: routerRes,
    txb,
    slippage: 0.01,
  })

  const result = await client.devInspectTransactionBlock(txb, keypair)

  if (result.effects.status.status === "success") {
    console.log("Sim exec transaction success")
    const result = await client.signAndExecuteTransaction(txb, keypair)
  }
  console.log("result", result)
}
```

### 4. Sponsored transaction: sponsor pays gas

Set `sponsored: true` when building the swap. In this mode the swap does not use `txb.gas` as input or output, because the gas coin belongs to the sponsor.

```typescript
import { Transaction } from "@mysten/sui/transactions"
import { SUI_TYPE_ARG } from "@mysten/sui/utils"

const sender = userSigner.toSuiAddress()
const sponsor = sponsorSigner.toSuiAddress()
const txb = new Transaction()

await client.fastRouterSwap({
  router: routerRes,
  txb,
  slippage: 0.01,
  sponsored: true,
})

// Build command-only bytes. Pass sender so CoinWithBalance can resolve
// the user's input coins before the sponsor adds gas data.
const txKindBytes = await client.buildTransactionKind(txb, sender)

const { objects: gasCoins } = await client.client.listCoins({
  owner: sponsor,
  coinType: SUI_TYPE_ARG,
  limit: 1,
})

const sponsorCoins = gasCoins.map((coin) => ({
  objectId: coin.objectId,
  version: coin.version,
  digest: coin.digest,
}))

const sponsoredTx = client.buildSponsoredTransaction({
  txKindBytes,
  sender,
  sponsor,
  sponsorCoins,
  gasBudget: "100000000",
})

const result = await client.signAndExecuteSponsoredTransaction(
  sponsoredTx,
  userSigner,
  sponsorSigner
)
```

For a gas-station integration, the same flow is split across two parties: the user builds `txKindBytes`, the sponsor sets `gasOwner` and `gasPayment`, then both parties sign the same full transaction bytes.

#### Sponsor secret for the real transaction test

The real sponsored transaction test reuses the existing wallet secret as the user/sender and adds one sponsor secret:

```bash
SUI_WALLET_SECRET="user_base64_secret" \
SUI_SPONSOR_SECRET="sponsor_base64_secret" \
npx vitest run tests/unit/sponsored.test.ts
```

`SUI_WALLET_SECRET` owns the swap input coins and signs as the transaction sender. `SUI_SPONSOR_SECRET` owns the gas coin and signs as the gas sponsor. Use two different accounts; the sponsor account only needs enough SUI to cover `SPONSORED_GAS_BUDGET` (`100000000` MIST by default).

Optional test variables:

```bash
SPONSORED_SWAP_AMOUNT=1000000
SPONSORED_GAS_BUDGET=100000000
SUI_RPC="https://fullnode.mainnet.sui.io:443"
```

If either secret is missing, `tests/unit/sponsored.test.ts` is skipped and no transaction is submitted.

Keep both secrets in your local shell or `.env` file, and do not commit them.

### 5. Build PTB and return target coin

```typescript
const txb = new Transaction()
const byAmountIn = true

if (routerRes != null) {
  const targetCoin = await client.routerSwap({
    router: routerRes,
    txb,
    inputCoin,
    slippage: 0.01,
  })

  // you can use this target coin object argument to build your ptb.
  client.transferOrDestoryCoin(txb, targetCoin, targetCoinType)

  const result = await client.devInspectTransactionBlock(txb, keypair)

  if (result.effects.status.status === "success") {
    console.log("Sim exec transaction success")
    const result = await client.signAndExecuteTransaction(txb, keypair)
  }
  console.log("result", result)
}
```

### 6. Verify on-chain errors with typed error codes

When a swap fails on-chain (e.g. the price moved and the slippage check aborts),
the transaction effects only carry a raw `MoveAbort(...)` string. The SDK can
verify it and surface a typed error code.

Execution methods themselves never throw on on-chain failure — verification is
opt-in via `throwOnAggregatorContractFailure`:

```typescript
import {
  AggregatorError,
  TransactionErrorCode,
  throwOnAggregatorContractFailure,
} from "@cetusprotocol/aggregator-sdk"

try {
  const res = await client.sendTransaction(txb, signer)
  throwOnAggregatorContractFailure(res) // throws AggregatorError if the tx failed
  // success — use res.events / res.balanceChanges as usual
} catch (e) {
  if (
    AggregatorError.isAggregatorErrorCode(
      e,
      TransactionErrorCode.AmountOutSlippageCheckFailed
    )
  ) {
    // abort code 1: increase slippage tolerance or refresh the quote
  } else if (
    AggregatorError.isAggregatorErrorCode(
      e,
      TransactionErrorCode.TransactionFailed
    )
  ) {
    // failed on-chain, but not an aggregator contract abort (gas, pool abort, ...)
    console.log((e as AggregatorError).message)
  } else {
    throw e // network / build / signing errors
  }
}
```

This also works on results from wallet adapters (e.g. `@mysten/dapp-kit`
`useSignAndExecuteTransaction`) as long as effects are included, and supports
both the legacy JSON-RPC effects shape and the current `@mysten/sui` shape.

If you prefer branching over try/catch (e.g. mapping to i18n keys), parse
without throwing:

```typescript
import { parseAggregatorContractError } from "@cetusprotocol/aggregator-sdk"

const parsed = parseAggregatorContractError(
  result.effects?.status?.error?.message ?? result.effects?.status?.error
)
if (parsed) {
  parsed.code      // 1 (on-chain abort code)
  parsed.errorCode // TransactionErrorCode.AmountOutSlippageCheckFailed
  parsed.msg       // "Slippage check failed: ..."
  parsed.command   // index of the failed PTB command
}
// parsed === null → the failure did not come from the aggregator contract
```

You can also pre-flight before the user signs, by running the same parser on a
`devInspectTransactionBlock` simulation result.

Common error codes for a swap UI:

| errorCode                      | Abort code | Suggested user action           |
| ------------------------------ | ---------- | ------------------------------- |
| `AmountOutSlippageCheckFailed` | 1          | Increase slippage / re-quote    |
| `ExceedMaxAmountIn`            | 7          | Re-quote (exact-out swap)       |
| `InvalidSlippage`              | 9          | Slippage parameter out of range |
| `TransactionFailed`            | —          | Generic failure, show message   |

### 7. Tight slippage and CETUS_TIDE

Pass your intended slippage to `findRouters` so providers that cannot honor
very tight limits are excluded automatically. When `slippage` is at or below
`0.001` (≤0.1%), `CETUS_TIDE` is removed from the effective providers list,
avoiding routes that would abort on-chain with a slippage check failure:

```typescript
const routerRes = await client.findRouters({
  from,
  target,
  amount,
  byAmountIn: true,
  slippage: 0.0005, // 0.05% — CETUS_TIDE is filtered out automatically
})
```

The `slippage` parameter is optional and is not sent to the router API; when
omitted, behavior is unchanged.

### 8. Filtering pools for a quote

Use `includePools` to allow only the listed pool IDs, and `excludePools` to exclude
specific IDs. Both apply to every hop, direction and split of this request.
Exclusions win when an ID appears in both lists. Use the `id` returned in a quote's
`paths`; Sui object IDs are normalized, while logical pool IDs are case-sensitive.

```typescript
const routerRes = await client.findRouters({
  from,
  target,
  amount,
  byAmountIn: true,
  includePools: [poolA, poolB],
  excludePools: [poolB], // Only poolA remains eligible.
})
```

A nonempty include list restricts the entire route, including intermediate pools
in multi-hop routes. It does not require every listed pool to be used. A valid
unknown excluded ID has no effect; an include list with no matching available
pools leaves no route. Neither filter overrides `providers` or service-side bans.

The optional `includePools?: string[]` and `excludePools?: string[]` fields are also
supported by `findMergeSwapRouters`, `findRebalanceRouters`, and the liquidity-change
POST quote path. Omitting either field or passing an empty array leaves that filter
inactive. The SDK sends `include_pools` and `exclude_pools` as comma-separated
strings, with URL encoding for GET. Calls without these options stay unchanged.

The SDK only joins each array into a CSV string and forwards it. The server owns
ID validation, normalization, limits (50 entries and 4096 UTF-8 bytes per list),
include/exclude precedence and route filtering. Server errors follow the existing
SDK error handling. The SDK does not inspect returned pool IDs or retry quotes
without filters.

Use an Aggregator deployment that supports these fields before enabling them in
callers; older endpoints may ignore unknown parameters.

Pool filters only affect the current quote. If no route remains, the server returns
its no-route error (`5010`). After changing either list, request a new quote and
build the swap from that result.

### ML-DSA-65 transaction signing

Use an ML-DSA-65 signer with the existing transaction methods. Set the swap
sender to the signer's address, or to an account that has authorized it as an
address alias. Mainnet accepts ML-DSA-65 from protocol version 145.

```ts
import { MLDSA65Keypair } from "@mysten/sui/keypairs/mldsa65"

const signer = MLDSA65Keypair.fromSecretKey(secretKey)
const client = new AggregatorClient({ signer: signer.toSuiAddress() })
await client.sendTransaction(txb, signer)
```

The same signer can be passed as the user or sponsor to
`signAndExecuteSponsoredTransaction`. With an external signing service, sign
the bytes returned by `buildTransactionBytes` and pass the original bytes and
serialized signatures to `executeWithSignatures`.

### Transaction acceleration with allowed proposers

When building through a full node that selects allowed proposers, leave the
expiration and either the gas budget or gas payment unset. The SDK preserves
the `Validity` expiration returned by the node before signing. For sponsored
transactions with fixed gas payment, omit `gasBudget` to use node selection, or
pass `expiration: { Validity: validity }` to `buildSponsoredTransaction` with
the current epoch's allowed proposers before either party signs.

For V4 swaps, enable `swap_plan_rpc.enable_allowed_proposers` on the Aggregator
process serving `/router_v4/swap/build` and use a full node that supports proposer
selection. Sign and submit the Builder's original transaction bytes.

### V4 swaps with positive slippage capture

Use an endpoint with V4 quote and build enabled. V4 supports exact-input
swaps. Pass the same wallet for quoting and building.

```ts
const client = new AggregatorClient({
  endpoint: "https://api-sui-cloudfront.cetus.zone/router_v4",
  signer: walletAddress,
})

const quote = await client.findRoutersV4({
  from: "0x2::sui::SUI",
  target: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
  amount: "100000000",
})

const swap = await client.buildSwapV4({
  quoteID: quote.quoteID,
  quoteAmountOut: quote.amountOut,
  slippage: 0.01,
})

await client.sendTransaction(swap.transaction, signer)
```

`findRoutersV4` returns the quote ID and route summary. `buildSwapV4` returns the
unsigned transaction with the configured on-chain settlement, its minimum output
in base units, and its expiry time in Unix milliseconds. Pass the original
`quote.amountOut` so the SDK can verify the minimum output against the quote
and requested slippage. Sign and submit the
returned transaction before `expiryMs`. If building returns `QUOTE_EXPIRED`,
request a new quote. Positive slippage capture follows the server's policy.
V4 does not support overlay fees.

To simulate a CETUS liquidity change before a swap, pass
`liquidityChanges: [{ poolID, ticklower: 798, tickUpper: 826, deltaLiquidity: "341270282100" }]`
to `findRoutersV4`. Use a negative delta to remove liquidity and a decimal string
or bigint for values beyond JavaScript's safe integer range. A nonempty array
uses POST with `liquidity_changes`. The quote simulates these changes only.
`buildSwapV4` does not add or remove liquidity. Read each pool ID from
`quote.paths[i].id` and its post-swap square root price from
`quote.paths[i].afterSqrtPrice` (a decimal string when the provider reports it).

### Append a V4 swap to an existing transaction

Use `fixableRouterSwapV4` with an endpoint serving `POST /router_v4/swap/compose`.
Supply the exact quoted amount as a `Coin<T>` from the same transaction. The coin
can be an object reference, a split result, or the output of a previous Move call.

```ts
import { Transaction } from "@mysten/sui/transactions"

const txb = new Transaction()
txb.setSender(walletAddress)
const amount = 100_000_000n
const slippage = 0.01
const router = await client.findRoutersV4({
  from: "0x2::sui::SUI",
  target: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
  sender: walletAddress,
  amount,
  slippage,
})
const [inputCoin] = txb.splitCoins(txb.gas, [amount])
const outputCoin = await client.fixableRouterSwapV4({
  router, inputCoin, slippage, txb,
})
txb.transferObjects([outputCoin], walletAddress)
```

The returned coin is the output of `confirm_swap` after positive slippage
settlement. Consume it in another Move call or transfer it yourself. The SDK
preserves the caller's sender, gas settings and expiration. Set the sender
before signing. Routes with Pyth updates can split gas for oracle fees.
Build and simulate the entire PTB before signing. If the quote expires,
rebuild from the original inputs with a fresh quote.

### V4 Merge Swap

Use the same V4 client and wallet to exchange multiple distinct input coins
for one target coin. Pass exact input amounts in base units. Use strings,
bigints or BN for amounts outside the JavaScript safe integer range.

```ts
const slippage = 0.01
const quote = await client.findMergeSwapRoutersV4({
  froms: [
    { coinType: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC", amount: "5000000" },
    { coinType: "0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS", amount: "10000000000" },
  ],
  target: "0x2::sui::SUI",
  slippage,
})

const swap = await client.buildMergeSwapV4({
  quoteID: quote.quoteID,
  quoteAmountOut: quote.totalAmountOut,
  slippage,
})
```

Display `quote.totalAmountOut` as the estimate and `swap.minAmountOut` as the
minimum for the whole batch. Use `quote.allRoutes` for per-input details.
After user confirmation, sign and submit `swap.transaction` once before
`swap.expiryMs`. Requote if the wallet or inputs change or the quote expires.
The contract settles positive slippage once on the combined output and emits
one `ConfirmMergeSwapEvent`. Its `amount_out` is the net swap output before gas.

### Append a V4 Merge Swap to an existing transaction

Use the quote above with `fixableMergeSwapV4` and a Builder serving
`POST /router_v4/merge_swap/compose`. Supply one exact-amount Coin per input
type from the same PTB. The SDK matches by type, so input order is flexible.
For example, split the quoted amounts from two existing coin objects:

```ts
const [usdc] = txb.splitCoins(txb.object(usdcObjectId), [5_000_000n])
const [cetus] = txb.splitCoins(txb.object(cetusObjectId), [10_000_000_000n])
const output = await client.fixableMergeSwapV4({
  router: quote,
  txb,
  slippage,
  inputCoins: [
    { coinType: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC", coin: usdc },
    { coinType: "0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS", coin: cetus },
  ],
})
txb.transferObjects([output], walletAddress)
```

You can also pass results from earlier Move calls. The contract checks each
input balance against the signed quote. Consume the returned net Coin in a
later command or transfer it as shown. Simulate the complete PTB before signing.

# Aggregator Contract Interface

## Tags corresponding to different networks

| Contract                  | Tag of Repo | Latest published at address                                        |
| ------------------------- | ----------- | ------------------------------------------------------------------ |
| CetusAggregatorV2         | mainnet-v1.67.0 | 0x37dd9bf4d6a8f879768f0712a3cdf45c017a2b08d36cfefcf02cef730fa18eba |
| CetusAggregatorV2ExtendV1 | mainnet-v1.67.0 | 0x87956935fe3f5066d683458c6a531b296bd895c50037f413089ee4b9c4088804 |
| CetusAggregatorV2ExtendV2 | mainnet-v1.67.0 | 0xb675ff3e9c82bd3bdfdab6942b86d43ef324287353b8819dbbfdd8302d8b0414 |

## Example

```
cetus_aggregator_v2 = { git = "https://github.com/CetusProtocol/aggregator.git", subdir = "packages/cetus-aggregator-v2/mainnet", rev = "mainnet-v1.67.0", override = true }

CetusAggregatorV2ExtendV1 = { git = "https://github.com/CetusProtocol/aggregator.git", subdir = "packages/cetus-aggregator-v2-extended-v1", rev = "mainnet-v1.67.0", override = true }

CetusAggregatorV2ExtendV2 = { git = "https://github.com/CetusProtocol/aggregator.git", subdir = "packages/cetus-aggregator-v2-extended-v2", rev = "mainnet-v1.67.0", override = true }
```

# Simple Aggregator Contract Interface

- include: cetus, flowxv3, turbos, bluefin, haedalhmm, momentum, obric, deepbookv3

## Tags corresponding to different networks

| Contract              | Tag of Repo | Latest published at address                                        |
| --------------------- | ----------- | ------------------------------------------------------------------ |
| CetusAggregatorSimple | mainnet-v1.67.0 | 0x050ab1a66c6905781935e6c58684f077e4d7acc99ba1c37aeb41eec75a1c0e13 |

## Example

```
cetus_aggregator_simple = { git = "https://github.com/CetusProtocol/aggregator.git", subdir = "packages/cetus-aggregator-v2/simple-mainnet", rev = "mainnet-v1.67.0", override = true }
```

## Usage

Cetus clmm interface is not complete(just have function definition), so it will fails when sui client check the code version. However, this does not affect its actual functionality. Therefore, we need to add a --dependencies-are-root during the build.

```
sui move build --dependencies-are-root && sui client publish --dependencies-are-root
```

# More About Cetus

Use the following links to learn more about Cetus:

Learn more about working with Cetus in the [Cetus Documentation](https://cetus-1.gitbook.io/cetus-docs).

Join the Cetus community on [Cetus Discord](https://discord.com/channels/1009749448022315008/1009751382783447072).
