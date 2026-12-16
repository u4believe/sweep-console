# The authorization page

Send the payer to `authorization_url`. They connect a wallet and sign one
**ERC-7715 permission per chain**.

**The payer chooses which chains to sign.** The page shows the ones you offered,
all selected to begin with, and they can deselect any before signing — so a
mandate offered on three chains is often live on one or two. Each selected chain
is a separate signature, and they can add the rest later by reopening the link
while it is still valid, or from their Sweep portal. That fires `grant.added`
with the whole chargeable set; `mandate.authorized` is sent once and not
repeated.

The grants are the truth about what is redeemable, not the `chains` you sent.
Read `granted_chains` on the mandate, or `chain_ids` on `mandate.authorized`.

**A verified business shows it.** Once you've
[verified your business](/hosted/verification), the page shows
**✓ Verified on CONCORDIUM** at the bottom, above "Secured by Sweep Console",
both as a full page and in the [embedded panel](/sdk/js#the-rail-a-panel-over-your-page-not-a-new-tab).
Nothing to change in your integration: it appears on its own, and disappears
if your verification expires or is revoked.

## What it costs them

Signing needs an ERC-7715-capable wallet — MetaMask today. The first grant on a
chain also performs that wallet's one-time smart-account setup: a transaction
the wallet sends from the payer's own address, so it needs a little of that
chain's gas token (ETH on Base, Arbitrum and Optimism; MON on Monad).

**Sweep covers it when the payer has none.** Just before the setup prompt, if
the payer's address holds no gas on that chain, Sweep sends exactly enough for
the setup — a few cents at most. It does this once per address per chain, for a
payer who proved their email and who holds at least one billing period of USDC
on a single supported chain. It can be any of them, so a payer whose USDC is on
Base still gets gas for the other chains they authorize. A payer who already holds gas there pays
the few cents themselves, as before.

Every charge after that is **gasless** for them.

## When you may start charging

When at least one chain is signed, the mandate becomes `active` and
`mandate.authorized` fires with the `chain_ids` that were actually granted.

**That event is your signal** — not the redirect, which the payer can close.

```ts
"mandate.authorized": async (e) => {
  // chain_ids is what they really signed, which may be fewer than you asked for
  await db.users.activate(e.externalRef, { chains: e.data.chain_ids });
}
```

## The email they prove

The page asks the payer to verify an email with a 6-digit code before they can
sign. If you supplied one on the mandate it is **prefilled, not locked** — an
address you hold is eventually a stale address, and pinning it would turn a typo
in your CRM into a payer who cannot authorize at all.

What they proved comes back as `verified_email`, beside the `email` you sent.
When the two differ, that is the fact worth reconciling, and receipts go to the
proved one.
