import { SuiGrpcClient } from "@mysten/sui/grpc"
import { MLDSA65Keypair } from "@mysten/sui/keypairs/mldsa65"
import { Transaction } from "@mysten/sui/transactions"
import { fromBase64 } from "@mysten/sui/utils"
import { verifyTransactionSignature } from "@mysten/sui/verify"
import { expect, test, vi } from "vitest"
import { AggregatorClient } from "~/index"

test("forwards an ML-DSA-65 signature over the original transaction bytes", async () => {
  const sender = "0xaa77f1b99fe98e090c215bc8244547fbe58637d9466141d65ecedfce16ffdd9c"
  const signer = MLDSA65Keypair.generate()
  const rpc = new SuiGrpcClient({ network: "mainnet", baseUrl: "https://rpc.test" })
  const client = new AggregatorClient({ client: rpc, signer: sender })
  const intercepted = new Error("Execution intercepted")
  const execute = vi.spyOn(rpc.core, "executeTransaction").mockRejectedValue(intercepted)

  const transaction = new Transaction()
  transaction.setSender(sender)
  transaction.setGasOwner(sender)
  transaction.setGasPrice(750)
  transaction.setGasBudget(50_000_000)
  transaction.setGasPayment([{
    objectId: "0xb", version: "1", digest: "11111111111111111111111111111111",
  }])
  transaction.transferObjects([transaction.gas], sender)
  const bytes = await transaction.build()

  await expect(client.sendTransaction(transaction, signer)).rejects.toBe(intercepted)

  expect(execute).toHaveBeenCalledTimes(1)
  const [{ signatures, transaction: submittedBytes }] = execute.mock.calls[0]
  expect(submittedBytes).toEqual(bytes)
  expect(signatures).toHaveLength(1)
  expect(fromBase64(signatures[0])[0]).toBe(0x07)
  const publicKey = await verifyTransactionSignature(bytes, signatures[0], { offline: true })
  expect(publicKey.equals(signer.getPublicKey())).toBe(true)
})
