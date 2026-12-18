import { bcs } from "@mysten/sui/bcs"
import type {
  Transaction, TransactionArgument, TransactionObjectArgument, TransactionResult,
} from "@mysten/sui/transactions"
import { normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils"
import { AggregatorError } from "./errors"
import type { MergeSwapInputCoin } from "./types/shared"
import type { MergeSwapRouterDataV4, RouterDataV4 } from "./v4"

export interface BuildRouterSwapParamsV4 {
  router: RouterDataV4
  txb: Transaction
  inputCoin: TransactionObjectArgument
  slippage: number
  wallet?: string
  partner?: string
}

export interface BuildMergeSwapParamsV4 extends Omit<BuildRouterSwapParamsV4, "router" | "inputCoin"> {
  router: MergeSwapRouterDataV4
  inputCoins: MergeSwapInputCoin[]
}

const fragment = bcs.struct("SwapFragment", {
  inputs: bcs.vector(bcs.enum("FragmentInput", {
    Pure: bcs.byteVector(),
    Object: bcs.Address,
    Shared: bcs.tuple([bcs.Address, bcs.u64(), bcs.bool()]),
  })),
  commands: bcs.vector(bcs.Command),
})

const swapPlan = bcs.struct("SwapPlanV1", {
  vault: bcs.Address,
  signerVersion: bcs.u64(),
  policyVersion: bcs.u64(),
  sender: bcs.Address,
  from: bcs.string(),
  target: bcs.string(),
  amountIn: bcs.u64(),
  amountOut: bcs.u64(),
  quoteID: bcs.string(),
  expiryMs: bcs.u64(),
})

const mergePlan = bcs.struct("MergeSwapPlan", {
  vault: bcs.Address,
  signerVersion: bcs.u64(),
  policyVersion: bcs.u64(),
  sender: bcs.Address,
  inputs: bcs.vector(bcs.struct("MergeSwapInput", { coinType: bcs.string(), amount: bcs.u64() })),
  target: bcs.string(),
  amountOut: bcs.u64(),
  quoteID: bcs.string(),
  expiryMs: bcs.u64(),
})

type Fragment = ReturnType<typeof fragment.parse>
type Arg = ReturnType<typeof bcs.Argument.parse>
type Build = { data: string; wallet: string; to: string; minimum: bigint; expiryMs: number }

function invalid(): never {
  throw new AggregatorError("Invalid v4 swap fragment", "INVALID_SWAP_PLAN")
}

function validate({ inputs, commands }: Fragment, router: RouterDataV4 | MergeSwapRouterDataV4, build: Build) {
  const pure = (arg: Arg) => arg?.$kind === "Input" ? inputs[arg.Input]?.Pure ?? invalid() : invalid()
  const merge = "allRoutes" in router
  const count = merge ? router.allRoutes.length : 1
  for (let i = 0; i < count; i++) if (inputs[i]?.Pure?.length !== 0) invalid()
  const last = commands[commands.length - 1]?.MoveCall
  const context = last?.arguments[0]?.Result
  if (context == null || last?.package !== build.to || last.module !== "router" ||
      last.function !== (merge ? "confirm_merge_swap" : "confirm_swap") || context >= commands.length - 2) invalid()
  const create = commands[context]?.MoveCall
  if (create?.package !== build.to || create.module !== "router" ||
      create.function !== (merge ? "new_merge_swap_context" : "new_swap_context") ||
      create.arguments.length !== (merge ? 6 : 9) ||
      last.typeArguments[0] !== create.typeArguments[merge ? 0 : 1]) invalid()

  const bytes = bcs.byteVector().parse(pure(create.arguments[2]))
  const plan = merge ? mergePlan.parse(bytes) : swapPlan.parse(bytes)
  if (merge) {
    if (!("inputs" in plan) || plan.inputs.length !== count ||
        plan.amountOut !== router.totalAmountOut.toString() ||
        normalizeStructTag(plan.target) !== normalizeStructTag(create.typeArguments[0]) ||
        last.arguments.length !== 3 || last.arguments[1].Input !== create.arguments[0].Input ||
        last.arguments[2].Input !== create.arguments[1].Input) invalid()
    for (const [index, route] of router.allRoutes.entries()) {
      const input = plan.inputs[index]
      if (input.amount !== route.amountIn.toString() ||
          normalizeStructTag(input.coinType) !== normalizeStructTag(route.paths[0].from) ||
          normalizeStructTag(plan.target) !== normalizeStructTag(route.paths[route.paths.length - 1].target)) invalid()
    }
  } else if (!("amountIn" in plan) || plan.amountIn !== router.amountIn.toString() ||
      plan.amountOut !== router.amountOut.toString() || create.arguments[5].Input !== 0 ||
      bcs.u32().parse(pure(create.arguments[6])) !== 0) invalid()
  const minimum = pure(create.arguments[4])
  const vault = create.arguments[1].Input
  if (vault == null || (inputs[vault]?.Shared?.[0] ?? inputs[vault]?.Object) !== plan.vault ||
      bcs.byteVector().parse(pure(create.arguments[3])).length !== 96) invalid()
  if (minimum.length !== 8 || BigInt(bcs.u64().parse(minimum)) !== build.minimum ||
      plan.quoteID !== router.quoteID || Number(plan.expiryMs) !== build.expiryMs ||
      (plan.sender !== normalizeSuiAddress("0x0") && plan.sender !== build.wallet)) invalid()

  let leg: number | undefined
  let finished = 0
  for (const [i, command] of commands.entries()) {
    if (command.SplitCoins) {
      const split = command.SplitCoins
      if (i >= context || !split.coin.GasCoin || !split.amounts.length ||
          split.amounts.some(arg => (arg.Input ?? -1) < count || pure(arg).length !== 8)) invalid()
      continue
    }
    const call = command.MoveCall
    if (!call) invalid()
    let placeholder = !merge && i === context ? 5 : -1
    if (call.package === build.to && call.module === "router" &&
        i !== context && i !== commands.length - 1) {
      if (!merge || i <= context || call.arguments.length !== 2 || call.arguments[0].Result !== context) invalid()
      if (call.function === "start_merge_swap_leg") {
        if (leg !== undefined || finished >= count || call.arguments[1].Input !== finished ||
            normalizeStructTag(call.typeArguments[0]) !== normalizeStructTag(router.allRoutes[finished].paths[0].from) ||
            call.typeArguments[1] !== create.typeArguments[0]) invalid()
        leg = i
        placeholder = 1
      } else if (call.function === "finish_merge_swap_leg") {
        if (leg === undefined || call.arguments[1].Result !== leg || i <= leg + 1 ||
            call.typeArguments[0] !== create.typeArguments[0]) invalid()
        finished++
        leg = undefined
      } else invalid()
    } else if (merge && i > context && i < commands.length - 1 && leg === undefined) invalid()
    for (const [j, arg] of call.arguments.entries()) {
      switch (arg.$kind) {
        case "Input":
          if (!inputs[arg.Input] || (arg.Input < count && j !== placeholder)) invalid()
          break
        case "Result":
          if (arg.Result >= i) invalid()
          break
        case "NestedResult": {
          const [index, sub] = arg.NestedResult
          const split = commands[index]?.SplitCoins
          if (index >= i || (split && sub >= split.amounts.length)) invalid()
          break
        }
        default: invalid()
      }
    }
  }
  if (merge && (leg !== undefined || finished !== count)) invalid()
}

export function appendSwapFragment(
  txb: Transaction,
  inputCoins: TransactionObjectArgument[],
  router: RouterDataV4 | MergeSwapRouterDataV4,
  build: Build
): TransactionObjectArgument {
  const data = fragment.fromBase64(build.data)
  validate(data, router, build)
  const sender = txb.getData().sender
  if (sender && normalizeSuiAddress(sender) !== build.wallet) {
    throw new AggregatorError("PTB sender changed", "PLAN_SENDER_MISMATCH")
  }
  const inputs = data.inputs.map((input, i): TransactionArgument => {
    if (i < inputCoins.length) return inputCoins[i]
    switch (input.$kind) {
      case "Pure": return txb.pure(input.Pure)
      case "Object": return txb.object(input.Object)
      case "Shared": {
        const [objectId, initialSharedVersion, mutable] = input.Shared
        return txb.sharedObjectRef({ objectId, initialSharedVersion, mutable })
      }
    }
  })
  const results: TransactionResult[] = []
  const resolve = (arg: Arg): TransactionArgument => {
    switch (arg.$kind) {
      case "Input": return inputs[arg.Input]
      case "Result": return results[arg.Result]
      case "NestedResult": return results[arg.NestedResult[0]][arg.NestedResult[1]]
      default: return invalid()
    }
  }
  for (const command of data.commands) {
    if (command.SplitCoins) {
      results.push(txb.splitCoins(txb.gas, command.SplitCoins.amounts.map(resolve)))
    } else {
      const call = command.MoveCall!
      results.push(txb.moveCall({ ...call, arguments: call.arguments.map(resolve) }))
    }
  }
  return results[results.length - 1]
}
