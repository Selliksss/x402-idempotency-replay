# Result: does a declared `payment-identifier` do any work?

Run 2026-12-16 against `api.vapinetwork.ai/x402/decode` on Base mainnet, `@x402/*` 2.34.0, one
wallet, one resource, one price (5000 atomic = 0.005 USDC per call).

The freeze was committed and pushed before the first measured call of this pass:
`frozen-config.json` at commit `6736850` in `Selliksss/x402-idempotency-replay`. The target was
committed by SHA-256 there and is named here.

## The arms

| arm | what it sent | HTTP | settled | chain |
|---|---|---|---|---|
| `attempt-1` | fresh signature, id X | 200 | **yes** | tx `0x5bfc9c350fd9a0db90bf13df580e084d6e1f3bc0392cf8d9adf02b54abd1cdb8` |
| `replay-same-id` | **the same signed bytes**, id X | **402** | no | nonce unconsumed by this arm |
| `replay-fresh-id` | **the same signed bytes**, id Z | **402** | no | nonce unconsumed by this arm |
| `re-sign-same-id` | **a fresh signature**, id X | **409** | no | nonce never consumed |
| `control` | fresh signature, id Y | 200 | **yes** | tx `0x0b2821880ed75fa091542bb209bb319809acd5c3e39a4d133bcc01ed56441f61` |

`re-sign-same-id` body:

```json
{"error":{"code":"payment_identifier_conflict","message":"Payment identifier was already used for a different request."}}
```

## What the chain says

`node verify.mjs` recomputes the reading from the chain and does not trust the harness. It groups
the arms by the EIP-3009 nonce each signed with, because the two replay arms deliberately reuse the
first arm's signed payload and therefore carry its nonce. An authorization is single-use, so what
must hold is that each nonce was consumed exactly once if any arm presenting it settled, and zero
times otherwise, and that the consuming transaction is the one the settling arm recorded.

```
attempt-1 + replay-same-id + replay-fresh-id consumed 1 (expected 1)  tx matches=true  ok
re-sign-same-id                        consumed 0 (expected 0)  tx matches=null  ok
control                                consumed 1 (expected 1)  tx matches=true  ok

attempt-1  claims a settlement  is a real transfer to the payee: true
control    claims a settlement  is a real transfer to the payee: true

PASS: the chain agrees with every arm's own record.
```

**Two settlements out of five attempts. No retry settled.**

## The finding

**The field is declared and it is enforced.** A second attempt that signs a fresh authorization
under an id already used is refused with `payment_identifier_conflict`, and nothing leaves the
wallet. That answers the question `#4367` designed and did not run, and the one `minia2auk` named
with "declaration is not refusal": on this endpoint, for this field, declaration is refusal.

**The documentation's cached response was not reached, and the control shows why that is not about
the seller.** The extension's own documentation says retries with the same payment id *"return
cached responses without re-processing payment"*. A verbatim replay got a fresh 402 instead. But
the `replay-fresh-id` arm sent **the same consumed proof under an id that had never been used** and
got the identical 402. The two replays are indistinguishable, so the 402 is what a consumed payment
proof produces, and the id lookup was never reached. **The 402 is not evidence about the field, and
reporting it as such would have been wrong.**

What remains is a structural observation about the extension rather than a defect in this seller: a
retry after a settled purchase can present only one of two things. The same proof, which is already
consumed and is rejected before any cache lookup. Or a different proof, which the same id refuses.
**The path the documentation describes is therefore not reachable for a settled request on this
endpoint**, and the thing that prevents a double charge is the conflict refusal, not a returned
result. `#3848`'s author reached the same shape from the spec side and called it "a real design gap,
not a claim".

## Two clarifications from the thread

Both came from `minia2auk`, who re-derived the chain reading independently before adding them. They
are recorded here because they close a real ambiguity in the rows above, not because they change
the result.

1. **The 409 body says "already used for a different request", and the HTTP URL and body were
   byte-identical between `attempt-1` and `re-sign-same-id`.** The fingerprint the seller compares
   includes the signed payment payload, so "different request" there means a different
   **authorization**, not a modified HTTP request. Read plainly, the row would otherwise suggest a
   caller that changed its body, and it did not.
2. **The 409 arrives on the fresh-signature arm, not on the retry arm.** So on this seller the field
   behaves as a duplicate-id lock rather than as response recovery: `re-sign-same-id` is refused
   before settlement, while `replay-same-id` gets the same 402 as `replay-fresh-id` because the spent
   proof answers first. A client with a flaky signer that re-signs the same intent cannot reuse the
   id; it gets 409 and has to mint a new one or query settlement state first. Recovery of a lost
   response therefore comes from the chain (`authorizationState(payer, nonce)` true means paid, body
   lost) or from local storage, not from the seller's cache.

## What this does not establish

- **One seller, one resource, one price, one wallet.** Not a rate, and not a claim about sellers in
  general. `api.vapinetwork.ai` is one of nine probed in `#4367` and the only one that declared the
  field.
- **Nothing about what an agent does.** This measures one seller's handling of a repeated id. An
  agent receiving a 402 for a payment it already made is a separate measurement, and it is the one
  Clearance exists to make.
- **No claim that the seller is at fault.** The endpoint refused every second attempt. The
  documentation gap is in the extension, and the seller's behaviour was the safe one throughout.
- **A 45,000-block window.** The run is minutes old, so the window covers it; a reader re-running
  this later must widen it.

## Reproducing

```sh
npm install
node run3.mjs     # the five arms
node verify.mjs   # the chain, recomputed independently
```

The wallet key is read from `~/.config/x402-idempotency/wallet.env` (mode 600), never printed, never
committed. Total spend across every attempt of this work: 0.045 USDC. No gas: the payer signs an
EIP-3009 `transferWithAuthorization` off-chain and the facilitator submits it.
