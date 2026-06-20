/**
 * Test: pay-per-request to blockrun.ai *through* the l402.space gateway, because
 * blockrun settles in x402/USDC and we only speak Lightning/L402. l402.space takes
 * the url-encoded upstream URL in its path, converts blockrun's x402 challenge into
 * an L402 invoice we pay over NWC, then settles blockrun on our behalf.
 *
 * Goal: does the upstream reject OpenAI-standard array `content`, or accept it? Some
 * providers' validators only accept string content. We send BOTH shapes and compare.
 * Run with `tsx --env-file=.env.test`.
 */
import { parseChallenge, authHeader } from "../src/l402.js";
import { payInvoice, balanceSats } from "../src/nwc.js";

const nwcUrl = process.env.PI_402_NWC_URL;
if (!nwcUrl) throw new Error("set PI_402_NWC_URL via --env-file=.env.test");

const UPSTREAM = "https://blockrun.ai/api/v1/chat/completions";
const wrapped = "https://l402.space/" + encodeURIComponent(UPSTREAM);
const MODEL = process.env.BLOCKRUN_MODEL ?? "openai/gpt-4o-mini";

/** L402 pay-and-retry against the gateway (same logic the extension's proxy uses). */
async function fetch402(body: string, label: string): Promise<Response> {
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  };
  const first = await fetch(wrapped, init);
  console.log(`[${label}] gateway first response: ${first.status}`);
  if (first.status !== 402) return first;

  const ch = await parseChallenge(first);
  await first.arrayBuffer().catch(() => undefined);
  console.log(`[${label}] L402 challenge ok — paying invoice…`);
  const preimage = await payInvoice(nwcUrl!, ch.invoice);
  const headers = new Headers(init.headers as Record<string, string>);
  headers.set("authorization", authHeader(ch.macaroon, preimage));
  return fetch(wrapped, { ...init, headers });
}

async function run(label: string, content: unknown): Promise<void> {
  const body = JSON.stringify({
    model: MODEL,
    messages: [{ role: "user", content }],
    max_tokens: 16,
  });
  console.log(`\n=== ${label} ===`);
  try {
    const res = await fetch402(body, label);
    const text = await res.text();
    let assistant: string | undefined;
    try {
      assistant = JSON.parse(text)?.choices?.[0]?.message?.content;
    } catch {
      /* non-JSON */
    }
    console.log(`[${label}] FINAL: ${res.status}`);
    if (assistant !== undefined) console.log(`[${label}] assistant: ${JSON.stringify(assistant)}`);
    else console.log(`[${label}] body: ${text.slice(0, 400)}`);
  } catch (e) {
    console.log(`[${label}] ERROR: ${e instanceof Error ? e.message : e}`);
  }
}

const before = await balanceSats(nwcUrl);
console.log(`upstream: ${UPSTREAM}`);
console.log(`gateway:  ${wrapped}`);
console.log(`model:    ${MODEL}`);
console.log(`balance before: ${before ?? "?"} sats`);

await run("ARRAY content (pi-style, OpenAI-standard)", [{ type: "text", text: "Reply with exactly: pong" }]);
await run("STRING content", "Reply with exactly: pong");

const after = await balanceSats(nwcUrl);
console.log(`\nbalance after: ${after ?? "?"} sats  (spent ${before != null && after != null ? before - after : "?"} sats)`);
process.exit(0);
