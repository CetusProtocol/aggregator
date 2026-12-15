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
  expiration?: Parameters<Transaction["setExpiration"]>[0]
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
  tx.moveCall({
    target: `${routerPackage}::router::new_swap_context`,
    arguments: [tx.pure.u8(0), tx.pure.u8(1), tx.pure.u8(2), tx.pure.u8(3), tx.pure.u64(ptbMinimum)],
  })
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
