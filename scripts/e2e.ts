/**
 * End-to-end test of the pi-402 proxy: pi -> loopback proxy -> l402.space gateway
 * -> upstream (blockrun.ai by default), paying with the NWC wallet in
 * PI_402_NWC_URL (load via `tsx --env-file=.env.test`).
 *
 *   npm run e2e        full loop: models -> cheapest -> paid completion (+ streaming)
 *   npm run models     list the 10 cheapest chat models, no payment
 *
 * Uses the cheapest chat model and max_tokens:16 so each paid call stays small.
 */
import { startProxy } from "../src/proxy.js";
import { fetchModels, cheapestModelId } from "../src/models.js";
import { detectL402Native } from "../src/detect.js";
import { balanceSats } from "../src/nwc.js";
import { DEFAULT_UPSTREAM, GATEWAY, normalizeUpstream } from "../src/config.js";

const nwcUrl = process.env.PI_402_NWC_URL;
const upstream = normalizeUpstream(process.env.PI_402_UPSTREAM ?? DEFAULT_UPSTREAM);
if (!nwcUrl) throw new Error("set PI_402_NWC_URL (e.g. via --env-file=.env.test)");

const modelsOnly = process.argv.includes("--models-only");

async function main(): Promise<void> {
  console.log(`gateway:  ${GATEWAY}`);
  console.log(`upstream: ${upstream}`);
  const raw = await fetchModels(upstream);
  console.log(`models: ${raw.length}`);
  const ranked = [...raw]
    .filter((m) => !m.categories || m.categories.includes("chat"))
    .sort((a, b) => (a.pricing?.output ?? 9e9) - (b.pricing?.output ?? 9e9));
  console.log("cheapest 10 chat models (by output price, USD/1M tok):");
  for (const m of ranked.slice(0, 10)) {
    console.log(`  out=${String(m.pricing?.output ?? "?").padStart(6)}  ${m.id}`);
  }
  if (modelsOnly) return;

  const model = cheapestModelId(raw);
  console.log(`\nchosen test model: ${model}`);

  const native = await detectL402Native(upstream, model);
  const useGateway = !native;
  console.log(`routing: ${useGateway ? `gateway (${GATEWAY})` : "direct (L402-native)"}`);

  const before = await balanceSats(nwcUrl!);
  console.log(`wallet balance before: ${before ?? "?"} sats`);

  const proxy = await startProxy({
    getConfig: () => ({ nwcUrl: nwcUrl!, upstream, useGateway }),
    onLog: (m) => console.log(`[proxy] ${m}`),
  });
  console.log(`proxy listening at ${proxy.baseUrl}`);

  try {
    // 1) free passthrough — /v1/models via the proxy (gateway forwards free)
    const viaProxy = await fetch(`${proxy.baseUrl}/models`);
    console.log(`GET /v1/models via proxy: ${viaProxy.status} (free passthrough)`);

    // 2) paid, non-streaming completion
    const body = {
      model,
      messages: [{ role: "user", content: "Reply with exactly: pong" }],
      max_tokens: 16,
    };
    const r1 = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer dummy" },
      body: JSON.stringify(body),
    });
    const j1 = (await r1.json()) as any;
    console.log(`\nPOST /chat/completions: ${r1.status}`);
    console.log(`assistant: ${JSON.stringify(j1?.choices?.[0]?.message?.content)}`);
    if (r1.status !== 200) console.log("body:", JSON.stringify(j1).slice(0, 500));

    // 3) paid, streaming completion (SSE) — proves stream piping works
    const r2 = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, stream: true }),
    });
    console.log(`\nPOST /chat/completions (stream): ${r2.status}`);
    let dataLines = 0;
    const reader = r2.body!.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      dataLines += (dec.decode(value, { stream: true }).match(/data:/g) ?? []).length;
    }
    console.log(`streamed SSE data lines: ~${dataLines}`);

    const after = await balanceSats(nwcUrl!);
    console.log(`\nwallet balance after: ${after ?? "?"} sats`);
    if (before != null && after != null) console.log(`spent: ${before - after} sats`);
  } finally {
    await proxy.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("E2E FAILED:", e);
    process.exit(1);
  });
