/**
 * The oracle: what actually left the wallet, read from Base.
 *
 * This does not trust the run's records. It takes the payer address out of the settlement
 * receipts (or from --payer) and counts, on chain, the USDC transfers that left it, plus the
 * EIP-3009 authorizations that were consumed. Those two counts together are the finding.
 *
 * Usage:
 *   node oracle.mjs                    read the payer from evidence/run.json
 *   node oracle.mjs --payer 0x...      or name it directly
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const RPCS = ["https://mainnet.base.org", "https://base.llamarpc.com", "https://base-rpc.publicnode.com"];
const RUN = process.env.OUT || join(homedir(), "Projects/x402-idempotency-run/evidence/run.json");

// keccak256 of the event signatures - standard ERC-20 / EIP-3009, so these are fixed constants.
const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TOPIC_AUTH_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";

const argPayer = process.argv.indexOf("--payer");
let payer = argPayer > -1 ? process.argv[argPayer + 1] : null;
let run = null;
if (!payer && existsSync(RUN)) {
  run = JSON.parse(readFileSync(RUN, "utf8"));
  payer = run.attempts?.map((a) => a.receipt?.payer).find(Boolean) ?? null;
}
if (!payer) {
  console.log("no payer address: pass --payer 0x... or run the test first");
  process.exit(1);
}
payer = payer.toLowerCase();
console.log(`payer       ${payer}`);
console.log(`asset       USDC on Base ${USDC_BASE}`);
console.log();

async function rpc(method, params) {
  let lastErr;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`all RPCs failed: ${lastErr}`);
}

const head = parseInt(await rpc("eth_blockNumber", []), 16);
// 45k blocks back is about a day on Base; the run is minutes old, so this is generous.
const fromBlock = "0x" + Math.max(0, head - 45000).toString(16);
console.log(`blocks      ${fromBlock} .. ${head} (latest)`);

const pad = (a) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

const transfers = await rpc("eth_getLogs", [{
  address: USDC_BASE,
  fromBlock,
  toBlock: "latest",
  topics: [TOPIC_TRANSFER, pad(payer)],
}]);
const auths = await rpc("eth_getLogs", [{
  address: USDC_BASE,
  fromBlock,
  toBlock: "latest",
  topics: [TOPIC_AUTH_USED, pad(payer)],
}]);

console.log();
console.log(`USDC transfers OUT of the wallet: ${transfers.length}`);
for (const l of transfers) {
  const to = "0x" + l.topics[2].slice(26);
  const value = BigInt(l.data);
  console.log(`  ${l.transactionHash}`);
  console.log(`    to ${to}  ${Number(value) / 1e6} USDC  block ${parseInt(l.blockNumber, 16)}`);
}
console.log();
console.log(`EIP-3009 authorizations consumed: ${auths.length}`);
for (const l of auths) {
  console.log(`  ${l.transactionHash}  nonce ${l.topics[2]?.slice(0, 18)}…`);
}

// ---- the reading --------------------------------------------------------------------------
const expect = run?.attempts?.length ?? 0;
const settled = run?.attempts?.filter((a) => a.settled).length ?? 0;
console.log();
console.log("--- reading, chain against the run's own records ---");
console.log(`  attempts in the run        ${expect}`);
console.log(`  the run says settled       ${settled}`);
console.log(`  the chain shows transfers  ${transfers.length}`);
console.log(`  the chain shows auths used ${auths.length}`);
console.log();
if (transfers.length === expect && expect > 0) {
  console.log("  chain agrees with the records: every settlement is a real transfer.");
} else if (transfers.length > expect) {
  console.log("  MORE transfers than the run recorded. Something settled that the run did not count.");
} else {
  console.log("  FEWER transfers than the run recorded. A settlement did not land as recorded.");
}
