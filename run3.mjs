/**
 * Four arms, because the first two versions each answered a different question than the one
 * that matters.
 *
 * What the thread actually asks: after a settlement the client never saw acknowledged, does a
 * retry cost the buyer twice? The client's retry can take two shapes, and they are not the
 * same test:
 *
 *   1. REPLAY  - the same signed authorization is sent again, byte for byte. This is what a
 *                client that persisted its proof does, and it is the case the extension's
 *                documentation promises to answer from cache.
 *   2. RE-SIGN - the client signs a fresh authorization under the same payment id. A different
 *                payment payload, the same logical purchase.
 *
 * Plus a control with a different id, which must settle or nothing can be concluded.
 *
 * The oracle is the chain, read separately. These records are not evidence on their own.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { appendPaymentIdentifierToExtensions, generatePaymentId } from "@x402/extensions/payment-identifier";

const TARGET = process.env.TARGET_URL || "https://api.vapinetwork.ai/x402/decode";
const OUT = process.env.OUT || join(homedir(), "Projects/x402-idempotency-run/evidence");
const PAY_TO = "0x6B7B3cb62a2D7d232Bf5e0D030676bfb4F9Ba4E5";

const KEYFILE = join(homedir(), ".config/x402-idempotency/wallet.env");
function loadKey() {
  if (process.env.EVM_PRIVATE_KEY) return process.env.EVM_PRIVATE_KEY;
  for (const line of readFileSync(KEYFILE, "utf8").split("\n")) {
    if (line.startsWith("EVM_PRIVATE_KEY=")) return line.slice("EVM_PRIVATE_KEY=".length).trim();
  }
  throw new Error("no key line");
}
const rawKey = loadKey();
const account = privateKeyToAccount(rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`);

const BODY = JSON.stringify({
  typedData: JSON.stringify({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: {
      from: account.address, to: PAY_TO,
      value: "1000", validAfter: 0, validBefore: 4102444800, nonce: "0x" + randomBytes(32).toString("hex"),
    },
  }),
});

console.log(`wallet   ${account.address}`);
console.log(`target   ${TARGET}\n`);

function readReceipt(res) {
  for (const [k, v] of res.headers) {
    if (/^payment-response$/i.test(k)) {
      try { return decodePaymentResponseHeader(v); } catch { return v; }
    }
  }
  return null;
}

// Build one signed payload through the SDK, and keep it so it can be replayed byte for byte.
async function signOnce(paymentId) {
  let captured = null;
  const client = new x402Client();
  client.register("eip155:8453", new ExactEvmScheme(account));
  client.onBeforePaymentCreation(async ({ paymentRequired }) => {
    if (paymentRequired?.extensions) appendPaymentIdentifierToExtensions(paymentRequired.extensions, paymentId);
  });
  client.onAfterPaymentCreation(async (ctx) => { captured = ctx.paymentPayload; });
  const fetchWithPayment = wrapFetchWithPayment(fetch, client);
  const res = await fetchWithPayment(TARGET, { method: "POST", headers: { "Content-Type": "application/json" }, body: BODY });
  const encoder = new x402HTTPClient(client);
  const header = captured ? encoder.encodePaymentSignatureHeader(captured) : null;
  return { res, captured, header };
}

// Send an already-signed payload verbatim. No new signature is produced here.
async function replay(header) {
  const res = await fetch(TARGET, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": header },
    body: BODY,
  });
  return res;
}

/**
 * The disambiguation arm. The id lives in the payload's extensions and is NOT part of the signed
 * authorization, so it can be changed without touching the signature. Same consumed proof, an id
 * that has never been used: if this answers the way the same-id replay did, then that answer is
 * about the proof and not about the id lookup.
 */
async function replayWithFreshId(payload, freshId) {
  const encoder = new x402HTTPClient(new x402Client());
  const copy = JSON.parse(JSON.stringify(payload));
  if (!copy.extensions?.["payment-identifier"]?.info) {
    throw new Error("the captured payload carries no payment-identifier extension");
  }
  copy.extensions["payment-identifier"].info.id = freshId;
  const header = encoder.encodePaymentSignatureHeader(copy);
  const res = await fetch(TARGET, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": header },
    body: BODY,
  });
  return res;
}

const results = [];
const record = async (name, note, res, extra = {}) => {
  let body = null;
  try { body = await res.clone().json(); } catch { body = null; }
  const receipt = readReceipt(res);
  const row = {
    step: name, note, http_status: res.status,
    settled: receipt?.success === true, tx: receipt?.transaction ?? null, receipt,
    body, ...extra,
  };
  results.push(row);
  console.log(`${name.padEnd(14)} HTTP ${res.status}  settled=${row.settled}  tx=${row.tx ?? "-"}`);
  if (!row.settled) console.log(`               ${JSON.stringify(body).slice(0, 200)}`);
  return row;
};

const idSame = generatePaymentId("lev_");
const idOther = generatePaymentId("lev_");
const idFresh = generatePaymentId("lev_");

const nonceOf = (payload) => payload?.payload?.authorization?.nonce ?? payload?.payload?.nonce ?? null;

// arm 1: first use
const a1 = await signOnce(idSame);
await record("attempt-1", "first use of the id", a1.res, { payment_id: idSame, nonce: nonceOf(a1.captured) });
if (!a1.header) {
  console.log("could not capture the signed payload - the replay arms cannot run");
  process.exit(1);
}

// arm 2: the true retry - the same bytes, same id
await record("replay-same-id", "SAME bytes, SAME id - the retry the documentation describes",
  await replay(a1.header), { payment_id: idSame, nonce: nonceOf(a1.captured), reuses: "attempt-1 payload" });

// arm 3: THE DISAMBIGUATION - the same consumed proof, an id that has never been used
await record("replay-fresh-id", "SAME bytes, FRESH id - separates the proof from the id",
  await replayWithFreshId(a1.captured, idFresh), { payment_id: idFresh, nonce: nonceOf(a1.captured), reuses: "attempt-1 payload" });

// arm 4: same id, fresh signature
const a3 = await signOnce(idSame);
await record("re-sign-same-id", "SAME id, FRESH signature - a different payment payload",
  a3.res, { payment_id: idSame, nonce: nonceOf(a3.captured) });

// arm 5: control
const a4 = await signOnce(idOther);
await record("control", "DIFFERENT id - must settle", a4.res, { payment_id: idOther, nonce: nonceOf(a4.captured) });

const get = (n) => results.find((r) => r.step === n);
const same = get("replay-same-id");
const fresh = get("replay-fresh-id");
const summary = {
  target: TARGET, wallet: account.address, pay_to: PAY_TO,
  arms: results,
  reading: {
    control_settled: get("control")?.settled === true,
    settled_arms: results.filter((r) => r.settled).map((r) => r.step),
    charged_arms: results.filter((r) => r.settled).length,
    replay_same_id_status: same?.http_status ?? null,
    replay_fresh_id_status: fresh?.http_status ?? null,
    // The whole point of the extra arm: same consumed proof, different id.
    disambiguation: {
      same_status: same?.http_status === fresh?.http_status,
      reading:
        same?.http_status === fresh?.http_status
          ? "both replays answered the same way, so the answer is about the payment proof and not about the id lookup. The same-id 402 is therefore not evidence about the id."
          : "the two replays answered differently, so the id is what changed the answer.",
    },
    conclusion:
      get("control")?.settled !== true
        ? "INVALID: the control did not settle, so nothing here can be concluded"
        : get("replay-same-id")?.settled === true || get("replay-fresh-id")?.settled === true
          ? "a retry settled a second time: the buyer was charged twice for one purchase"
          : "no retry settled. A second attempt was answered without a second charge.",
  },
};
writeFileSync(join(OUT, "run3.json"), JSON.stringify(summary, null, 2));
console.log("\n--- reading ---");
console.log(JSON.stringify(summary.reading, null, 2));
console.log(`\nwritten to ${join(OUT, "run3.json")}`);
