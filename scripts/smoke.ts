/**
 * Drives the extension the way pi would, without a real pi runtime:
 *   1. import the default export and call it with a mocked ExtensionAPI
 *   2. run the /402-setup handler with the test NWC secret + a model pick
 *   3. POST a chat completion to the provider baseUrl pi registered, to prove
 *      the registered path pays via NWC and returns 200
 *
 * Run with: tsx --env-file=.env.test scripts/smoke.ts
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

// Simulate a fresh install: route config to a temp file and hide the env NWC
// from loadConfig (we feed it through the mocked /402-setup prompt instead).
const secret = process.env.PI_402_NWC_URL!;
if (!secret) throw new Error("set PI_402_NWC_URL via --env-file=.env.test");
delete process.env.PI_402_NWC_URL;
process.env.PI_402_CONFIG = join(tmpdir(), `pi-402-smoke-${process.pid}.json`);

const ext = (await import("../index.js")).default;

// ---- minimal mocks of the pi ExtensionAPI / command context ----
const commands = new Map<string, any>();
let registeredProvider: any;

const inputs = [secret]; // /402-setup inputs: NWC secret (provider is a select)
const ui = {
  input: async (title: string) => {
    console.log(`[ui.input] ${title}`);
    return inputs.shift();
  },
  select: async (title: string, options: string[]) => {
    console.log(`[ui.select] ${title} (${options.length} options)`);
    return options[0]; // provider select -> first known provider (blockrun)
  },
  confirm: async () => true,
  notify: (m: string, t = "info") => console.log(`[notify:${t}] ${m}`),
};

const pi: any = {
  registerCommand: (name: string, opts: any) => commands.set(name, opts),
  registerProvider: (name: string, config: any) => {
    registeredProvider = { name, config };
    console.log(`[registerProvider] ${name} baseUrl=${config.baseUrl} models=${config.models.length}`);
  },
  setModel: async () => true,
  on: () => {},
};

const ctx: any = {
  ui,
  modelRegistry: {
    // pi would return the real Model; we echo a minimal stand-in
    find: (provider: string, id: string) => ({ provider, id }),
  },
};

await ext(pi);
console.log("commands registered:", [...commands.keys()].join(", "));

await commands.get("402-setup").handler("", ctx);

if (!registeredProvider) throw new Error("no provider registered");

// Setup no longer picks a model (users run /model). Pick one from the registered
// catalog ourselves — a cheap, reliable one — to drive the test request.
const catalog = registeredProvider.config.models as { id: string }[];
const model =
  catalog.find((m) => m.id === "openai/gpt-4o-mini")?.id ??
  catalog.find((m) => /mini|nano|flash/.test(m.id))?.id ??
  catalog[0].id;
console.log(`test model: ${model}`);

// Now hit the provider baseUrl exactly like pi's openai-completions client would.
const url = `${registeredProvider.config.baseUrl}/chat/completions`;
const res = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer pi-402" },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: "Reply with exactly: ok" }],
    max_tokens: 16,
  }),
});
const json = (await res.json()) as any;
console.log(`\nprovider call: ${res.status}`);
console.log(`assistant: ${JSON.stringify(json?.choices?.[0]?.message?.content)}`);

if (res.status !== 200) {
  console.error("SMOKE FAILED:", JSON.stringify(json).slice(0, 400));
  process.exit(1);
}
console.log("\nSMOKE PASSED ✅");
process.exit(0);
