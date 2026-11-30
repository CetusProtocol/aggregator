import { bcs } from "@mysten/sui/bcs"
import { Transaction } from "@mysten/sui/transactions"
import { fromBase64, isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils"
import BN from "bn.js"
import JSONbig from "json-bigint"
import { SDK_VERSION } from "./api"
import { AggregatorError } from "./errors"
import type { FindRouterParams } from "./types/shared"
import { completionCoin } from "./utils/coin"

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
    .replace(/\/(find_routes|swap\/build)$/, "")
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
  const amountIn = u64(data.amount_in, "quote input")
  const amountOut = u64(data.amount_out, "quote output")
  if (!data.request_id || amountIn !== amount || amountOut === 0n || !data.paths?.length) {
    throw new AggregatorError("Invalid v4 quote response")
  }
  return {
    quoteID: data.request_id,
    amountIn: new BN(amountIn.toString()),
    amountOut: new BN(amountOut.toString()),
    byAmountIn: true,
    deviationRatio: data.deviation_ratio,
    gas: data.gas === undefined ? undefined : new BN(u64(data.gas, "quote gas").toString()),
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

export async function buildV4Swap(
  endpoint: string,
  params: BuildSwapParamsV4 & { wallet: string }
): Promise<BuiltSwapV4> {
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
  const data = await requestV4<BuildResponseV4>(v4Url(endpoint, "swap/build"), {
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
  const transaction = Transaction.from(data.data)
  const { sender, commands, inputs } = transaction.getData()
  const create = commands.find(command =>
    command.MoveCall?.package === to &&
    command.MoveCall.module === "router" &&
    command.MoveCall.function === "new_swap_context"
  )?.MoveCall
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
