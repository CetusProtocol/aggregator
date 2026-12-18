import { Transaction } from "@mysten/sui/transactions"
import { normalizeSuiAddress, toBase64 } from "@mysten/sui/utils"
import BN from "bn.js"
import { afterEach, expect, test, vi } from "vitest"
import { AggregatorClient } from "~/index"

const endpoint = "https://router.test/gateway/router_v3"
const wallet = normalizeSuiAddress("0xa")
const routerPackage = normalizeSuiAddress("0x4")
const quoteAmountOut = new BN("9007199254740993")
const minimum = "8917127262193583"
const buildParams = { quoteID: "quote-1", quoteAmountOut, slippage: 0.01 }
const client = new AggregatorClient({ endpoint, signer: "0xa", apiKey: "test-key" })

function stubResponse(body: string) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

async function buildResponse(
  sender = wallet,
  minimumAmountOut = minimum,
  ptbMinimum = minimum,
  expiration?: Parameters<Transaction["setExpiration"]>[0],
  mergeConfirmations?: number
) {
  const tx = new Transaction()
  tx.setSender(sender)
  tx.setGasOwner(sender)
  tx.setGasBudget(50_000_000)
  tx.setGasPrice(100)
  tx.setExpiration(expiration)
  tx.setGasPayment([{
    objectId: "0xb",
    version: "1",
    digest: "11111111111111111111111111111111",
  }])
  const kind = mergeConfirmations === undefined ? "swap" : "merge_swap"
  const context = tx.moveCall({
    target: `${routerPackage}::router::new_${kind}_context`,
    arguments: [tx.pure.u8(0), tx.pure.u8(1), tx.pure.u8(2), tx.pure.u8(3), tx.pure.u64(ptbMinimum)],
  })
  for (let i = 0; i < (mergeConfirmations ?? 0); i++) {
    tx.moveCall({
      target: `${routerPackage}::router::confirm_merge_swap`,
      arguments: [context],
    })
  }
  const txBytes = toBase64(await tx.build())
  const expiryMs = Date.now() + 60_000
  const fetchMock = stubResponse(JSON.stringify({
    code: 200,
    data: {
      data: txBytes,
      to: routerPackage,
      min_amount_out: minimumAmountOut,
      expiry_ms: expiryMs,
    },
  }))
  return { fetchMock, txBytes, expiryMs }
}

afterEach(() => vi.unstubAllGlobals())

test("fetches the V4 route summary and preserves u64 amounts", async () => {
  const fetchMock = stubResponse(`{"code":200,"data":{
    "request_id":"quote-1","amount_in":${quoteAmountOut},"amount_out":${quoteAmountOut},"deviation_ratio":"0",
    "paths":[{"provider":"CETUS","from":"0x2::sui::SUI","target":"0x3::coin::COIN",
    "fee_rate":"0.003","amount_in":${quoteAmountOut},"amount_out":${quoteAmountOut}}]
  }}`)

  const quote = await client.findRoutersV4({
    from: "0x2::sui::SUI",
    target: "0x3::coin::COIN",
    amount: quoteAmountOut,
    providers: ["CETUS"],
    includePools: ["0x9"],
    liquidityChanges: [],
  })

  const url = new URL(fetchMock.mock.calls[0][0])
  expect(url.pathname).toBe("/gateway/router_v4/find_routes")
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    sender: wallet,
    by_amount_in: "true",
    apikey: "test-key",
    providers: "CETUS",
    include_pools: "0x9",
  })
  expect(quote.quoteID).toBe("quote-1")
  expect(quote.amountOut.toString()).toBe(quoteAmountOut.toString())
  expect(quote.paths[0]).toMatchObject({ amountIn: quoteAmountOut.toString(), feeRate: 0.003 })
})

test("POSTs V4 liquidity changes without rounding amounts or pool prices", async () => {
  const poolID = normalizeSuiAddress("0x9")
  const price = "340282366920938463463374607431768211455"
  const fetchMock = stubResponse(JSON.stringify({ code: 200, data: {
    request_id: "quote-2", amount_in: quoteAmountOut.toString(), amount_out: 99, deviation_ratio: "0",
    paths: [{ id: poolID, provider: "CETUS", from: "A", target: "B", amount_in: 100,
      amount_out: 99, fee_rate: "0.003", after_sqrt_price: price }],
  } }))
  const quote = await client.findRoutersV4({
    from: "0x2::sui::SUI", target: "0x3::coin::COIN", amount: quoteAmountOut,
    depth: 3, splitCount: 4, providers: ["CETUS"], includePools: [poolID],
    liquidityChanges: [
      { poolID, ticklower: 798, tickUpper: 826, deltaLiquidity: 341270282100 },
      { poolID, ticklower: -10, tickUpper: 10, deltaLiquidity: "-90071992547409931234" },
    ],
  })
  const [url, init] = fetchMock.mock.calls[0]
  expect(url).toBe("https://router.test/gateway/router_v4/find_routes")
  expect(init?.method).toBe("POST")
  expect(init?.body).toContain('"amount":9007199254740993')
  expect(init?.body).toContain('"delta_liquidity":-90071992547409931234')
  expect(JSON.parse(String(init?.body))).toMatchObject({
    by_amount_in: true, depth: 3, split_count: 4, sender: wallet, apikey: "test-key",
    providers: "CETUS", include_pools: poolID,
    liquidity_changes: [
      { pool: poolID, tick_lower: 798, tick_upper: 826, delta_liquidity: 341270282100 },
      { pool: poolID, tick_lower: -10, tick_upper: 10 },
    ],
  })
  expect(quote.paths[0]).toMatchObject({ id: poolID, afterSqrtPrice: price })
})

test("builds a V4 swap and returns the server's unsigned transaction", async () => {
  const { fetchMock, txBytes, expiryMs } = await buildResponse()
  const swap = await client.buildSwapV4({ ...buildParams, gasBudget: BigInt(quoteAmountOut.toString()) })

  const [url, init] = fetchMock.mock.calls[0]
  expect(url).toBe("https://router.test/gateway/router_v4/swap/build")
  expect(init?.method).toBe("POST")
  expect(init?.body).toContain(`"gas_budget":${quoteAmountOut}`)
  expect(JSON.parse(String(init?.body))).toMatchObject({
    request_id: "quote-1",
    wallet,
    by_amount_in: true,
    slippage: 0.01,
  })
  expect(swap).toMatchObject({ txBytes, to: routerPackage, expiryMs })
  expect(swap.minAmountOut.toString()).toBe(minimum)
  expect(toBase64(await swap.transaction.build())).toBe(txBytes)
})

test("preserves the server's transaction bytes and allowed proposers", async () => {
  const validity = {
    minEpoch: "10",
    maxEpoch: "11",
    minTimestamp: null,
    maxTimestamp: null,
    chain: "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S",
    nonce: 1,
    allowedProposers: { epoch: "10", proposers: [2, 4, 106] },
  }
  const { txBytes } = await buildResponse(wallet, minimum, minimum, { Validity: validity })
  const swap = await client.buildSwapV4(buildParams)

  expect(swap.transaction.getData().expiration).toMatchObject({ Validity: validity })
  expect(toBase64(await client.buildTransactionBytes(swap.transaction))).toBe(txBytes)
  expect(swap.txBytes).toBe(txBytes)
})

test.each([
  [normalizeSuiAddress("0xc"), minimum],
  [wallet, "1"],
])("rejects a transaction with mismatched sender or minimum", async (sender, minimumAmountOut) => {
  await buildResponse(sender, minimumAmountOut)
  await expect(client.buildSwapV4(buildParams))
    .rejects.toThrow("does not match the wallet or minimum output")
})

test("rejects a minimum that matches the PTB but is below the original quote limit", async () => {
  await buildResponse(wallet, "1", "1")
  await expect(client.buildSwapV4({ ...buildParams, quoteAmountOut: 1000n }))
    .rejects.toThrow("does not match the original quote and slippage")
})

test("rejects a minimum that rounds down to zero before building", async () => {
  const fetchMock = stubResponse("")
  await expect(client.buildSwapV4({ ...buildParams, quoteAmountOut: "1", slippage: 0.000001 }))
    .rejects.toMatchObject({ errorCode: "MIN_AMOUNT_OUT_ZERO" })
  expect(fetchMock).not.toHaveBeenCalled()
})

test("propagates quote expiration from a successful HTTP response", async () => {
  stubResponse(JSON.stringify({ code: 5010, msg: "QUOTE_EXPIRED" }))
  await expect(client.buildSwapV4(buildParams))
    .rejects.toMatchObject({ errorCode: "QUOTE_EXPIRED" })
})

const mergeParams = {
  froms: [
    { coinType: "0x2::sui::SUI", amount: quoteAmountOut },
    { coinType: "0x3::coin::COIN", amount: 2n },
  ],
  target: "0x5::coin::OUT",
}

function mergeResponse(total = quoteAmountOut.toString()) {
  return `{"code":200,"data":{"request_id":"quote-1","total_amount_out":${total},"gas":35000,
    "all_routes":[
      {"amount_in":${quoteAmountOut},"amount_out":9007199254740992,"deviation_ratio":"0",
       "paths":[{"provider":"CETUS","from":"0x2::sui::SUI","target":"0x5::coin::OUT",
       "fee_rate":"0.003","amount_in":${quoteAmountOut},"amount_out":9007199254740992}]},
      {"amount_in":2,"amount_out":1,"deviation_ratio":"0",
       "paths":[{"provider":"CETUS","from":"0x3::coin::COIN","target":"0x5::coin::OUT",
       "fee_rate":"0.001","amount_in":2,"amount_out":1}]}]}}`
}

test("quotes every V4 merge input in one POST without rounding u64 values", async () => {
  const fetchMock = stubResponse(mergeResponse())
  const quote = await client.findMergeSwapRoutersV4({
    ...mergeParams, splitCount: 2, providers: ["CETUS"], excludePools: ["0xb"],
  })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0]
  expect(url).toBe("https://router.test/gateway/router_v4/multi_find_routes")
  expect(init?.method).toBe("POST")
  expect(init?.body).toContain(`"amount":${quoteAmountOut}`)
  expect(JSON.parse(String(init?.body))).toMatchObject({
    sender: wallet, apikey: "test-key", split_count: 2, providers: "CETUS", exclude_pools: "0xb",
    froms: [{ coin_type: normalizeSuiAddress("0x2") + "::sui::SUI" }, { amount: 2 }],
  })
  expect(quote.quoteID).toBe("quote-1")
  expect(quote.totalAmountOut.toString()).toBe(quoteAmountOut.toString())
  expect(quote.allRoutes[0].paths[0].amountIn).toBe(quoteAmountOut.toString())
  expect(quote.allRoutes[1].amountOut.toString()).toBe("1")
  expect(quote.gas?.toNumber()).toBe(35000)
})

test("rejects invalid V4 merge inputs before requesting a quote", async () => {
  const fetchMock = stubResponse("")
  const [first] = mergeParams.froms
  for (const params of [
    { froms: [] },
    { froms: [first, { coinType: "0x02::sui::SUI", amount: 1n }] },
    { froms: [{ ...first, amount: 0n }] },
    { froms: [{ ...first, amount: 1n << 64n }] },
    { target: first.coinType },
    { byAmountIn: false },
    { slippage: 0.001, providers: ["CETUS_TIDE"] },
  ]) {
    await expect(client.findMergeSwapRoutersV4({ ...mergeParams, ...params })).rejects.toThrow()
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

test("rejects an inconsistent V4 merge total", async () => {
  stubResponse(mergeResponse("42"))
  await expect(client.findMergeSwapRoutersV4(mergeParams)).rejects.toThrow("Inconsistent")
})

test("builds one V4 merge transaction using the aggregate minimum", async () => {
  const { fetchMock, txBytes } = await buildResponse(wallet, minimum, minimum, undefined, 1)
  const swap = await client.buildMergeSwapV4(buildParams)
  expect(fetchMock.mock.calls[0][0]).toBe("https://router.test/gateway/router_v4/merge_swap/build")
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
    request_id: "quote-1", wallet, slippage: 0.01,
  })
  expect(toBase64(await swap.transaction.build())).toBe(txBytes)
  expect(swap.minAmountOut.toString()).toBe(minimum)
  await expect(client.buildMergeSwapV4({ ...buildParams, quoteAmountOut: 1000n }))
    .rejects.toThrow("original quote")
})

test.each([undefined, 0, 2])("rejects a non-merge PTB or invalid confirmation count %s", async count => {
  await buildResponse(wallet, minimum, minimum, undefined, count)
  await expect(client.buildMergeSwapV4(buildParams)).rejects.toThrow("merge confirmation")
})
