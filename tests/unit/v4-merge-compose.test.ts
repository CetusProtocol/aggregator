import { readFileSync } from "node:fs"
import { Transaction } from "@mysten/sui/transactions"
import { normalizeSuiAddress, normalizeStructTag } from "@mysten/sui/utils"
import BN from "bn.js"
import { afterEach, expect, test, vi } from "vitest"
import { AggregatorClient, type MergeSwapRouterDataV4 } from "~/index"

const client = new AggregatorClient({ endpoint: "https://router.test/router_v3", signer: "0xa" })
const sui = "0x2::sui::SUI"
const token = "0x3::token::TOKEN"
const target = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"
const data = readFileSync(new URL("../fixtures/v4-merge-fragment.b64", import.meta.url), "utf8").trim()
const expiry = 1760083066950
const slippage = 0.01

function setup() {
  const router: MergeSwapRouterDataV4 = {
    quoteID: "3594984ef9e2e0876c378c0f3e828b27",
    totalAmountOut: new BN("29180793667"),
    allRoutes: [[sui, "100000000", "29180793367"], [token, "200", "300"]].map(([from, amountIn, amountOut]) => ({
      amountIn: new BN(amountIn), amountOut: new BN(amountOut), deviationRatio: "0",
      paths: [{ from, target, amountIn, amountOut, provider: "CETUS", feeRate: 0.0025 }],
    })),
  }
  vi.spyOn(Date, "now").mockReturnValue(expiry - 30000)
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
    code: 200, data: { data, to: "0x42", min_amount_out: "28888985730", expiry_ms: expiry },
  })))
  vi.stubGlobal("fetch", fetch)
  const txb = new Transaction()
  txb.setSender(normalizeSuiAddress("0xa"))
  txb.setGasBudget(12345678)
  const [first] = txb.splitCoins(txb.gas, [100000000])
  const second = txb.moveCall({
    target: "0x2::coin::split", typeArguments: [token],
    arguments: [txb.objectRef({ objectId: "0xb", version: 1, digest: "11111111111111111111111111111111" }), txb.pure.u64(200)],
  })
  const inputCoins = [{ coinType: token, coin: second }, { coinType: normalizeStructTag(sui), coin: first }]
  return { fetch, params: { txb, router, inputCoins, slippage } }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test("binds reversed coin types to signed legs and returns the single net output", async () => {
  const { fetch, params } = setup()
  const { txb, router } = params
  const before = txb.getData()
  const out = await client.fixableMergeSwapV4(params)
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe("https://router.test/router_v4/merge_swap/compose")
  expect(JSON.parse(String(init?.body))).toEqual({
    request_id: router.quoteID, wallet: before.sender, by_amount_in: true, slippage,
  })
  const state = txb.getData()
  expect(state.sender).toEqual(before.sender)
  expect(state.gasData).toEqual(before.gasData)
  expect(state.commands.slice(0, 2)).toEqual(before.commands)
  expect(state.commands.slice(2).map(c => c.MoveCall?.function)).toEqual([
    "new_merge_swap_context", "start_merge_swap_leg", "swap", "finish_merge_swap_leg",
    "start_merge_swap_leg", "swap", "finish_merge_swap_leg", "confirm_merge_swap",
  ])
  expect(state.commands[3].MoveCall?.arguments[1]).toMatchObject({ NestedResult: [0, 0] })
  expect(state.commands[6].MoveCall?.arguments[1]).toMatchObject({ Result: 1 })
  expect(state.commands[9].MoveCall?.arguments[0]).toMatchObject({ Result: 2 })
  txb.transferObjects([out], "0xa")
  expect(txb.getData().commands[10].TransferObjects?.objects[0]).toMatchObject({ Result: 9 })
  expect((await txb.build({ onlyTransactionKind: true })).length).toBeGreaterThan(0)
})

test("rejects missing, duplicate and unrelated coins before requesting a fragment", async () => {
  const { fetch, params } = setup()
  const [a, b] = params.inputCoins
  const before = params.txb.getData()
  for (const inputCoins of [[a], [a, a], [a, { ...b, coin: a.coin }], [a, { ...b, coinType: target }]]) {
    await expect(client.fixableMergeSwapV4({ ...params, inputCoins })).rejects.toThrow()
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(params.txb.getData()).toEqual(before)
})

test("rejects mismatched signed inputs and expired fragments without appending commands", async () => {
  const { params } = setup()
  const before = params.txb.getData()
  params.router.allRoutes[1].amountIn = new BN(201)
  await expect(client.fixableMergeSwapV4(params)).rejects.toMatchObject({ errorCode: "INVALID_SWAP_PLAN" })
  params.router.allRoutes[1].amountIn = new BN(200)
  params.router.allRoutes.reverse()
  await expect(client.fixableMergeSwapV4(params)).rejects.toMatchObject({ errorCode: "INVALID_SWAP_PLAN" })
  vi.spyOn(Date, "now").mockReturnValue(expiry)
  await expect(client.fixableMergeSwapV4(params)).rejects.toMatchObject({ errorCode: "QUOTE_EXPIRED" })
  expect(params.txb.getData()).toEqual(before)
})
