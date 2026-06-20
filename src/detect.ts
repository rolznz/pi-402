/**
 * Decide whether an upstream is L402-native (so we can pay it directly) or needs the
 * l402.space gateway to bridge its payment rail to Lightning.
 *
 * We probe its chat endpoint once, unpaid (free — we never pay, just read the 402),
 * and check whether it answers with a parsable L402 macaroon + invoice. Anything else
 * (free, x402/USDC, MPP, an error, or unreachable) → use the gateway, which is always
 * safe (it can bridge any rail, including L402-direct).
 */
import { parseChallenge } from "./l402.js";
import { normalizeUpstream } from "./config.js";

export async function detectL402Native(upstream: string, model: string): Promise<boolean> {
  try {
    const res = await fetch(`${normalizeUpstream(upstream)}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 402) return false;
    await parseChallenge(res); // throws unless it's a real L402 challenge
    return true;
  } catch {
    return false;
  }
}
