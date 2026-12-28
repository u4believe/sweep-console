// The smart-contract delegate's send path, against the real EntryPoint on a
// fork: what is recorded must be exactly what lands, one entry per operation.

import assert from "node:assert/strict";
import { createTestClient, http, keccak256, parseEther, publicActions, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { toCircleSmartAccount } from "@circle-fin/modular-wallets-core";

if (new URL(process.env.DATABASE_URL ?? "").hostname !== "127.0.0.1") throw new Error("refusing to run against anything but a local database");

const OK = "0x0000000000000000000000000000000000d31e60" as const;
const BAD = "0x0000000000000000000000000000000000d31e61" as const;
const MODE = `0x${"0".repeat(64)}` as Hex;

async function main() {
  const url = process.env.ANVIL_FORK_URL!;
  process.env.DELEGATION_RPC_84532 = url;
  const { redeemBatchViaSelfBundler, redeemViaSelfBundler } = await import("../../src/lib/chain/delegate-msca");
  const { resolveSubmission } = await import("../../src/lib/chain/submission");
  type Submission = import("../../src/lib/chain/submission").Submission;

  const chain = createTestClient({ mode: "anvil", transport: http(url) }).extend(publicActions);
  await chain.setCode({ address: OK, bytecode: "0x600160005401600055600160005260206000f3" });
  await chain.setCode({ address: BAD, bytecode: "0x60006000fd" });
  const owner = privateKeyToAccount(generatePrivateKey());
  await chain.setBalance({ address: owner.address, value: parseEther("5") });
  const delegate = (await toCircleSmartAccount({ client: chain as never, owner: owner as never })).address;
  const calls = async () => Number((await chain.getStorageAt({ address: OK, slot: "0x0" })) ?? 0);
  const item = (ref: string, delegationManager: Hex) => ({ ref, delegationManager, context: "0x01" as Hex, mode: MODE, executionCallDatas: ["0x02" as Hex] });
  const ask = (s: Submission, opHash?: Hex) => resolveSubmission({ txHash: s.txHash, rawTx: s.rawTx, rpcUrl: url, submittedAt: new Date(), opHash });

  let saved: Submission | undefined;
  const record = async (s: Submission) => {
    saved = s;
    assert.equal(await chain.getTransactionReceipt({ hash: s.txHash }).catch(() => null), null, "recorded before it was sent");
  };

  const one = await redeemViaSelfBundler({
    chainId: 84532, delegationManager: OK, delegate, owner, record,
    redemptions: [{ context: "0x01", executionCallData: "0x02", mode: MODE }],
  });
  assert.equal(saved!.txHash, one.txHash); assert.equal(keccak256(saved!.rawTx), one.txHash);
  assert.equal((await ask(saved!)).state, "succeeded"); assert.equal(await calls(), 1);
  console.log("PASS  smart-contract delegate: one payment is recorded, sent and recognised");

  const batch = await redeemBatchViaSelfBundler({ chainId: 84532, delegate, owner, record, items: [item("a", OK), item("b", BAD), item("c", OK)] });
  assert.deepEqual(["a", "b", "c"].map((r) => batch.results.get(r)?.success), [true, false, true]);
  const states = await Promise.all(["a", "b", "c"].map(async (r) => (await ask(saved!, saved!.opHashes!.get(r))).state));
  assert.deepEqual(states, ["succeeded", "reverted", "succeeded"]); assert.equal(await calls(), 3);
  console.log("PASS  smart-contract delegate: in a shared transaction each payment keeps its own outcome");

  await assert.rejects(redeemViaSelfBundler({
    chainId: 84532, delegationManager: OK, delegate, owner, redemptions: [{ context: "0x01", executionCallData: "0x02", mode: MODE }],
    record: async () => { throw new Error("database timeout"); },
  }), /nothing was sent/);
  assert.equal(await calls(), 3);
  console.log("PASS  smart-contract delegate: if it cannot be recorded, it is not sent");
  process.exit(0);
}
main().catch((e) => { console.error("FAIL  smart-contract delegate\n", String((e as Error).stack).slice(0, 1500)); process.exit(1); });
