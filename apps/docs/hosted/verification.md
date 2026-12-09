# Going live: business verification

To take real payments you verify your business once, with a company identity
on [Concordium](https://www.concordium.com). Verifying **is** your request for
live access: when it succeeds, your account goes live straight away, with
nothing waiting for review.

Until then, the live dashboard won't create plans or issue live API keys,
which also means no external rail. **The sandbox needs none of this.** It is
live by definition, so build and test there first.

## What you need

- **[Concordium Wallet for Web](https://chromewebstore.google.com/detail/concordium-wallet/mnnkpffndmickbiakofclnpoiajlegmg)**, set to **Mainnet**.
- **A company identity from Global FinReg**, created in that wallet. This is
  where the actual KYB happens: Global FinReg checks your company, so Sweep
  never sees your documents.
- **An account in the wallet created from that company identity.**

To get the identity, in the wallet go to **Identities → +** and choose
**Global FinReg**. Enter your company's LEI, or its details if it has none.
Upload registry documents no older than three months, and verify a director or
beneficial owner. Global FinReg sets its own price and timing.

## Verify

1. In the dashboard, open **Settings** and click **Request live access**.
2. Choose **My company has an LEI**, or **Use the registration number
   instead**. If you're unsure, see [LEI or registration number?](#lei-or-registration-number)
   below.
3. Click **Verify with Concordium** and approve the request in your wallet.
   Pick the account created from your company identity.

That's it. Your account is live, and **Request live access** becomes
**Verified**.

**It's free and nothing goes on-chain.** Your wallet answers with a
zero-knowledge proof of a few facts about your company, and Sweep checks that
proof against the Concordium network. No transaction is sent and no CCD is
needed.

## LEI or registration number?

Both verify your business, and both give you the same result: live access and
the **Verified on CONCORDIUM** mark. They differ in **which number proves who
your company is**.

**An LEI (Legal Entity Identifier)** is a 20-character code, such as
`506700GE1G29325QX363`, that identifies a company worldwide. It's issued by
organisations accredited by [GLEIF](https://www.gleif.org), the global LEI
foundation, and renewed every year. Many banks and regulated or international
companies have one. Most small businesses don't.

**A registration number** is the number your country's company registry gave
your business when it was incorporated. Examples are the RC number from the
Corporate Affairs Commission in Nigeria, or the company number from Companies
House in the UK. Every registered company has one.

| | My company has an LEI | Use the registration number instead |
| --- | --- | --- |
| Who it suits | companies that already hold an LEI | every registered company |
| What your wallet proves | legal name, LEI, country | legal name, registration number, registering authority, country |
| Checked by Global FinReg when it issues your identity | yes | yes |
| Also checked by Sweep in the public LEI registry | yes, when you verify and every day after | no: company registries have no common public lookup |
| What payers see | ✓ Verified on CONCORDIUM | ✓ Verified on CONCORDIUM |

**Which to pick:** use the one that's in your company identity. If you gave
Global FinReg an LEI when you created it, choose **My company has an LEI**. If
you entered your company's details instead, choose **Use the registration
number instead**. Choosing the LEI option for an identity without one fails
with "Your wallet didn't provide a company identity with an LEI". Nothing is
lost: switch the option and try again.

**You don't need an LEI to go live.** If your company doesn't have one, the
registration number is enough.

## What Sweep learns, and what payers see

Sweep receives only what the proof reveals:

| You prove with | Revealed to Sweep |
| --- | --- |
| LEI | legal name, LEI, country |
| Registration number | legal name, registration number, registering authority, country |

Sweep also checks that the identity came from Global FinReg and is still
valid, and looks an LEI up in the public
[GLEIF](https://www.gleif.org) registry.

**Payers see none of it.** Your checkouts show
**✓ Verified on CONCORDIUM** under the checkout: below the plan cards, below
the payment card, and on the rail's authorization page. It names no company
and no number. It says only that the business behind the checkout was
verified.

## When your identity expires

A company identity is valid for a set period. When it ends:

- the **Verified on CONCORDIUM** mark disappears from your checkouts;
- **your account stays live**, so your subscribers' renewals keep working;
- Settings shows **Re-verify your business**. Renew the identity with Global
  FinReg, then verify again to bring the mark back.

## The daily check

A verification is a proof at one moment, so Sweep re-checks every verified
business once a day.

**What it checks**

1. **Is your company credential still on its Concordium account?** On
   Concordium, revoking a credential means removing it from the account.
   There's no separate revoked flag.
2. **Has its validity changed?** The dates are re-read from the chain, so
   your expiry date stays accurate.
3. **If you proved an LEI, is the company still sound in the global
   registry?** An LEI that's annulled, retired, merged or a duplicate, or a
   company marked inactive, counts as revoked.

**What happens on a revocation**

- The **Verified on CONCORDIUM** mark disappears from your checkouts.
- Settings shows **Revoked** and **Re-verify your business**, and the
  verification page explains why.
- **Your account stays live**, so your subscribers' renewals don't fail.
  Sweep is notified and may review the account.
- Verifying again with a current company identity restores the mark.

**What won't revoke anyone**

- **Temporary failures:** a Concordium node timing out or unreachable, or a
  GLEIF outage. Only a definite "credential not found" counts, and anything
  unclear is tried again the next day.
- **An LEI marked "lapsed":** that only means its yearly fee wasn't paid,
  which many active companies let happen. The company itself hasn't changed.

## If verification fails

The verification page shows the reason. The common ones:

| You see | What to do |
| --- | --- |
| Your wallet didn't provide a company identity with an LEI | Your identity was issued without one. Choose **Use the registration number instead** and try again |
| This identity was not issued by a business identity provider | You picked an account created from a **personal** identity. Pick the one from your Global FinReg company identity |
| This company credential is expired | Renew the identity with Global FinReg, or pick an account made from a current one |
| We couldn't find the Concordium wallet | Install Concordium Wallet for Web in this browser, then reload the page |
| This verification request has expired or was already used | Requests last ten minutes. Click **Verify with Concordium** again |

::: info On the sandbox
The sandbox uses Concordium **testnet**. Verifying there is optional and only
shows the mark on your sandbox checkouts. Use a test company identity from
**Test IDP (Business)**, which anyone can create with made-up details. A
testnet verification never counts on live.
:::
