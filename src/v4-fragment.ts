import { bcs } from "@mysten/sui/bcs"
import type {
  Transaction, TransactionArgument, TransactionObjectArgument, TransactionResult,
} from "@mysten/sui/transactions"
import { normalizeSuiAddress } from "@mysten/sui/utils"
import { AggregatorError } from "./errors"
import type { RouterDataV4 } from "./v4"

export interface BuildRouterSwapParamsV4 {
  router: RouterDataV4
  txb: Transaction
  inputCoin: TransactionObjectArgument
  slippage: number
  wallet?: string
  partner?: string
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

type Fragment = ReturnType<typeof fragment.parse>
type Arg = ReturnType<typeof bcs.Argument.parse>
type Build = { data: string; wallet: string; to: string; minimum: bigint; expiryMs: number }

function invalid(): never {
  throw new AggregatorError("Invalid v4 swap fragment", "INVALID_SWAP_PLAN")
}

function validate({ inputs, commands }: Fragment, router: RouterDataV4, build: Build) {
  const pure = (arg: Arg) => arg?.$kind === "Input" ? inputs[arg.Input]?.Pure ?? invalid() : invalid()
  const last = commands[commands.length - 1]?.MoveCall
  const context = last?.arguments[0]?.Result
  if (context == null || last?.package !== build.to || last.module !== "router" ||
      last.function !== "confirm_swap" || context >= commands.length - 2) invalid()
  const create = commands[context]?.MoveCall
  if (create?.package !== build.to || create.module !== "router" ||
      create.function !== "new_swap_context" || create.arguments.length !== 9 ||
      create.arguments[5].Input !== 0 || inputs[0]?.Pure?.length !== 0 ||
      last.typeArguments[0] !== create.typeArguments[1]) invalid()

  const plan = swapPlan.parse(bcs.byteVector().parse(pure(create.arguments[2])))
  const minimum = pure(create.arguments[4])
  const vault = create.arguments[1].Input
  if (vault == null || (inputs[vault]?.Shared?.[0] ?? inputs[vault]?.Object) !== plan.vault ||
      bcs.byteVector().parse(pure(create.arguments[3])).length !== 96) invalid()
  if (minimum.length !== 8 || BigInt(bcs.u64().parse(minimum)) !== build.minimum ||
      plan.quoteID !== router.quoteID || plan.amountIn !== router.amountIn.toString() ||
      plan.amountOut !== router.amountOut.toString() || Number(plan.expiryMs) !== build.expiryMs ||
      (plan.sender !== normalizeSuiAddress("0x0") && plan.sender !== build.wallet) ||
      bcs.u32().parse(pure(create.arguments[6])) !== 0) invalid()

  for (const [i, command] of commands.entries()) {
    if (command.SplitCoins) {
      const split = command.SplitCoins
      if (i >= context || !split.coin.GasCoin || !split.amounts.length ||
          split.amounts.some(arg => arg.Input === 0 || pure(arg).length !== 8)) invalid()
      continue
    }
    const call = command.MoveCall
    if (!call) invalid()
    if (call.package === build.to && call.module === "router" &&
        i !== context && i !== commands.length - 1) invalid()
    for (const [j, arg] of call.arguments.entries()) {
      switch (arg.$kind) {
        case "Input":
          if (!inputs[arg.Input] || (arg.Input === 0 && (i !== context || j !== 5))) invalid()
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
}

export function appendSwapFragment(
  txb: Transaction,
  inputCoin: TransactionObjectArgument,
  router: RouterDataV4,
  build: Build
): TransactionObjectArgument {
  const data = fragment.fromBase64(build.data)
  validate(data, router, build)
  const sender = txb.getData().sender
  if (sender && normalizeSuiAddress(sender) !== build.wallet) {
    throw new AggregatorError("PTB sender changed", "PLAN_SENDER_MISMATCH")
  }
  const inputs = data.inputs.map((input, i): TransactionArgument => {
    if (i === 0) return inputCoin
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
