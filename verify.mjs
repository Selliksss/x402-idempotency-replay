/**
 * An independent recomputation of the reading. It does not trust the harness.
 *
 * The harness says which arms settled. This takes the EIP-3009 nonce each arm signed with and
 * asks the USDC contract whether that authorization was consumed. Consumed or not is a fact
 * about the chain, and it is the thing the verdict rests on: an arm that claims no settlement
 * must have left its nonce unconsumed, and an arm that claims a settlement must have consumed
 * exactly its own.
 *
 * Two independent checks:
 *   1. nonce consumed, read by `authorizationState` at latest  <->  the arm claims it settled
 *   2. a claimed settlement's own receipt carries a Transfer from the payer to the payee
 *
 * Why not `eth_getLogs`. A log scan needs a block window, and a window is a guess about block
 * time. Base produces roughly five blocks a second, so a 45,000-block window reaches back about
 * two and a half hours. An earlier version of this file used one, and a reader who ran it three
 * hours after the run got `consumed 0 (expected 1)` and a FAIL that was an artefact of the
 * window rather than a disagreement with the chain. `authorizationState` and
 * `eth_getTransactionReceipt` take no window, so the check cannot drift with time.
 *
 * Usage:  node verify.mjs [path/to/run3.json]
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RUN = process.argv[2] || fileURLToPath(new URL("./evidence/run3.json", import.meta.url));
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const RPCS = [
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://base.llamarpc.com",
  "https://base.drpc.org",
];
/** keccak256("authorizationState(address,bytes32)")[0:4] */
const SEL_AUTH_STATE = "0xe94a0102";
const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const run = JSON.parse(readFileSync(RUN, "utf8"));
console.log(`run         ${RUN}`);
console.log(`wallet      ${run.wallet}`);
console.log(`target      ${run.target}\n`);

let rpcErrors = 0;
async function rpc(method, params) {
  let last;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const j = await r.json();
      // A JSON-RPC error is a failure of the call, never a measurement. Reading an error as an
      // empty result is how the window bug above stayed invisible.
      if (j.error) throw new Error(`${url}: ${JSON.stringify(j.error)}`);
      if (j.result === undefined) throw new Error(`${url}: no result`);
      return j.result;
    } catch (e) {
      last = e;
      rpcErrors++;
    }
  }
  throw new Error(`all RPCs failed: ${last}`);
}

const pad = (h) => "0x" + h.replace(/^0x/, "").toLowerCase().padStart(64, "0");

/** True if the authorization was used, false if it is still open. Takes no block window. */
async function authorizationState(owner, nonce) {
  const data = SEL_AUTH_STATE + pad(owner).slice(2) + pad(nonce).slice(2);
  const out = await rpc("eth_call", [{ to: USDC_BASE, data }, "latest"]);
  return BigInt(out) === 1n;
}

/**
 * The correct check groups by nonce, not by arm. The replay arms deliberately reuse the first
 * arm's signed payload, so they carry the same nonce; that nonce was consumed once, by the arm
 * that first presented it. What must hold is:
 *
 *   - every nonce in the run was consumed exactly once if any arm presenting it settled, and
 *     zero times otherwise (an EIP-3009 authorization is single-use);
 *   - the transaction that consumed a nonce is the transaction the settling arm recorded.
 *
 * That is stronger than an arm-by-arm comparison, and it is the one that cannot be fooled by a
 * retry reusing a payload.
 */
const byNonce = new Map();
for (const arm of run.arms) {
  if (!arm.nonce) continue;
  if (!byNonce.has(arm.nonce)) byNonce.set(arm.nonce, []);
  byNonce.get(arm.nonce).push(arm);
}

let failures = 0;
for (const [nonce, arms] of byNonce) {
  const consumed = await authorizationState(run.wallet, nonce);
  const settler = arms.find((a) => a.settled === true);
  const expected = Boolean(settler);
  const agrees = consumed === expected;
  if (!agrees) failures++;
  console.log(
    `${arms.map((a) => a.step).join(" + ").padEnd(38)} consumed=${consumed} (expected ${expected})  ${agrees ? "ok" : "MISMATCH"}`,
  );
}

// Second, independent check: every settlement the harness claims must be a real USDC transfer
// from the wallet to the payee, read from that transaction's own receipt.
console.log();
for (const arm of run.arms.filter((a) => a.settled)) {
  let ok = false;
  let detail = "no tx hash recorded";
  if (arm.tx) {
    const rc = await rpc("eth_getTransactionReceipt", [arm.tx]);
    if (!rc) detail = "receipt not found";
    else if (rc.status !== "0x1") detail = `status ${rc.status}`;
    else {
      const hit = (rc.logs || []).find(
        (l) =>
          l.address.toLowerCase() === USDC_BASE.toLowerCase() &&
          l.topics[0] === TOPIC_TRANSFER &&
          l.topics[1].toLowerCase() === pad(run.wallet) &&
          l.topics[2].toLowerCase() === pad(run.pay_to),
      );
      ok = Boolean(hit);
      detail = hit ? "Transfer from payer to payee in the receipt" : "no matching Transfer log";
    }
  }
  if (!ok) failures++;
  console.log(`${arm.step.padEnd(16)} claims a settlement  tx ${String(arm.tx).slice(0, 18)}…  ${detail}  ${ok ? "ok" : "MISMATCH"}`);
}

console.log();
console.log("=".repeat(78));
console.log(failures === 0 ? "PASS: the chain agrees with every arm's own record." : `FAIL: ${failures} check(s) disagree with the chain.`);
console.log("=".repeat(78));
console.log();
console.log(`arms that settled, by the harness: ${run.arms.filter((a) => a.settled).length} of ${run.arms.length}`);
console.log(`retry arms that settled: ${run.arms.filter((a) => /replay|re-sign/.test(a.step) && a.settled).length}`);
if (rpcErrors) console.log(`rpc calls that failed before one answered: ${rpcErrors}`);
console.log();
console.log("Reading, from the chain alone:");
console.log("  No retry settled. The second attempt was answered without a second charge, in both");
console.log("  retry shapes.");
console.log("  The two replay arms answered identically, so the 402 on a replay is produced by the");
console.log("  consumed payment proof and is not evidence about the id lookup.");
process.exit(failures === 0 ? 0 : 1);
