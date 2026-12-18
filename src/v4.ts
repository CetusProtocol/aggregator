import { bcs } from "@mysten/sui/bcs"
import { Transaction } from "@mysten/sui/transactions"
import { fromBase64, isValidSuiAddress, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils"
import BN from "bn.js"
import JSONbig from "json-bigint"
import { SDK_VERSION } from "./api"
import { AggregatorError } from "./errors"
import type { FindRouterParams, MergeSwapFromCoin } from "./types/shared"
import { appendSwapFragment, type BuildRouterSwapParamsV4 } from "./v4-fragment"
import { completionCoin } from "./utils/coin"

export type { BuildRouterSwapParamsV4 } from "./v4-fragment"

type Integer = string | number | bigint

export type FindRouterParamsV4 = Pick<
  FindRouterParams,
  "from" | "target" | "amount" | "depth" | "splitCount" | "providers" |
  "includePools" | "excludePools" | "slippage"
> & {
  byAmountIn?: boolean
  sender?: string
}

export interface RouterDataV4 {
  quoteID: string
  amountIn: BN
  amountOut: BN
  byAmountIn: true
  deviationRatio: string
  gas?: BN
  paths: Array<{
    provider: string
    from: string
    target: string
    feeRate: number
    amountIn: string
    amountOut: string
  }>
}

export type FindMergeSwapParamsV4 = Omit<FindRouterParamsV4, "from" | "amount"> & {
  froms: MergeSwapFromCoin[]
}

export type MergeRouteV4 = Pick<RouterDataV4, "amountIn" | "amountOut" | "deviationRatio" | "paths">

export interface MergeSwapRouterDataV4 {
  quoteID: string
  totalAmountOut: BN
  allRoutes: MergeRouteV4[]
  gas?: BN
}

export interface BuildSwapParamsV4 {
  quoteID: string
  quoteAmountOut: Integer | BN
  wallet?: string
  slippage: number
  partner?: string
  gasBudget?: Integer
  gasPrice?: Integer
}

export interface BuiltSwapV4 {
  transaction: Transaction
  txBytes: string
  to: string
  minAmountOut: BN
  expiryMs: number
}

interface QuoteResponseV4 {
  request_id: string
  amount_in: Integer
  amount_out: Integer
  deviation_ratio: string
  gas?: Integer
  paths: Array<{
    provider: string
    from: string
    target: string
    fee_rate: string | number
    amount_in: Integer
    amount_out: Integer
  }>
}

interface MergeQuoteResponseV4 {
  request_id: string
  total_amount_out: Integer
  all_routes: Array<Omit<QuoteResponseV4, "request_id" | "gas">>
  gas?: Integer
}

interface BuildResponseV4 {
  data: string
  to: string
  min_amount_out: string
  expiry_ms: number
}

const json = JSONbig({ storeAsString: true })
const MAX_U64 = (1n << 64n) - 1n
const SLIPPAGE_DENOMINATOR = 1_000_000

function v4Url(endpoint: string, path: string): URL {
  const url = new URL(endpoint)
  const base = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/(find_routes|multi_find_routes|swap\/compose|swap\/build|merge_swap\/build)$/, "")
    .replace(/\/router_v[234]$/, "")
  url.pathname = `${base}/router_v4/${path}`
  return url
}

function u64(value: unknown, name: string): bigint {
  if (
    (typeof value !== "string" && typeof value !== "bigint" &&
      !(typeof value === "number" && Number.isSafeInteger(value)) && !BN.isBN(value)) ||
    !/^\d+$/.test(String(value))
  ) {
    throw new Error(`Invalid v4 ${name}: expected a u64 integer`)
  }
  const integer = BigInt(String(value))
  if (integer > MAX_U64) {
    throw new Error(`Invalid v4 ${name}: exceeds u64`)
  }
  return integer
}

function address(value: string, name: string): string {
  const normalized = normalizeSuiAddress(value)
  if (!isValidSuiAddress(normalized) || !/^(0x)?[a-f0-9]+$/i.test(value)) {
    throw new Error(`Invalid v4 ${name}: expected a Sui address`)
  }
  return normalized
}

async function requestV4<T>(url: URL, init?: RequestInit): Promise<T> {
  const response = await fetch(url.toString(), init)
  const text = await response.text()
  let body: { code?: number; msg?: string; data?: T } | undefined
  try {
    body = json.parse(text)
  } catch {
    throw new AggregatorError(`Invalid v4 response (HTTP ${response.status})`)
  }
  if (!response.ok || body?.code !== 200 || body.data == null) {
    const message = body?.msg || `v4 request failed (HTTP ${response.status})`
    throw new AggregatorError(message, body?.msg)
  }
  return body.data
}

export async function getRouterV4Result(
  endpoint: string,
  apiKey: string,
  params: FindRouterParamsV4
): Promise<RouterDataV4> {
  if (params.byAmountIn === false || ("liquidityChanges" in params && params.liquidityChanges != null)) {
    throw new Error("v4 requires exact-input quotes without liquidity changes")
  }

  const amount = u64(params.amount, "amount")
  if (amount === 0n) {
    throw new Error("v4 quote amount must be positive")
  }

  const url = v4Url(endpoint, "find_routes")
  const query = url.searchParams
  query.set("from", completionCoin(params.from))
  query.set("target", completionCoin(params.target))
  query.set("amount", amount.toString())
  query.set("by_amount_in", "true")
  query.set("v", SDK_VERSION.toString())
  if (params.sender !== undefined) query.set("sender", address(params.sender, "sender"))
  if (params.depth !== undefined) query.set("depth", params.depth.toString())
  if (params.splitCount !== undefined) query.set("split_count", params.splitCount.toString())
  if (params.providers?.length) query.set("providers", params.providers.join(","))
  if (params.includePools?.length) query.set("include_pools", params.includePools.join(","))
  if (params.excludePools?.length) query.set("exclude_pools", params.excludePools.join(","))
  if (apiKey) query.set("apikey", apiKey)

  const data = await requestV4<QuoteResponseV4>(url)
  if (!data.request_id) throw new AggregatorError("Invalid v4 quote response")
  return {
    ...parseRouteV4(data),
    quoteID: data.request_id,
    byAmountIn: true,
    gas: data.gas === undefined ? undefined : new BN(u64(data.gas, "quote gas").toString()),
  }
}

function parseRouteV4(data: MergeQuoteResponseV4["all_routes"][number]): MergeRouteV4 {
  const amountIn = u64(data.amount_in, "quote input")
  const amountOut = u64(data.amount_out, "quote output")
  if (amountOut === 0n || !data.paths?.length) {
    throw new AggregatorError("Invalid v4 quote response")
  }
  return {
    amountIn: new BN(amountIn.toString()),
    amountOut: new BN(amountOut.toString()),
    deviationRatio: data.deviation_ratio,
    paths: data.paths.map(path => ({
      provider: path.provider,
      from: path.from,
      target: path.target,
      feeRate: Number(path.fee_rate),
      amountIn: u64(path.amount_in, "path input").toString(),
      amountOut: u64(path.amount_out, "path output").toString(),
    })),
  }
}

export async function getMergeSwapV4Result(
  endpoint: string,
  apiKey: string,
  params: FindMergeSwapParamsV4
): Promise<MergeSwapRouterDataV4> {
  if (params.byAmountIn === false || ("liquidityChanges" in params && params.liquidityChanges != null)) {
    throw new Error("v4 requires exact-input quotes without liquidity changes")
  }
  if (!params.froms.length) throw new Error("v4 merge requires at least one input")
  const target = normalizeStructTag(params.target)
  const seen = new Set<string>()
  const froms = params.froms.map(input => {
    const coin_type = normalizeStructTag(input.coinType)
    if (coin_type === target || seen.has(coin_type)) {
      throw new Error("v4 merge inputs must be unique and different from the target")
    }
    seen.add(coin_type)
    const amount = u64(input.amount, "amount")
    if (amount === 0n) throw new Error("v4 quote amount must be positive")
    return { coin_type, amount }
  })
  const data = await requestV4<MergeQuoteResponseV4>(v4Url(endpoint, "multi_find_routes"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: json.stringify({
      froms,
      target,
      v: SDK_VERSION,
      sender: params.sender === undefined ? undefined : address(params.sender, "sender"),
      apikey: apiKey || undefined,
      depth: params.depth,
      split_count: params.splitCount,
      providers: params.providers?.join(",") || undefined,
      include_pools: params.includePools?.join(",") || undefined,
      exclude_pools: params.excludePools?.join(",") || undefined,
    }),
  })
  if (!data.request_id || data.all_routes?.length !== froms.length) {
    throw new AggregatorError("Invalid v4 merge quote response")
  }
  const allRoutes = data.all_routes.map(parseRouteV4)
  const total = u64(data.total_amount_out, "total quote output")
  if (allRoutes.some((route, i) => route.amountIn.toString() !== froms[i].amount.toString()) ||
      allRoutes.reduce((sum, route) => sum + BigInt(route.amountOut.toString()), 0n) !== total) {
    throw new AggregatorError("Inconsistent v4 merge quote amounts")
  }
  return {
    quoteID: data.request_id,
    totalAmountOut: new BN(total.toString()),
    allRoutes,
    gas: data.gas === undefined ? undefined : new BN(u64(data.gas, "quote gas").toString()),
  }
}

export async function buildV4Swap(
  endpoint: string,
  params: BuildSwapParamsV4 & { wallet: string }
): Promise<BuiltSwapV4> {
  return buildV4Transaction(endpoint, params, "swap")
}

export async function buildV4MergeSwap(
  endpoint: string,
  params: BuildSwapParamsV4 & { wallet: string }
): Promise<BuiltSwapV4> {
  return buildV4Transaction(endpoint, params, "merge_swap")
}

export async function composeV4Swap(
  endpoint: string,
  params: BuildRouterSwapParamsV4 & { wallet: string }
) {
  const { router, txb, inputCoin } = params
  const sender = txb.getData().sender
  if (sender && address(sender, "sender") !== address(params.wallet, "wallet")) {
    throw new AggregatorError("v4 PTB sender does not match the wallet", "PLAN_SENDER_MISMATCH")
  }
  const { data, wallet, to, minimum, expectedMinimum, expiryMs } = await requestV4Build(
    endpoint, {
      quoteID: router.quoteID, quoteAmountOut: router.amountOut, wallet: params.wallet,
      slippage: params.slippage, partner: params.partner,
    }, "swap/compose"
  )
  if (minimum !== expectedMinimum) throw new AggregatorError("Invalid v4 fragment minimum")
  return appendSwapFragment(txb, inputCoin, router, { data: data.data, wallet, to, minimum, expiryMs })
}

async function requestV4Build(
  endpoint: string,
  params: BuildSwapParamsV4 & { wallet: string },
  path: "swap/build" | "merge_swap/build" | "swap/compose"
) {
  if (!params.quoteID) throw new Error("v4 build requires a quoteID")
  const slippagePpm = Math.round(params.slippage * SLIPPAGE_DENOMINATOR)
  if (
    !Number.isFinite(params.slippage) || params.slippage < 0 || params.slippage >= 1 ||
    slippagePpm / SLIPPAGE_DENOMINATOR !== params.slippage
  ) {
    throw new Error("v4 slippage must be in [0, 1) with at most six decimal places")
  }

  const quoteAmountOut = u64(params.quoteAmountOut, "original quote output")
  const expectedMinimum = quoteAmountOut * BigInt(SLIPPAGE_DENOMINATOR - slippagePpm) /
    BigInt(SLIPPAGE_DENOMINATOR)
  if (expectedMinimum === 0n) {
    throw new AggregatorError("v4 minimum output is zero", "MIN_AMOUNT_OUT_ZERO")
  }

  const wallet = address(params.wallet, "wallet")
  const data = await requestV4<BuildResponseV4>(v4Url(endpoint, path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: json.stringify({
      request_id: params.quoteID,
      wallet,
      by_amount_in: true,
      slippage: params.slippage,
      partner: params.partner === undefined ? undefined : address(params.partner, "partner"),
      gas_budget: params.gasBudget === undefined ? undefined : u64(params.gasBudget, "gas budget"),
      gas_price: params.gasPrice === undefined ? undefined : u64(params.gasPrice, "gas price"),
    }),
  })

  const minimum = u64(data.min_amount_out, "minimum output")
  const expiryMs = Number(data.expiry_ms)
  if (!Number.isSafeInteger(expiryMs) || expiryMs <= Date.now()) {
    throw new AggregatorError("v4 build has expired", "QUOTE_EXPIRED")
  }
  const to = address(data.to, "router package")
  return { data, wallet, to, minimum, expectedMinimum, expiryMs }
}

async function buildV4Transaction(
  endpoint: string,
  params: BuildSwapParamsV4 & { wallet: string },
  kind: "swap" | "merge_swap"
): Promise<BuiltSwapV4> {
  const { data, wallet, to, minimum, expectedMinimum, expiryMs } =
    await requestV4Build(endpoint, params, `${kind}/build`)
  const transaction = Transaction.from(data.data)
  const { sender, commands, inputs } = transaction.getData()
  const contextIndex = commands.findIndex(command =>
    command.MoveCall?.package === to &&
    command.MoveCall.module === "router" &&
    command.MoveCall.function === `new_${kind}_context`
  )
  const create = commands[contextIndex]?.MoveCall
  if (kind === "merge_swap") {
    const confirmations = commands.filter(({ MoveCall }) =>
      MoveCall?.package === to && MoveCall.module === "router" && MoveCall.function === "confirm_merge_swap"
    )
    const batch = confirmations[0]?.MoveCall?.arguments[0]
    if (confirmations.length !== 1 || batch?.$kind !== "Result" || batch.Result !== contextIndex) {
      throw new AggregatorError("Invalid v4 merge confirmation")
    }
  }
  const minimumArgument = create?.arguments[4]
  const minimumInput = minimumArgument?.$kind === "Input" ? inputs[minimumArgument.Input] : undefined
  const minimumBytes = minimumInput?.$kind === "Pure" ? minimumInput.Pure.bytes : undefined
  const minimumValue = minimumBytes === undefined ? undefined : fromBase64(minimumBytes)
  if (
    sender !== wallet || minimum === 0n || minimumValue?.length !== 8 ||
    BigInt(bcs.u64().parse(minimumValue)) !== minimum
  ) {
    throw new AggregatorError("v4 transaction does not match the wallet or minimum output")
  }
  if (minimum !== expectedMinimum) {
    throw new AggregatorError("v4 minimum output does not match the original quote and slippage")
  }
  return { transaction, txBytes: data.data, to, minAmountOut: new BN(minimum.toString()), expiryMs }
}
