# Does a declared x402 `payment-identifier` extension do any work?

A black-box test of one question, run against a live seller on Base mainnet.

The x402 `payment-identifier` extension exists so a buyer can retry a request it never saw
acknowledged without paying twice. Its documentation says what a seller that advertises it will do:

> Retry requests with the same payment ID return cached responses without re-processing payment.

The threads this comes from have argued for months about whether sellers that advertise the field
actually refuse a second settlement. `#4367` designed the test and did not run it. This repository
runs it.

## What is measured

The question is not what the client reported. It is **what left the wallet**.

The oracle reads Base directly: the USDC `Transfer` logs from the payer, and the EIP-3009
`AuthorizationUsed` logs for the same payer, over a block window that covers the run. The HTTP
responses are recorded but they are not the evidence.

## The arms

A retry after a lost response has two shapes, and they are different tests. Both are run, plus the
arms that decide how to read them.

| arm | what it sends | why |
|---|---|---|
| `settle` | a fresh signature, payment id X | establishes a settled purchase to retry against |
| `replay-same-id` | **the same signed bytes**, payment id X | the retry shape the documentation describes |
| `replay-fresh-id` | **the same signed bytes**, payment id Z | **the disambiguation**: the same consumed proof under an id that was never used |
| `re-sign-same-id` | a fresh signature, payment id X | the other retry shape: a different payment payload, the same logical purchase |
| `control` | a fresh signature, payment id Y | must settle, or nothing above can be concluded |

`replay-fresh-id` is the arm that matters most. A consumed EIP-3009 nonce produces a rejected proof
on its own, so a 402 on `replay-same-id` does not by itself say anything about the id lookup.
Sending the same consumed bytes under a fresh id separates the two: if both replays answer the same
way, the answer is about the proof and not about the id.

## The freeze

`frozen-config.json` was committed and pushed **before the first measured call of the second pass**.
It fixes the arms, what counts as pass and fail, the oracle, and the limits. The target is committed
by SHA-256 and not named, so the commitment exists without publishing the seller.

A pre-registration that travels in the same push as its result proves nothing. The commit order in
this repository is the timestamp.

## Method notes

- **Every paid request goes through the SDK's own fetch wrapper.** An earlier hand-built request in
  this work set the wrong header name for the protocol version, got 402 on every attempt including
  the control, and read as a seller refusal when it was a client bug. The control arm and the
  wrapper's own path are what caught it. A hand-built request is not used.
- **A control that does not settle invalidates the run.** It is reported as invalid, not as a
  negative result.
- **The wallet is the user's.** The key lives in a mode-600 file outside this repository and is read
  by the harness, never printed, and never committed.

## Reproducing

```sh
npm install
# the key file, written by the wallet's owner, never by an agent:
#   ~/.config/x402-idempotency/wallet.env  ->  EVM_PRIVATE_KEY=0x...
node run3.mjs
node oracle.mjs --payer <the wallet address>
```

`run3.mjs` writes the arms and the responses; `oracle.mjs` counts the chain. Neither is evidence
without the other.

## Status

The freeze is published. The measured run and its result follow, with the seller named, once the
person running it has decided to publish. Until then this repository is the commitment and the
method, and nothing in it is a claim about any seller.

## Licence

MIT.
