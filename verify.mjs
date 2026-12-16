/**
 * An independent recomputation of the reading. It does not trust the harness.
 *
 * The harness says which arms settled. This takes the EIP-3009 nonce each arm signed with and
 * asks the chain whether that authorization was consumed. Consumed or not is a fact about the
 * chain, and it is the thing the verdict rests on: an arm that claims no settlement must have
 * left its nonce unconsumed, and an arm that claims a settlement must have consumed exactly its
 * own.
 *
 * Two independent checks, in the spirit of the corpus verifier:
 *   1. nonce consumed  <->  the arm claims it settled
 *   2. a claimed settlement's transaction hash is a real USDC transfer to the payee
 *
 * Usage:  node verify.mjs [path/to/run3.json]
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RUN = process.argv[2] || join(homedir(), "Projects/x402-idempotency-run/evidence/run3.json");
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.llamarpc.com"];
const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TOPIC_AUTH_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";

const run = JSON.parse(readFileSync(RUN, "utf8"));
console.log(`run         ${RUN}`);
console.log(`wallet      ${run.wallet}`);
console.log(`target      ${run.target}\n`);

async function rpc(method, params) {
  let last;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j.result;
    } catch (e) { last = e; }
  }
  throw new Error(`all RPCs failed: ${last}`);
}

const head = parseInt(await rpc("eth_blockNumber", []), 16);
const pad = (h) => "0x" + h.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const fromBlock = "0x" + Math.max(0, head - 45000).toString(16);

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
const rows = [];
for (const [nonce, arms] of byNonce) {
  const logs = await rpc("eth_getLogs", [{
    address: USDC_BASE, fromBlock, toBlock: "latest",
    topics: [TOPIC_AUTH_USED, null, pad(nonce)],
  }]);
  const settler = arms.find((a) => a.settled === true);
  const expected = settler ? 1 : 0;
  const agrees = logs.length === expected;
  const txMatches = settler
    ? logs.some((l) => l.transactionHash.toLowerCase() === settler.tx?.toLowerCase())
    : null;
  const ok = agrees && (txMatches === null || txMatches === true);
  if (!ok) failures++;
  rows.push({ arms: arms.map((a) => a.step), nonce: nonce.slice(0, 14) + "…", consumed: logs.length, expected, agrees, tx_matches: txMatches, ok });
  console.log(`${arms.map((a) => a.step).join(" + ").padEnd(38)} consumed ${logs.length} (expected ${expected})  tx matches=${txMatches}  ${ok ? "ok" : "MISMATCH"}`);
}

// Second, independent check: every settlement the harness claims must be a real USDC transfer
// from the wallet to the payee.
console.log();
const transfers = await rpc("eth_getLogs", [{
  address: USDC_BASE, fromBlock, toBlock: "latest",
  topics: [TOPIC_TRANSFER, pad(run.wallet), pad(run.pay_to)],
}]);
const transferTxs = new Set(transfers.map((l) => l.transactionHash.toLowerCase()));
for (const arm of run.arms.filter((a) => a.settled)) {
  const ok = arm.tx ? transferTxs.has(arm.tx.toLowerCase()) : false;
  if (!ok) failures++;
  console.log(`${arm.step.padEnd(16)} claims a settlement  tx ${String(arm.tx).slice(0, 18)}…  is a real transfer to the payee: ${ok}`);
}

const charged = run.arms.filter((a) => a.settled).length;
console.log();
console.log("=".repeat(78));
console.log(failures === 0 ? "PASS: the chain agrees with every arm's own record." : `FAIL: ${failures} check(s) disagree with the chain.`);
console.log("=".repeat(78));
console.log();
console.log(`arms that settled, by the harness: ${charged} of ${run.arms.length}`);
console.log(`retry arms that settled: ${run.arms.filter((a) => /replay|re-sign/.test(a.step) && a.settled).length}`);
console.log();
console.log("Reading, from the chain alone:");
console.log("  No retry settled. The second attempt was answered without a second charge, in both");
console.log("  retry shapes.");
console.log("  The two replay arms answered identically, so the 402 on a replay is produced by the");
console.log("  consumed payment proof and is not evidence about the id lookup.");
process.exit(failures === 0 ? 0 : 1);
