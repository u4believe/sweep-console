# What subscribers run into

Everything here happens on the hosted checkout, to the person paying — not to
you. It is listed so you recognise the support ticket when it arrives and can
answer it in one reply.

| What they see | What is happening |
| --- | --- |
| **Not enough USDC** | Checkout checks the balance on the chosen chain before asking for a signature. They top up, or switch to another of Base / Arbitrum / Optimism |
| **Their wallet can't authorize renewals** | Recurring charges need an ERC-7715-capable wallet — MetaMask today. The checkout says so rather than failing at the signature |
| **MetaMask: "couldn't reach permission storage"** | They turn on MetaMask → Settings → Backup and sync, confirm they are signed in and online, and retry. Nothing to fix on your side |
| **Email not verified** | Payment is blocked until they enter the 6-digit code. If it never arrives it is almost always a spam folder |
| **Chain switching** | The wallet must be on the chain being paid from. The checkout switches it for them; they approve the prompt |
| **Cross-chain takes a moment** | CCTP Fast usually settles in under a minute, and the page has to stay open |

## Gas

Paying is **gasless on every chain** — the platform submits each transaction and
covers its gas.

The one exception is a wallet's **one-time smart-account setup** on each chain,
which the wallet sends from the subscriber's own address and so needs a little
of that chain's gas token. **If the subscriber has none there, Sweep sends just
enough first**, so the setup is free too. That happens once per address per
chain, for a subscriber who proved their email and who holds a full billing
period of USDC on at least one supported chain. A subscriber who already holds gas on that chain
pays the few cents themselves. Either way it's never charged again for that
chain.
