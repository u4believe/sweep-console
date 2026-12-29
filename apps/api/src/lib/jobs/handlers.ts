// What each kind of job does. Every handler must be safe to run twice: a
// process can die after the work and before the job is marked done.

import { executeCharge } from "../../billing/direct-charge";
import { executeCrossChainActivation } from "../checkout/cctp-activate";
import { retirePriorActiveSubscriptions } from "../subscriptions/revoke";
import { topUpForUpgrade } from "../gas-topup";
import { executeMove } from "../earlier-wallet";
import { sendEmail } from "../email";
import { sendPaymentReceipt } from "../email/receipt";
import { sendRailChargeReceipt } from "../email/rail-receipt";
import type { JobKind, JobPayloads } from "./queue";

export const JOB_HANDLERS: { [K in JobKind]: (payload: JobPayloads[K]) => Promise<unknown> } = {
  "charge.execute": (p) => executeCharge(p.chargeDbId),
  "checkout.activate": (p) => executeCrossChainActivation(p.sweepDbId),
  "subscription.retire_prior": async (p) => {
    await retirePriorActiveSubscriptions(p);
  },
  "gas.topup": async (p) => {
    // Gas sent after the payer has given up buys nothing.
    if (Date.now() > p.expiresAt) return { funded: false, reason: "expired" };
    return topUpForUpgrade({ ...p, periodAmount: BigInt(p.periodAmount) });
  },
  "wallet.move": (p) => executeMove(p.move, p.signature),
  "email.send": (p) => sendEmail(p),
  "email.charge_receipt": (p) => sendRailChargeReceipt(p.chargeDbId),
  "email.payment_receipt": (p) => sendPaymentReceipt(p.paymentDbId),
};
