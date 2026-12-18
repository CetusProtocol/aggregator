import { readFileSync } from "node:fs"
import { Transaction } from "@mysten/sui/transactions"
import { normalizeSuiAddress } from "@mysten/sui/utils"
import BN from "bn.js"
import { afterEach, expect, test, vi } from "vitest"
import { AggregatorClient, type RouterDataV4 } from "~/index"

const client = new AggregatorClient({ endpoint: "https://router.test/gateway/router_v3", signer: "0xa" })
const router: RouterDataV4 = {
  quoteID: "3594984ef9e2e0876c378c0f3e828b27",
  amountIn: new BN("100000000"),
  amountOut: new BN("29180793367"),
  byAmountIn: true,
  deviationRatio: "0",
  paths: [],
}
const data = readFileSync(new URL("../fixtures/v4-swap-fragment.b64", import.meta.url), "utf8").trim()
const expiry = 1760083066950
const slippage = 0.01

function mockFragment() {
  vi.spyOn(Date, "now").mockReturnValue(expiry - 30_000)
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify({
      code: 200, data: { data, to: "0x42", min_amount_out: "28888985433", expiry_ms: expiry },
    }))
  )
  vi.stubGlobal("fetch", fetch)
  return fetch
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test("appends the Rust V4 fragment after a split and returns a composable output coin", async () => {
  const fetch = mockFragment()
  const txb = new Transaction()
  txb.setSender(normalizeSuiAddress("0xa"))
  txb.setGasBudget(12345678)
  const [inputCoin] = txb.splitCoins(txb.gas, [100000000])
  const before = txb.getData()
  const out = await client.fixableRouterSwapV4({ router, inputCoin, slippage, txb })
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe("https://router.test/gateway/router_v4/swap/compose")
  expect(JSON.parse(String(init?.body))).toEqual({
    request_id: router.quoteID, wallet: normalizeSuiAddress("0xa"), by_amount_in: true, slippage,
  })
  const state = txb.getData()
  expect(state.gasData).toEqual(before.gasData)
  expect(state.sender).toBe(before.sender)
  expect(state.commands[0]).toEqual(before.commands[0])
  expect(state.commands.slice(1).map(c => c.MoveCall?.function))
    .toEqual(["new_swap_context", "swap", "confirm_swap"])
  expect(state.commands[1].MoveCall?.arguments[5]).toMatchObject({ NestedResult: [0, 0] })
  expect(state.commands[2].MoveCall?.arguments[0]).toMatchObject({ Result: 1 })
  expect(state.commands[3].MoveCall?.arguments[0]).toMatchObject({ Result: 1 })
  txb.transferObjects([out], "0xa")
  expect(txb.getData().commands[4].TransferObjects?.objects[0]).toMatchObject({ Result: 3 })
  expect((await txb.build({ onlyTransactionKind: true })).length).toBeGreaterThan(0)
})

test("accepts a preceding MoveCall result or object and reuses shared inputs", async () => {
  mockFragment()
  const txb = new Transaction()
  const coin = txb.moveCall({ target: "0x2::coin::zero", typeArguments: ["0x2::sui::SUI"] })
  await client.fixableRouterSwapV4({ router, inputCoin: coin, txb, slippage })
  const inputCoin = txb.object("0xb")
  await client.fixableRouterSwapV4({ router, inputCoin, txb, slippage })
  const { commands, inputs } = txb.getData()
  expect(commands[1].MoveCall?.arguments[5]).toMatchObject({ Result: 0 })
  expect(commands[4].MoveCall?.arguments[5]).toMatchObject({ Input: inputCoin.Input })
  expect(commands[6].MoveCall?.arguments[0]).toMatchObject({ Result: 4 })
  expect(inputs.filter(i => i.Object?.SharedObject?.objectId === normalizeSuiAddress("0x44"))).toHaveLength(1)
})

test("rejects stale or mismatched plans without changing the caller's transaction", async () => {
  const fetch = mockFragment()
  const txb = new Transaction()
  const inputCoin = txb.object("0xb")
  const before = txb.getData()
  const params = { txb, inputCoin, router, slippage }
  for (const change of [{ quoteID: "another" }, { amountIn: new BN(1) }, { amountOut: new BN(100) }]) {
    await expect(client.fixableRouterSwapV4({ ...params, router: { ...router, ...change } })).rejects.toThrow()
  }
  vi.spyOn(Date, "now").mockReturnValue(expiry)
  await expect(client.fixableRouterSwapV4(params)).rejects.toMatchObject({ errorCode: "QUOTE_EXPIRED" })
  expect(txb.getData()).toEqual(before)
  expect(fetch).toHaveBeenCalledTimes(4)
})

test("checks the wallet before fetching the fragment", async () => {
  const fetch = mockFragment()
  const txb = new Transaction()
  txb.setSender("0xa")
  const inputCoin = txb.object("0xb")
  await expect(client.fixableRouterSwapV4({ router, inputCoin, slippage, txb, wallet: "0xc" }))
    .rejects.toMatchObject({ errorCode: "PLAN_SENDER_MISMATCH" })
  expect(fetch).not.toHaveBeenCalled()
})
