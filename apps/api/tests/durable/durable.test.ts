// Interrupt each money path at its worst moment and count what the chain did.
// Run through run.sh, which supplies a disposable database and chain.

import http from "node:http";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { createTestClient, http as rpc, publicActions, walletActions, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const db = new URL(process.env.DATABASE_URL ?? "");
if (db.hostname !== "127.0.0.1") throw new Error("refusing to run against anything but a local database");

// ─── A chain connection that can fail on request ─────────────────────────────
// "lost": the node takes the transaction and the reply never arrives.
// "blocked": the transaction never reaches the node.
let fault: "none" | "lost" | "blocked" = "none";
const proxy = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", async () => {
    // anvil suggests a 1 gwei tip, far above any L2, and top-ups refuse to pay it.
    if (body.includes('"eth_maxPriorityFeePerGas"')) {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0xf4240" }));
    }
    const sending = body.includes("eth_sendRawTransaction");
    if (sending && fault === "blocked") return void res.writeHead(502).end();
    const r = await fetch(process.env.ANVIL_URL!, { method: "POST", headers: { "content-type": "application/json" }, body });
    const text = await r.text();
    if (sending && fault === "lost") return void res.writeHead(502).end();
    res.writeHead(200, { "content-type": "application/json" }).end(text);
  });
});

// A stand-in for Circle's API: the test says what it answers.
let circle: (path: string, body?: Record<string, unknown>) => unknown = () => null;
const circleServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => {
    const data = circle(req.url!.split("?")[0]!, body ? JSON.parse(body) : undefined);
    res.writeHead(data === null ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
  });
});

const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
] as const;
const relayer = privateKeyToAccount(KEYS[0]);
const batcher = privateKeyToAccount(KEYS[1]); // used as a 7702 delegate
const MANAGER = "0x00000000000000000000000000000000000d31e6" as const;
const PAYER = "0x00000000000000000000000000000000000fa7e1" as const;
const CREATOR = "0x1111111111111111111111111111111111111111";
// Counts its calls in slot 0. "Redeemed" means "called" here.
const COUNTER = "0x600160005401600055600160005260206000f3" as Hex;
const REVERTS = "0x60006000fd" as Hex;
// Also counts, and costs more the longer its input: two transfers cost more than
// one, as on the real contract.
const COSTLY = "0x6001600054016000553660051c5b8015601d5780805560019003600d565b00" as Hex;
// USDC as far as signed transfers go: balances, and one-use authorizations
// checked with ecrecover. solc 0.8.24, optimized.
const SIGNED_TOKEN = "0x608060405234801561001057600080fd5b50600436106100625760003560e01c806306fdde031461006757806340c10f191461009957806354fd4d50146100ae57806370a08231146100cb578063e3ee160e146100f9578063e94a01021461010c575b600080fd5b6040805180820190915260048152635553444360e01b60208201525b6040516100909190610407565b60405180910390f35b6100ac6100a7366004610472565b61014a565b005b6040805180820190915260018152601960f91b6020820152610083565b6100eb6100d936600461049c565b60006020819052908152604090205481565b604051908152602001610090565b6100ac6101073660046104be565b61017b565b61013a61011a366004610472565b600160209081526000928352604080842090915290825290205460ff1681565b6040519015158152602001610090565b6001600160a01b0382166000908152602081905260408120805483929061017290849061055c565b90915550505050565b854211801561018957508442105b80156101b957506001600160a01b038916600090815260016020908152604080832087845290915290205460ff16155b6101c257600080fd5b604080517f8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f6020808301919091527fd6aca1be9729c13d677335161321649cccae6a591554772516700f986f942eaa828401527fad7c5bef027816a800da1736444fb58a807ef4c9603b7848673f7e3a68eb14a560608301524660808301523060a0808401919091528351808403909101815260c0830184528051908201207f7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a226760e08401526001600160a01b038d81166101008501819052908d1661012085015261014084018c905261016084018b905261018084018a90526101a08085018a9052855180860390910181526101c085019095528451949092019390932061190160f01b6101e08401526101e283018490526102028301819052916001906102220160408051601f198184030181528282528051602091820120600084529083018083525260ff891690820152606081018790526080810186905260a0016020604051602081039080840390855afa158015610362573d6000803e3d6000fd5b505050602060405103516001600160a01b03161461037f57600080fd5b6001600160a01b038b1660008181526001602081815260408084208b85528252808420805460ff19169093179092559282529181905290812080548b92906103c8908490610575565b90915550506001600160a01b038a16600090815260208190526040812080548b92906103f590849061055c565b90915550505050505050505050505050565b60006020808352835180602085015260005b8181101561043557858101830151858201604001528201610419565b506000604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b038116811461046d57600080fd5b919050565b6000806040838503121561048557600080fd5b61048e83610456565b946020939093013593505050565b6000602082840312156104ae57600080fd5b6104b782610456565b9392505050565b60008060008060008060008060006101208a8c0312156104dd57600080fd5b6104e68a610456565b98506104f460208b01610456565b975060408a0135965060608a0135955060808a0135945060a08a0135935060c08a013560ff8116811461052657600080fd5b8093505060e08a013591506101008a013590509295985092959850929598565b634e487b7160e01b600052601160045260246000fd5b8082018082111561056f5761056f610546565b92915050565b8181038181111561056f5761056f61054656" as Hex;
const RICH = "0x640fffffffff60005260206000f3" as Hex; // every balance is plenty

async function main() {
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  await new Promise<void>((r) => circleServer.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    CIRCLE_BASE_URL: `http://127.0.0.1:${(circleServer.address() as { port: number }).port}`, CIRCLE_API_KEY: "test", CIRCLE_ACCOUNT_TYPE: "SCA",
    DELEGATION_RPC_84532: url, RPC_URL_BASE: url, ARC_TESTNET_RPC_URL: url, SUPPORTED_SOURCE_CHAINS: "base",
    PLATFORM_PRIVATE_KEY: KEYS[0], RENEWAL_DELEGATE_PRIVATE_KEY: KEYS[1], EXTERNAL_RELAYER_PRIVATE_KEY: KEYS[0],
    PLATFORM_TREASURY_ADDRESS: "0x2222222222222222222222222222222222222222",
    PLATFORM_FEE_BPS: "100", DIRECT_SETTLEMENT_ENABLED: "true", DELEGATE_7702_ENABLED: "true",
    PLATFORM_API_SIGNING_SECRET: "test", JWT_SECRET: "test", TOTP_ENCRYPTION_KEY: "11".repeat(32),
  });

  const { prisma } = await import("../../src/lib/prisma");
  // A signer that is not ours means a real configuration leaked in. Stop.
  const { getGasRelayerAccount, getSettlementAddress, knownDelegates } = await import("../../src/lib/chain/signers");
  const ours = [relayer.address, batcher.address] as string[];
  const held = [...knownDelegates(), getSettlementAddress(), ...(getGasRelayerAccount() ? [getGasRelayerAccount()!.address] : [])];
  if (held.some((a) => !ours.includes(a))) throw new Error(`refusing to run: a key that is not a test key is loaded (${held.join(", ")})`);
  const { getSourceChain } = await import("../../src/lib/gateway/chains");
  const { executeCharge } = await import("../../src/billing/direct-charge");
  const { runDelegatedRenewalsOnce, resumeRenewalsOnce } = await import("../../src/billing/delegated-renewal");
  const { executeCrossChainActivation } = await import("../../src/lib/checkout/cctp-activate");
  const { claimJobs, enqueue, finishJob, jobNetwork } = await import("../../src/lib/jobs/queue");
  const { runJob } = await import("../../src/lib/jobs/worker");
  const { RetryLater } = await import("../../src/lib/jobs/retry");
  const { deliverDueWebhooks } = await import("../../src/lib/webhooks/delivery");
  const { DELEGATOR_IMPL } = await import("../../src/lib/chain/delegate-7702");

  const chain = createTestClient({ mode: "anvil", transport: rpc(process.env.ANVIL_URL!) }).extend(publicActions).extend(walletActions);
  const usdc = getSourceChain("base").usdc;
  await chain.setCode({ address: usdc, bytecode: RICH });
  await chain.setCode({ address: MANAGER, bytecode: COUNTER });
  await chain.setCode({ address: PAYER, bytecode: "0x00" });
  await chain.setCode({ address: DELEGATOR_IMPL, bytecode: COUNTER });
  const slot = async (address: Hex) => Number((await chain.getStorageAt({ address, slot: "0x0" })) ?? 0);

  let n = 0;
  const id = (p: string) => `${p}_${++n}`;
  const merchant = await prisma.merchant.create({
    data: {
      merchantId: "m", email: "m@example.test", name: "M", webhookSecret: "s",
      walletAddress: CREATOR, walletType: "external", addressVerifiedAt: new Date(),
    },
  });
  // Two endpoints for the same events: the second used to be dropped silently.
  for (const e of ["a", "b"]) {
    await prisma.webhookEndpoint.create({
      data: {
        endpointId: `we_${e}`, merchantId: merchant.id, url: `https://${e}.example.test`, secret: "s", isTestMode: true,
        events: ["charge.succeeded", "charge.failed", "subscription.renewed", "payment.succeeded", "subscription.created", "checkout.session.completed", "subscription.cancelled"],
      },
    });
  }
  const plan = await prisma.plan.create({ data: { planId: "p", merchantId: merchant.id, name: "P", amount: 5_000_000n, interval: "monthly" } });
  const MONTH = 2_592_000;
  const grant = (over: Record<string, unknown>) =>
    prisma.renewalDelegation.create({
      data: {
        mandateId: id("g"), merchantId: merchant.id, walletAddress: PAYER, delegateAddress: relayer.address, chainId: 84532,
        token: usdc, periodAmount: 10_000_000n, periodDuration: MONTH, expiry: new Date(Date.now() + 1e10),
        delegationManager: MANAGER, context: "0x01", dependencies: [], ...over,
      },
    });
  const newCharge = async (manager: Hex = MANAGER) => {
    const m = await prisma.mandate.create({
      data: {
        mandateId: id("mdt"), merchantId: merchant.id, externalRef: "u", maxAmount: 10_000_000n, periodDuration: MONTH, interval: "monthly",
        expiresAt: new Date(Date.now() + 1e10), sessionToken: id("tok"), linkExpiresAt: new Date(Date.now() + 1e9), status: "active",
        walletAddress: PAYER, chains: ["base"], authorizedAt: new Date(), isTestMode: true,
      },
    });
    await grant({ sessionId: m.mandateId, mode: "external", delegationManager: manager });
    return prisma.charge.create({
      data: { chargeId: id("chg"), merchantId: merchant.id, mandateId: m.id, amount: 5_000_000n, status: "pending", isTestMode: true },
    });
  };
  const charge = (cid: string) => prisma.charge.findUniqueOrThrow({ where: { id: cid } });
  const events = (type: string, key: string) =>
    prisma.webhookDelivery.count({ where: { eventType: type, payload: { path: ["data", key.split("=")[0]!], equals: key.split("=")[1]! } } });
  const waiting = (e: unknown) => e instanceof RetryLater;

  const tests: Array<[string, () => Promise<void>]> = [];
  const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

  // ─── Rail charges ──────────────────────────────────────────────────────────
  test("a charge collects once and tells both endpoints", async () => {
    const c = await newCharge(); const before = await slot(MANAGER);
    await executeCharge(c.id); await executeCharge(c.id);
    assert.equal((await charge(c.id)).status, "succeeded");
    assert.equal(await slot(MANAGER), before + 1);
    assert.equal(await events("charge.succeeded", `charge_id=${c.chargeId}`), 2);
    assert.equal(await prisma.job.count({ where: { dedupeKey: `charge-receipt:${c.id}` } }), 1);
  });
  test("a payment is given enough gas for both of its transfers", async () => {
    const costly = "0x00000000000000000000000000000000000d31e7";
    await chain.setCode({ address: costly, bytecode: COSTLY });
    const c = await newCharge(costly);
    await executeCharge(c.id);
    assert.equal((await charge(c.id)).status, "succeeded");
  });
  test("connection lost AFTER the node took it: resumed, not repeated, never 'failed'", async () => {
    const c = await newCharge(); const before = await slot(MANAGER);
    fault = "lost"; await assert.rejects(executeCharge(c.id), waiting);
    assert.equal((await charge(c.id)).status, "pending");
    fault = "none"; await executeCharge(c.id);
    assert.equal((await charge(c.id)).status, "succeeded");
    assert.equal(await slot(MANAGER), before + 1);
  });
  test("connection lost BEFORE the node took it: the same transaction is re-sent", async () => {
    const c = await newCharge(); const before = await slot(MANAGER);
    fault = "blocked"; await assert.rejects(executeCharge(c.id), waiting);
    const sent = (await charge(c.id)).submittedTxHash;
    fault = "none"; await assert.rejects(executeCharge(c.id), waiting); // re-sends
    await executeCharge(c.id);
    const done = await charge(c.id);
    assert.equal(done.status, "succeeded"); assert.equal(done.txHash, sent);
    assert.equal(await slot(MANAGER), before + 1);
  });
  test("three workers on one charge: one payment", async () => {
    const c = await newCharge(); const before = await slot(MANAGER);
    await Promise.allSettled([1, 2, 3].map(() => executeCharge(c.id)));
    await executeCharge(c.id).catch(() => undefined);
    assert.equal((await charge(c.id)).status, "succeeded");
    assert.equal(await slot(MANAGER), before + 1);
    assert.equal(await events("charge.succeeded", `charge_id=${c.chargeId}`), 2);
  });
  test("a revert is a failure, reported once", async () => {
    const c = await newCharge();
    await chain.setCode({ address: MANAGER, bytecode: REVERTS });
    await executeCharge(c.id);
    await chain.setCode({ address: MANAGER, bytecode: COUNTER });
    assert.equal((await charge(c.id)).status, "failed");
    assert.equal(await events("charge.failed", `charge_id=${c.chargeId}`), 2);
  });
  test("a transaction whose nonce was taken: waits, then starts over", async () => {
    const c = await newCharge(); const before = await slot(MANAGER);
    fault = "blocked"; await assert.rejects(executeCharge(c.id), waiting); fault = "none";
    const nonce = await chain.getTransactionCount({ address: relayer.address });
    await chain.impersonateAccount({ address: relayer.address });
    await chain.sendUnsignedTransaction({ from: relayer.address, to: CREATOR, value: 1n, nonce });
    await assert.rejects(executeCharge(c.id), waiting); // too soon to be sure
    await prisma.charge.update({ where: { id: c.id }, data: { submittedAt: new Date(Date.now() - 20 * 60_000) } });
    await executeCharge(c.id);
    assert.equal((await charge(c.id)).status, "succeeded");
    assert.equal(await slot(MANAGER), before + 1);
  });

  // ─── Renewals ──────────────────────────────────────────────────────────────
  const newSub = async (delegate: string = relayer.address) => {
    const s = await prisma.subscription.create({
      data: {
        subscriptionId: id("sub"), merchantId: merchant.id, planId: plan.id, externalRef: "u", walletAddress: PAYER, status: "active",
        activationMethod: "cctp", currentPeriodStart: new Date(Date.now() - 3e9), currentPeriodEnd: new Date(Date.now() - 1000), isTestMode: true,
      },
    });
    await grant({ subscriptionId: s.id, mode: "hosted", delegateAddress: delegate });
    return s;
  };
  const later = new Date(Date.now() + 10 * 60_000);
  const paid = (sid: string) => prisma.payment.count({ where: { subscriptionId: sid } });
  test("a renewal interrupted mid-payment is finished, once", async () => {
    const s = await newSub(); const before = await slot(MANAGER);
    fault = "lost"; const [o] = await runDelegatedRenewalsOnce(); fault = "none";
    assert.equal(o!.result, "unconfirmed"); assert.equal(await paid(s.id), 0);
    await runDelegatedRenewalsOnce(); // must not take it again
    assert.equal(await slot(MANAGER), before + 1);
    await Promise.all([resumeRenewalsOnce(later), resumeRenewalsOnce(later)]);
    await resumeRenewalsOnce(later);
    assert.equal(await paid(s.id), 1); assert.equal(await slot(MANAGER), before + 1);
    const now = await prisma.subscription.findUniqueOrThrow({ where: { id: s.id } });
    assert.equal(now.currentPeriodEnd.getTime(), s.currentPeriodEnd.getTime() + MONTH * 1000);
  });
  test("a batch of renewals in one 7702 transaction, interrupted, settles each once", async () => {
    const subs = [await newSub(batcher.address), await newSub(batcher.address), await newSub(batcher.address)];
    const before = await slot(batcher.address);
    fault = "lost"; const out = await runDelegatedRenewalsOnce(); fault = "none";
    assert.deepEqual(out.map((o) => o.result), ["unconfirmed", "unconfirmed", "unconfirmed"]);
    await resumeRenewalsOnce(later);
    for (const s of subs) assert.equal(await paid(s.id), 1);
    assert.equal(await slot(batcher.address), before + 1);
  });
  test("an abandoned claim is released; one from before this change is left alone", async () => {
    const [a, b] = [await newSub(), await newSub()];
    const old = new Date(Date.now() - 3 * 3600_000);
    for (const [s, tracked] of [[a, true], [b, false]] as const) {
      await prisma.renewalClaim.create({ data: { subscriptionId: s.id, periodKey: String(s.currentPeriodEnd.getTime()), tracked, createdAt: old } });
    }
    await resumeRenewalsOnce();
    assert.equal(await prisma.renewalClaim.count({ where: { subscriptionId: a.id } }), 0);
    assert.equal(await prisma.renewalClaim.count({ where: { subscriptionId: b.id } }), 1);
    await prisma.subscription.deleteMany({ where: { id: { in: [a.id, b.id] } } });
  });

  // ─── First payment at checkout ─────────────────────────────────────────────
  const customer = await prisma.customer.create({ data: { customerId: "c", merchantId: merchant.id, email: "c@example.test", emailVerifiedAt: new Date() } });
  const newCheckout = async (sweeps: number, planId = plan.id) => {
    const s = await prisma.checkoutSession.create({
      data: { sessionId: id("cs"), merchantId: merchant.id, planId, externalRef: "u", successUrl: "https://x", cancelUrl: "https://x", sessionToken: id("tok"), expiresAt: new Date(Date.now() + 1e9), isTestMode: true },
    });
    await grant({ sessionId: s.sessionId, mode: "hosted" });
    const rows = [];
    for (let i = 0; i < sweeps; i++) {
      rows.push(await prisma.sweep.create({ data: { sweepId: id("swp"), sessionId: s.id, walletAddress: PAYER, status: "depositing", totalAmount: 5_000_000n, priceAmount: 5_000_000n, subscriberEmail: customer.email, customerId: customer.id } }));
    }
    return { s, rows };
  };
  const clearSubs = async () => {
    await prisma.payment.deleteMany({});
    await prisma.subscription.deleteMany({});
  };
  test("a checkout interrupted after paying activates, and never says 'failed'", async () => {
    await clearSubs();
    const { s, rows } = await newCheckout(1); const before = await slot(MANAGER);
    fault = "lost"; await assert.rejects(executeCrossChainActivation(rows[0]!.id), waiting); fault = "none";
    assert.equal((await prisma.sweep.findUniqueOrThrow({ where: { id: rows[0]!.id } })).status, "depositing");
    await Promise.allSettled([executeCrossChainActivation(rows[0]!.id), executeCrossChainActivation(rows[0]!.id)]);
    await executeCrossChainActivation(rows[0]!.id);
    assert.equal((await prisma.sweep.findUniqueOrThrow({ where: { id: rows[0]!.id } })).status, "complete");
    assert.equal((await prisma.checkoutSession.findUniqueOrThrow({ where: { id: s.id } })).status, "complete");
    assert.equal(await prisma.subscription.count(), 1); assert.equal(await prisma.payment.count({ where: { type: "initial" } }), 1);
    assert.equal(await slot(MANAGER), before + 1);
  });
  test("two tabs paying for one checkout: one payment", async () => {
    await clearSubs();
    const { rows } = await newCheckout(2); const before = await slot(MANAGER);
    await Promise.allSettled(rows.map((r) => executeCrossChainActivation(r.id)));
    for (const r of rows) await executeCrossChainActivation(r.id).catch(() => undefined);
    assert.equal(await slot(MANAGER), before + 1); assert.equal(await prisma.subscription.count(), 1);
  });
  test("a late 'retire the old plan' job does not cancel a newer plan", async () => {
    await clearSubs();
    const mk = async (at: number) => {
      const s = await newSub();
      return prisma.subscription.update({ where: { id: s.id }, data: { createdAt: new Date(at), customerId: customer.id, subscriberEmail: customer.email } });
    };
    const [first, second, third] = [await mk(1e12), await mk(2e12 - 9e11), await mk(1.2e12)];
    const { retirePriorActiveSubscriptions } = await import("../../src/lib/subscriptions/revoke");
    await retirePriorActiveSubscriptions({ merchantId: merchant.id, merchantPublicId: "m", customerDbId: customer.id, subscriberEmail: customer.email, exceptSubscriptionId: second.id });
    const status = async (x: string) => (await prisma.subscription.findUniqueOrThrow({ where: { id: x } })).status;
    assert.deepEqual([await status(first.id), await status(second.id), await status(third.id)], ["cancelled", "active", "active"]);
    await clearSubs();
  });

  test("a sandbox purchase never touches a live subscription, or is blocked by one", async () => {
    await clearSubs();
    const own = { customerId: customer.id, subscriberEmail: customer.email };
    const live = await newSub(); await prisma.subscription.update({ where: { id: live.id }, data: { ...own, isTestMode: false, createdAt: new Date(1e12) } });
    const { findSameTierSubscription } = await import("../../src/lib/checkout/same-tier");
    const { findWalletConflict } = await import("../../src/lib/checkout/wallet-guard");
    assert.equal(await findSameTierSubscription({ merchantId: merchant.id, planId: plan.id, tierId: null, customerDbId: customer.id }), null);
    assert.equal(await findWalletConflict({ merchantId: merchant.id, walletAddress: PAYER, identity: { email: "other@example.test" } }), null);
    assert.equal((await runDelegatedRenewalsOnce()).length, 0);
    const sandbox = await newSub(); await prisma.subscription.update({ where: { id: sandbox.id }, data: own });
    const { retirePriorActiveSubscriptions } = await import("../../src/lib/subscriptions/revoke");
    await retirePriorActiveSubscriptions({ merchantId: merchant.id, merchantPublicId: "m", customerDbId: customer.id, subscriberEmail: customer.email, exceptSubscriptionId: sandbox.id });
    assert.equal((await prisma.subscription.findUniqueOrThrow({ where: { id: live.id } })).status, "active");
    await clearSubs();
  });

  // ─── The queue ─────────────────────────────────────────────────────────────
  test("jobs: once per key, none after a rollback, no two workers on one, dead workers' jobs return", async () => {
    await prisma.job.deleteMany();
    await enqueue(prisma, "email.charge_receipt", { chargeDbId: "x" }, "k0"); await enqueue(prisma, "email.charge_receipt", { chargeDbId: "x" }, "k0");
    await prisma.$transaction(async (tx) => { await enqueue(tx, "email.charge_receipt", { chargeDbId: "x" }, "rolled-back"); throw new Error("no"); }).catch(() => undefined);
    for (let i = 1; i < 20; i++) await enqueue(prisma, "email.charge_receipt", { chargeDbId: "x" }, `k${i}`);
    await prisma.job.create({ data: { queue: "events", kind: "email.charge_receipt", payload: {}, dedupeKey: "other-network", network: jobNetwork() === "testnet" ? "mainnet" : "testnet" } });
    const taken = (await Promise.all([1, 2, 3, 4].map(() => claimJobs("events", 10)))).flat();
    assert.equal(taken.length, 20); assert.equal(new Set(taken.map((j) => j.id)).size, 20);
    assert.equal((await claimJobs("events", 10)).length, 0);
    await prisma.job.update({ where: { id: taken[0]!.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const [back] = await claimJobs("events", 10);
    assert.equal(back!.id, taken[0]!.id); await finishJob(back!.id);
  });
  test("jobs: waiting is not failing, and failing for good is recorded", async () => {
    const c = await newCharge();
    await enqueue(prisma, "charge.execute", { chargeDbId: c.id }, `charge:${c.id}`);
    fault = "lost"; const [j] = await claimJobs("settlement", 5); await runJob(j!); fault = "none";
    let row = await prisma.job.findUniqueOrThrow({ where: { id: j!.id } });
    assert.deepEqual([row.status, row.attempts], ["queued", 0]);
    await prisma.job.update({ where: { id: j!.id }, data: { runAt: new Date() } });
    await runJob((await claimJobs("settlement", 5))[0]!);
    row = await prisma.job.findUniqueOrThrow({ where: { id: j!.id } });
    assert.equal(row.status, "done"); assert.equal((await charge(c.id)).status, "succeeded");
    await prisma.job.create({ data: { queue: "settlement", kind: "nonsense", payload: {}, dedupeKey: "bad", network: "testnet", maxAttempts: 1 } });
    await runJob((await claimJobs("settlement", 5))[0]!);
    assert.equal((await prisma.job.findUniqueOrThrow({ where: { dedupeKey: "bad" } })).status, "dead");
  });
  test("gas top-up: asked for without the key, sent by settlement, answered to the payer", async () => {
    const { requestTopUp } = await import("../../src/lib/gas-topup");
    process.env.GAS_TOPUP_ENABLED = "true"; delete process.env.GAS_TOPUP_PRIVATE_KEY;
    const payer = privateKeyToAccount(generatePrivateKey()).address;
    const ask = (over = {}) => requestTopUp({ address: payer, chainId: 84532, merchantId: merchant.id, ref: "t", periodAmount: 5_000_000n, offeredChainIds: [84532], ...over });
    // Refusals never reach settlement, so nobody waits for them.
    assert.deepEqual(await ask({ offeredChainIds: [] }), { funded: false, reason: "not_offered" });
    assert.equal(await prisma.job.count({ where: { kind: "gas.topup" } }), 0);
    const answer = ask();
    let job;
    for (let i = 0; i < 50 && !job; i++) {
      await new Promise((r) => setTimeout(r, 200));
      [job] = await claimJobs("settlement", 5);
    }
    assert.ok(job, `nothing reached settlement: ${JSON.stringify(await Promise.race([answer, "still waiting"]))}`);
    process.env.GAS_TOPUP_PRIVATE_KEY = KEYS[1]; await runJob(job);
    const after = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(after.status, "done", after.lastError ?? "");
    const got = await answer; assert.equal(got.funded, true);
    assert.equal(await chain.getBalance({ address: payer }), BigInt((got as { amountWei: string }).amountWei));
    const late = privateKeyToAccount(generatePrivateKey()).address;
    await enqueue(prisma, "gas.topup", { address: late, chainId: 84532, merchantId: merchant.id, ref: "t", periodAmount: "1", offeredChainIds: [84532], expiresAt: Date.now() - 1 }, "late");
    await runJob((await claimJobs("settlement", 5))[0]!);
    assert.equal(await chain.getBalance({ address: late }), 0n);
  });
  test("a settlement service that is down is noticed", async () => {
    const { checkQueueIsMoving } = await import("../../src/lib/jobs/watch");
    await prisma.job.deleteMany();
    await enqueue(prisma, "charge.execute", { chargeDbId: "x" }, "waiting");
    assert.equal(await checkQueueIsMoving("settlement"), 0);
    assert.equal(await checkQueueIsMoving("settlement", new Date(Date.now() + 6 * 60_000)), 1);
  });
  // How many of `n` tries sent together ended each way: "ok", or the status refused with.
  const together = async (n: number, go: (i: number) => Promise<unknown>) => {
    const out: Record<string, number> = {};
    for (const r of await Promise.allSettled([...Array(n)].map((_, i) => go(i)))) {
      const k = r.status === "fulfilled" ? "ok" : String((r.reason as { httpStatus?: number; status?: number }).httpStatus ?? (r.reason as { status?: number }).status ?? r.reason);
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };
  const sign = (s: string) => createHmac("sha256", "test").update(s).digest("hex");
  const soon = () => new Date(Date.now() + 60_000);
  test("guesses at an emailed code sent together still get five, and a code works once", async () => {
    const { verifyEmailOtp } = await import("../../src/lib/checkout/identity");
    const { verifyStepUp } = await import("../../src/lib/portal/stepup");
    const email = "otp@example.test";
    const fresh = () => prisma.checkoutOtp.create({ data: { email, codeHash: sign(`${email}:123456`), expiresAt: soon() } });
    await fresh();
    assert.deepEqual(await together(30, () => verifyEmailOtp(email, "000000")), { 401: 5, 429: 25 });
    assert.deepEqual(await together(1, () => verifyEmailOtp(email, "123456")), { 429: 1 });
    await prisma.checkoutOtp.deleteMany(); await fresh();
    assert.equal((await together(4, () => verifyEmailOtp(email, "123456"))).ok, 1);

    const action = "plan.delete" as const;
    const purpose = `email:${action}`;
    const challenge = () => prisma.merchantChallenge.create({ data: { merchantId: merchant.id, purpose, codeHash: sign(`${merchant.id}:${purpose}:123456`), expiresAt: soon() } });
    const tryCode = (code: string) => verifyStepUp({ merchantDbId: merchant.id, action, method: "email", code });
    await challenge();
    assert.deepEqual(await together(30, () => tryCode("000000")), { 401: 5, 429: 25 });
    await prisma.merchantChallenge.deleteMany(); await challenge();
    assert.equal((await together(4, () => tryCode("123456"))).ok, 1);
    await prisma.merchantChallenge.deleteMany();
  });
  test("authenticator guesses keep their limit, and a recovery code works once", async () => {
    const { authenticator } = await import("otplib");
    const s = await import("../../src/lib/portal/stepup");
    const { secret } = await s.beginTotpEnrolment(merchant.id, merchant.email);
    const recovery = await s.confirmTotpEnrolment(merchant.id, authenticator.generate(secret));
    const action = "plan.delete" as const;
    const go = (method: "totp" | "recovery", code: string) => s.verifyStepUp({ merchantDbId: merchant.id, action, method, code });
    const right = authenticator.generate(secret);
    assert.equal((await together(6, () => go("totp", right))).ok, 1);
    assert.equal((await together(6, () => go("recovery", recovery[0]!))).ok, 1);
    // Different codes together: neither may bring the other back.
    await together(2, (i) => go("recovery", recovery[1 + i]!));
    for (const c of [recovery[1]!, recovery[2]!]) await together(1, () => go("recovery", c));
    assert.equal((await prisma.merchant.findUniqueOrThrow({ where: { id: merchant.id } })).recoveryCodes.length, 7);
    let wrong = 0;
    for (let i = 0; i < 12; i++) wrong += (await together(5, () => go("totp", "abcdef")))["401"] ?? 0;
    assert.equal(wrong, 8);
    assert.deepEqual(await together(1, () => go("totp", authenticator.generate(secret))), { 429: 1 });
    await s.disableTotp(merchant.id); await prisma.merchantChallenge.deleteMany();
  });
  test("a caller's address comes from the proxy, never from the caller", async () => {
    const { clientIp } = await import("../../src/lib/client-ip");
    const from = (headers: Record<string, string>, hostname = "api.sweepconsole.xyz") =>
      clientIp({ headers, hostname, ip: "10.0.0.9", socket: {} } as never);
    // Off Railway nothing overwrites these headers, so neither is believed.
    assert.equal(from({ "x-real-ip": "198.51.100.1", "cf-connecting-ip": "198.51.100.2" }), "10.0.0.9");
    process.env.RAILWAY_REPLICA_ID = "x";
    try {
      assert.equal(from({ "x-real-ip": "203.0.113.5" }), "203.0.113.5");
      assert.equal(from({ "x-real-ip": "203.0.113.5", "cf-connecting-ip": "198.51.100.2" }), "203.0.113.5");
      assert.equal(from({ "x-real-ip": "104.16.1.1", "cf-connecting-ip": "198.51.100.2" }), "198.51.100.2");
      assert.equal(from({ "x-real-ip": "2606:4700::1", "cf-connecting-ip": "2001:db8::1" }), "2001:db8::1");
      assert.equal(from({ "x-real-ip": "104.16.1.1", "cf-connecting-ip": "198.51.100.2" }, "x.up.railway.app"), "104.16.1.1");
      assert.equal(from({ "x-real-ip": "1.1.1.1, 2.2.2.2" }), "10.0.0.9");
    } finally { delete process.env.RAILWAY_REPLICA_ID; }
  });
  test("two API copies share one count, and a database outage does not unlimit it", async () => {
    const { SharedStore } = await import("../../src/middleware/sharedStore");
    const opts = { windowMs: 60_000 } as never;
    const [a, b] = [new SharedStore("t"), new SharedStore("t")]; a.init(opts); b.init(opts);
    const hits = await Promise.all([...Array(30)].map((_, i) => (i % 2 ? a : b).increment("1.2.3.4")));
    assert.deepEqual(hits.map((h) => h.totalHits).sort((x, y) => x - y), [...Array(30)].map((_, i) => i + 1));
    const left = hits[0]!.resetTime!.getTime() - Date.now();
    assert.ok(left > 50_000 && left <= 61_000, `window ends in ${left} ms`);
    await a.decrement("1.2.3.4"); assert.equal((await b.increment("1.2.3.4")).totalHits, 30);
    assert.equal((await a.increment("other")).totalHits, 1);
    assert.equal(await prisma.rateLimit.count({ where: { id: { contains: "1.2.3.4" } } }), 0);
    await prisma.rateLimit.updateMany({ data: { resetAt: new Date(Date.now() - 120_000) } });
    assert.equal((await b.increment("1.2.3.4")).totalHits, 1);
    await a.sweep(); assert.equal(await prisma.rateLimit.count(), 1);
    const down = () => Promise.reject(new Error("database is down"));
    const c = new SharedStore("t", { $queryRaw: down, $executeRaw: down } as never); c.init(opts);
    await c.increment("x"); assert.equal((await c.increment("x")).totalHits, 2);
  });
  test("events stopping is noticed, late webhooks included", async () => {
    const { checkQueueIsMoving } = await import("../../src/lib/jobs/watch");
    await prisma.job.deleteMany({ where: { queue: "events" } });
    await prisma.webhookDelivery.updateMany({ data: { nextRetryAt: null } });
    assert.equal(await checkQueueIsMoving("events"), 0);
    const e = await prisma.webhookEndpoint.findFirstOrThrow();
    await prisma.webhookDelivery.create({ data: { eventId: id("evt"), endpointId: e.id, eventType: "t.late", payload: {}, nextRetryAt: new Date() } });
    const { queueEmail } = await import("../../src/lib/email/queue");
    await queueEmail({ to: "a@example.test", subject: "s", html: "<p>private</p>", text: "private" });
    assert.equal(await checkQueueIsMoving("events"), 0);
    assert.equal(await checkQueueIsMoving("events", new Date(Date.now() + 6 * 60_000)), 2);
  });
  test("an email waits out a provider outage, and its text is not kept once sent", async () => {
    await prisma.job.deleteMany({ where: { queue: "events" } });
    const { queueEmail } = await import("../../src/lib/email/queue");
    await queueEmail({ to: "a@example.test", subject: "s", html: "<p>private</p>", text: "private" });
    const real = globalThis.fetch; process.env.RESEND_API_KEY = "x";
    let up = false; const sent: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes("api.resend.com")) return real(url, init);
      if (up) sent.push(JSON.parse(String(init!.body)).text);
      return new Response("{}", { status: up ? 200 : 503 });
    }) as typeof fetch;
    try {
      await runJob((await claimJobs("events", 5))[0]!);
      const waiting = await prisma.job.findFirstOrThrow({ where: { kind: "email.send" } });
      assert.deepEqual([waiting.status, (waiting.payload as { text: string }).text], ["queued", "private"]);
      up = true; await prisma.job.update({ where: { id: waiting.id }, data: { runAt: new Date() } });
      await runJob((await claimJobs("events", 5))[0]!);
      const done = await prisma.job.findUniqueOrThrow({ where: { id: waiting.id } });
      assert.deepEqual([sent, done.status, done.payload], [["private"], "done", {}]);
    } finally { globalThis.fetch = real; delete process.env.RESEND_API_KEY; }
  });
  test("a payout wallet replaced by a newer one: its money shows, can be withdrawn, and payments can move", async () => {
    // Circle, as it answered for a real merchant: an older wallet with the money,
    // a newer smart account without it, both on one chain.
    const holder = privateKeyToAccount(`0x${"5a".repeat(32)}`); const OLD = holder.address, NEW = "0x00000000000000000000000000000000000b0b00";
    const oldId = "11111111-1111-4111-8111-111111111111", newId = "22222222-2222-4222-8222-222222222222";
    const chainCode = getSourceChain("base").circle;
    let transfer: Record<string, unknown> | undefined;
    // As it was in October: registered on Arc alone, with its money on Base.
    let evmAt: string | undefined, prepared: Record<string, unknown> | undefined;
    let oldRegistered = false, toSign: Record<string, unknown> | undefined;
    const usdcToken = { token: { id: "tok", name: "USDC", symbol: "USDC", blockchain: chainCode, decimals: 6 }, amount: "1.95", updateDate: "" };
    circle = (path, body) => {
      if (path.endsWith("/users/token")) return { userToken: "u", encryptionKey: "k" };
      if (path.endsWith("/w3s/wallets")) return { wallets: [
        { id: "44444444-4444-4444-8444-444444444444", address: OLD, blockchain: "ARC-TESTNET", state: "LIVE", accountType: "EOA" },
        ...(oldRegistered ? [{ id: oldId, address: OLD, blockchain: chainCode, state: "LIVE", accountType: "EOA" }] : []),
        ...(evmAt ? [{ id: "55555555-5555-4555-8555-555555555555", address: evmAt, blockchain: "EVM-TESTNET", state: "LIVE", accountType: "EOA" }] : []),
        { id: newId, address: NEW, blockchain: chainCode, state: "LIVE", accountType: "SCA" },
      ] };
      if (path.endsWith(`${oldId}/balances`)) return { tokenBalances: [usdcToken] };
      if (path.endsWith("/balances")) return { tokenBalances: [] };
      if (path.endsWith("/user/wallets")) { prepared = body; return { challengeId: "p" }; }
      if (path.endsWith("/user/sign/typedData")) { toSign = body; return { challengeId: "r" }; }
      if (path.endsWith("/transactions/transfer")) { transfer = body; return { challengeId: "c" }; }
      return null;
    };
    const m = await prisma.merchant.create({ data: { merchantId: "w", email: "w@example.test", name: "W", webhookSecret: "s", walletAddress: OLD, walletType: "circle", circleWalletId: oldId } });
    const express = (await import("express")).default; const cookies = (await import("cookie-parser")).default; const jwt = (await import("jsonwebtoken")).default;
    const { portalRouter } = await import("../../src/routes/portal");
    const app = express().use(cookies(), express.json()).use("/portal", portalRouter);
    const server = await new Promise<http.Server>((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
    const cookie = `sweep_session=${jwt.sign({ merchantId: "w", dbId: m.id, email: m.email, name: "W" }, "test")}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/portal/wallet/circle/${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, json: (await r.json()) as any };
    };
    try {
      await chain.setCode({ address: usdc, bytecode: SIGNED_TOKEN });
      const abi = (await import("viem")).parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
      const holds = (a: string) => chain.readContract({ address: usdc, abi, functionName: "balanceOf", args: [a as Hex] });
      await chain.writeContract({ account: relayer, chain: null, address: usdc, abi, functionName: "mint", args: [OLD, 1_950_000n] });
      await chain.mine({ blocks: 1 });

      const before = (await call("GET", "balance?refresh=1")).json.data.earlierWallets;
      assert.deepEqual(before.map((e: any) => [e.address, e.blockchain, e.walletId]), [[OLD, chainCode, null]]);
      assert.equal(before[0].usdcBalance, "1.95", "read from the chain");
      assert.equal((await call("POST", "earlier/move", { address: PAYER, blockchain: chainCode })).status, 404);
      assert.deepEqual([before[0].move, prepared, toSign], ["prepare", undefined, undefined]);
      assert.equal((await call("POST", "earlier/move", { address: OLD, blockchain: chainCode })).json.data.step, "prepare");
      assert.deepEqual([prepared!.blockchains, prepared!.accountType, toSign], [["EVM-TESTNET"], "EOA", undefined]);
      // Circle put it at some other address: stop, and make no more wallets.
      evmAt = PAYER; prepared = undefined;
      assert.equal((await call("POST", "earlier/move", { address: OLD, blockchain: chainCode })).json.error.code, "cannot_sign");
      assert.equal(prepared, undefined);
      evmAt = OLD;
      const { move } = (await call("POST", "earlier/move", { address: OLD, blockchain: chainCode })).json.data;
      assert.equal(toSign!.walletId, "55555555-5555-4555-8555-555555555555");
      assert.deepEqual([move.to, move.value], [(await import("viem")).getAddress(NEW), "1950000"]);
      const signature = await holder.signTypedData(JSON.parse(toSign!.data as string));
      const submit = (m2: object, sig: string) => call("POST", "earlier/submit", { move: { ...move, ...m2 }, signature: sig, blockchain: chainCode });
      // Anywhere else, any other amount, or anyone else's signature: refused, nothing queued.
      assert.equal((await submit({ to: PAYER }, signature)).json.error.code, "move_changed");
      assert.equal((await submit({ value: "1" }, signature)).json.error.code, "move_changed");
      assert.equal((await submit({}, await batcher.signTypedData(JSON.parse(toSign!.data as string)))).json.error.code, "bad_signature");
      assert.equal(await prisma.job.count({ where: { kind: "wallet.move" } }), 0);

      const sending = submit({}, signature);
      let job; while (!(job = (await claimJobs("settlement", 5)).find((j) => j.kind === "wallet.move"))) await new Promise((r) => setTimeout(r, 200));
      await runJob(job);
      assert.equal((await sending).json.data.status, "moved");
      assert.deepEqual([await holds(OLD), await holds(NEW)], [0n, 1_950_000n]);
      // Twice, as after a crash: the token already used it, so nothing is sent.
      const { executeMove } = await import("../../src/lib/earlier-wallet");
      assert.deepEqual(await executeMove(move, signature), { moved: true, txHash: null });
      assert.deepEqual((await call("GET", "balance?refresh=1")).json.data.earlierWallets, []);
      await chain.setCode({ address: usdc, bytecode: RICH });
      oldRegistered = true;

      const seen = (await call("GET", "balance?refresh=1")).json.data;
      assert.deepEqual([seen.usdcBalance, seen.address, seen.payoutAddress], ["0", NEW, OLD]);
      assert.deepEqual(seen.earlierWallets, [{ blockchain: chainCode, walletId: oldId, address: OLD, usdcBalance: "1.95", move: "ready" }]);

      const to = "0x00000000000000000000000000000000000de57a";
      assert.equal((await call("POST", "withdraw", { destinationAddress: to, amount: "1.95", walletId: "33333333-3333-4333-8333-333333333333" })).status, 404);
      assert.equal(transfer, undefined);
      assert.equal((await call("POST", "withdraw", { destinationAddress: to, amount: "2.00", walletId: oldId })).status, 400);
      assert.equal((await call("POST", "withdraw", { destinationAddress: to, amount: "1.95", walletId: oldId })).status, 200);
      assert.deepEqual([transfer!.walletId, transfer!.destinationAddress, transfer!.amounts], [oldId, to, ["1.95"]]);

      const saved = async () => (await prisma.merchant.findUniqueOrThrow({ where: { id: m.id } })).walletAddress;
      const { encodeAbiParameters, parseAbiParameters, padHex } = await import("viem");
      const pinnedTo = encodeAbiParameters(
        parseAbiParameters("(address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature)[]"),
        [[{ delegate: relayer.address, delegator: PAYER, authority: padHex("0x0"), caveats: [{ enforcer: MANAGER, terms: OLD, args: "0x" }], salt: 0n, signature: "0x" }]]);
      const g = await grant({ merchantId: m.id, context: pinnedTo, sessionId: "pinned", mode: "external" });
      const refused = await call("POST", "use-current");
      assert.deepEqual([refused.status, refused.json.error.code, await saved()], [409, "payout_address_pinned", OLD]);
      await prisma.renewalDelegation.delete({ where: { id: g.id } });
      assert.equal((await call("POST", "use-current")).json.data.changed, true);
      assert.equal(await saved(), NEW);
    } finally { server.close(); await chain.setCode({ address: usdc, bytecode: RICH }); }
  });
  test("dashboard: figures and lists cover every row, for this merchant and mode only", async () => {
    const express = (await import("express")).default; const cookies = (await import("cookie-parser")).default; const jwt = (await import("jsonwebtoken")).default;
    const { portalRouter } = await import("../../src/routes/portal");
    const server = await new Promise<http.Server>((r) => { const x = express().use(cookies(), express.json()).use("/portal", portalRouter).listen(0, "127.0.0.1", () => r(x)); });
    const [mine, other] = await Promise.all(["da", "db"].map((k) => prisma.merchant.create({ data: { merchantId: k, email: `${k}@example.test`, name: k, webhookSecret: "s" } })));
    const cookie = `sweep_session=${jwt.sign({ merchantId: "da", dbId: mine!.id, email: mine!.email, name: "da" }, "test")}`;
    const get = async (path: string) => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/portal/${path}`, { headers: { cookie } });
      return { status: r.status, json: (await r.json()) as any };
    };
    try {
      const HOUR = 3_600_000, now = Date.now(), soon = new Date(now + 48 * HOUR);
      const seed = async (merchantId: string, isTestMode: boolean, tag: string, subs: number, pays: number) => {
        const p = await prisma.plan.create({ data: { planId: `p${tag}`, merchantId, name: tag, amount: 1n, interval: "monthly", isTestMode } });
        // The oldest subscriptions renew first, so a "newest 50" reading misses them.
        // All share one creation time, so paging has to settle ties.
        await prisma.subscription.createMany({ data: Array.from({ length: subs }, (_, i) => ({
          id: `${tag}${String(i).padStart(5, "0")}`, subscriptionId: `sub_${tag}${i}`, merchantId, planId: p.id, externalRef: `${i}`, walletAddress: PAYER, activationMethod: "wallet", isTestMode,
          status: i % 4 === 3 ? "cancelled" : "active", createdAt: new Date(now - HOUR), currentPeriodStart: new Date(now),
          currentPeriodEnd: i % 4 === 3 ? new Date(now) : i < 4 ? soon : new Date(soon.getTime() + 240 * HOUR),
        })) });
        await prisma.payment.createMany({ data: Array.from({ length: pays }, (_, i) => ({
          paymentId: `pay_${tag}${i}`, merchantId, subscriptionId: `${tag}00000`, amount: 1_000_000n, isTestMode, chain: "base",
          status: i % 10 === 9 ? "failed" : "succeeded", type: i === 0 ? "refund" : i === 1 ? "initial" : "renewal",
          createdAt: new Date(now - (i === 2 ? 40 * 24 : 2) * HOUR),
        })) });
      };
      await seed(mine!.id, true, "A", 130, 2500);
      await seed(mine!.id, false, "L", 7, 11);
      await seed(other!.id, true, "O", 7, 11);
      const mdt = await prisma.mandate.create({ data: { mandateId: "mdt_da", merchantId: mine!.id, externalRef: "u", maxAmount: 1n, periodDuration: MONTH, interval: "monthly", sessionToken: "da", expiresAt: soon, linkExpiresAt: soon, isTestMode: true } });
      await prisma.charge.createMany({ data: Array.from({ length: 60 }, (_, i) => ({ chargeId: `chg_da${i}`, merchantId: mine!.id, mandateId: mdt.id, amount: 3_000_000n, status: i < 55 ? "succeeded" : "failed", isTestMode: true })) });

      const total = async (q: string) => (await get(`dashboard/chart${q}`)).json.data.reduce((n: number, r: { amount: number }) => n + r.amount, 0);
      // 2,500 less 250 failed, the refund, and the one from 40 days ago.
      assert.equal(await total(""), 2_248_000_000);
      assert.equal(await total("?source=rail"), 165_000_000);
      const dash = (await get("dashboard")).json.data;
      assert.deepEqual([dash.activeSubs, dash.renewals.length, dash.renewals[0].count], [98, 1, 3]);
      assert.ok(Math.abs(Date.parse(dash.renewals[0].at) - soon.getTime()) < 900_000);

      const all = async (path: string) => {
        const first = (await get(`${path}&page=1&summary=1`)).json; const seen: string[] = first.data.map((x: { id: string }) => x.id);
        for (let i = 2; i <= first.pages; i++) seen.push(...(await get(`${path}&page=${i}`)).json.data.map((x: { id: string }) => x.id));
        return { first, seen: seen.length, unique: new Set(seen).size };
      };
      const subs = await all("subscriptions?limit=10");
      assert.deepEqual([subs.first.data.length, subs.first.pages, subs.first.total, subs.seen, subs.unique], [10, 13, 130, 130, 130]);
      assert.deepEqual(subs.first.counts, { active: 98, cancelled: 32, all: 130 });
      const gone = await all("subscriptions?limit=10&status=cancelled");
      assert.deepEqual([gone.first.pages, gone.seen, gone.unique], [4, 32, 32]);
      const pays = await all("payments?limit=100");
      assert.deepEqual([pays.first.pages, pays.first.total, pays.seen, pays.unique], [25, 2499, 2499, 2499]);
      assert.deepEqual(pays.first.totals, { settled: 2_249_000_000, renewals: 2498, initial: 1, failed: 250 });
      // Past the end is the last page; nonsense is the first; neither is an error.
      const last = (await get("subscriptions?limit=10&page=999")).json;
      assert.deepEqual([last.page, last.data.length, last.counts], [13, 10, undefined]);
      assert.equal((await get("payments?page=-4")).json.page, 1);
      assert.equal((await get("payments?page=x")).json.page, 1);
    } finally { server.close(); }
  });
  test("withdrawals: Circle's own notices put one on the dashboard, whichever chain it left", async () => {
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const express = (await import("express")).default; const { circleWebhooksRouter } = await import("../../src/routes/circle-webhooks");
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const m = await prisma.merchant.create({ data: { merchantId: "wd", email: "wd@example.test", name: "WD", webhookSecret: "s", circleWalletId: "the-one-id-we-store" } });
    circle = (path) =>
      path.includes("/notifications/publicKey/") ? { publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") }
      : path.endsWith("/tokens/usdc") ? { token: { symbol: "USDC" } } : path.endsWith("/tokens/other") ? { token: { symbol: "EURC" } }
      : path.endsWith("/wallets/no-user") ? { wallet: { id: "no-user", userId: m.id } } : null;
    const server = await new Promise<http.Server>((r) => { const x = express().use("/", circleWebhooksRouter).listen(0, "127.0.0.1", () => r(x)); });
    // Exactly the fields Circle documents: no `token`, no `operation`.
    const notice = async (over: Record<string, unknown>, key = keys.privateKey) => {
      const body = JSON.stringify({ notificationId: id("n"), notificationType: "transactions.outbound", notification: {
        id: "t1", walletId: "another-chain", userId: `${m.id}_sca`, blockchain: "BASE-SEPOLIA", tokenId: "usdc", amounts: ["1.95"], destinationAddress: CREATOR, state: "INITIATED", transactionType: "OUTBOUND", ...over } });
      await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, { method: "POST", headers: { "content-type": "application/json", "x-circle-key-id": "k", "x-circle-signature": sign("sha256", Buffer.from(body), key).toString("base64") }, body });
      await new Promise((r) => setTimeout(r, 250)); // it answers first and records after
    };
    const rows = () => prisma.walletWithdrawal.findMany({ where: { merchantId: m.id }, orderBy: { createdAt: "asc" } });
    try {
      await notice({});
      await notice({ state: "COMPLETE", txHash: "0xt1" });
      await notice({ state: "SENT", txHash: "0xt1" }); // late
      let [w, ...rest] = await rows();
      assert.deepEqual([rest.length, w!.state, w!.amount, w!.txHash, w!.chain, w!.isTestMode, !!w!.confirmedAt], [0, "COMPLETE", 1_950_000n, "0xt1", "base", true, true]);
      await notice({ id: "t2", state: "FAILED" }); // never reached the chain, so no hash
      await notice({ id: "t3", userId: undefined, walletId: "no-user", state: "SENT", txHash: "0xt3" });
      assert.deepEqual((await rows()).map((x) => x.state), ["COMPLETE", "FAILED", "SENT"]);
      // Not a withdrawal, not USDC, not signed by Circle, and a cross-chain one, which has its own row.
      const deposit = "0x00000000000000000000000000000000000000Aa";
      await prisma.crossChainPayout.create({ data: { payoutId: "cxp", merchantId: m.id, isTestMode: true, fromChain: "base", toChain: "sol", asset: "USDC", amount: 1n, recipient: "r", refundTo: CREATOR, depositAddress: deposit, quotedOut: 1n, minOut: 1n, withdrawFee: 0n, deadline: new Date(), status: "depositing" } });
      await notice({ id: "t4", tokenId: null }); await notice({ id: "t5", tokenId: "other" });
      await notice({ id: "t6" }, generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
      await notice({ id: "t7", destinationAddress: deposit.toLowerCase() });
      assert.equal((await rows()).length, 3);
    } finally { server.close(); }
  });
  test("webhooks: two workers never send the same delivery, and a failure is retried", async () => {
    await prisma.webhookDelivery.updateMany({ data: { nextRetryAt: null } });
    const e = await prisma.webhookEndpoint.findFirstOrThrow();
    for (let i = 0; i < 6; i++) await prisma.webhookDelivery.create({ data: { eventId: id("evt"), endpointId: e.id, eventType: "t.x", payload: {}, nextRetryAt: new Date() } });
    const started = (await Promise.all([deliverDueWebhooks(10), deliverDueWebhooks(10)])).flat();
    assert.equal(started.length, 6); await Promise.all(started);
    const rows = await prisma.webhookDelivery.findMany({ where: { eventType: "t.x" } });
    assert.ok(rows.every((r) => r.status === "failed" && r.attempts === 1 && r.nextRetryAt! > new Date()));
  });

  let failed = 0;
  const quiet = { ...console };
  const only = process.env.ONLY;
  const chosen = tests.filter(([t]) => !only || t.includes(only));
  for (const [name, fn] of chosen) {
    const said: string[] = [];
    for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void said.push(a.map(String).join(" ").slice(0, 400));
    try {
      await fn(); Object.assign(console, quiet); console.log(`PASS  ${name}`);
    } catch (e) {
      failed++; Object.assign(console, quiet); console.log(`FAIL  ${name}\n      ${String((e as Error).stack).slice(0, 500)}\n      ${said.slice(-3).join("\n      ")}`);
    }
    fault = "none";
  }
  console.log(`\n${chosen.length - failed}/${chosen.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
