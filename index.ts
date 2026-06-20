/**
 * pi-402 — pay-per-request access, from inside pi, to OpenAI-compatible inference
 * providers that support a 402 payment protocol (L402, x402, MPP), settled over a
 * Nostr Wallet Connect Lightning wallet.
 *
 * Routing is chosen per upstream:
 *   - If the upstream is **L402-native** (it issues its own Lightning invoices), we
 *     pay it directly.
 *   - Otherwise (x402/USDC, MPP, …) we route through the **l402.space** gateway,
 *     which bridges the upstream's rail to a Lightning/L402 invoice we can pay.
 * /402-setup probes the upstream once to decide. The upstream defaults to
 * **blockrun.ai** and is configurable.
 *
 * How it fits together:
 *   - A loopback proxy (src/proxy.ts) does the L402 402->pay->retry dance, paying
 *     with the configured NWC wallet, sending requests either direct or via gateway.
 *   - We register an OpenAI-completions provider whose baseUrl points at that proxy,
 *     so the models show up natively in `/model`.
 *   - `/402-setup` collects the NWC secret + provider, validates, detects the routing,
 *     loads the catalog, and lets you pick a default model.
 *
 * Spending limits are delegated to the NWC connection itself — we auto-pay invoices.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  loadConfig,
  saveConfig,
  normalizeUpstream,
  GATEWAY,
  KNOWN_PROVIDERS,
  type Pi402Config,
} from "./src/config.js";
import { startProxy, type RunningProxy } from "./src/proxy.js";
import { fetchModels, toProviderModels, cheapestModelId, type RawModel } from "./src/models.js";
import { detectL402Native } from "./src/detect.js";
import { validate, balanceSats, budgetInfo, closeNwc } from "./src/nwc.js";
import { getFiatBtcRate } from "@getalby/lightning-tools";

const PROVIDER_ID = "l402";

type Notify = (message: string, type?: "info" | "warning" | "error") => void;

/** Host shown in UI, e.g. "blockrun.ai". */
function upstreamHost(upstream: string): string {
  try {
    return new URL(upstream).host;
  } catch {
    return upstream;
  }
}

export default async function (pi: ExtensionAPI): Promise<void> {
  let config: Pi402Config | null = loadConfig();
  let proxy: RunningProxy | undefined;

  // The proxy emits payment progress ("L402: paying N sats …") from any request, not
  // just during /402-setup. We capture a notify fn from the live session/command ctx so
  // those lines surface on every query, not only the session where setup ran.
  let notify: Notify | undefined;

  // Total sats actually paid this session (settled invoices), shown by /402-status.
  let sessionSats = 0;
  // Sats paid for the in-flight request, not yet attributed to an assistant message.
  let pendingSats = 0;
  // USD value of one satoshi, fetched once per session so we can express the real
  // Lightning spend in pi's built-in (USD) footer cost. null until loaded / on failure.
  let usdPerSat: number | null = null;
  async function loadFiatRate(): Promise<void> {
    if (usdPerSat != null) return; // once per session
    try {
      usdPerSat = await getFiatBtcRate("usd"); // USD per sat (rate_float / 1e8)
    } catch {
      usdPerSat = null; // can't price it — leave pi's own token estimate untouched
    }
  }

  /** Bring the proxy + provider up for the current config; returns the models. */
  async function activate(preloaded?: RawModel[]) {
    if (!config) throw new Error("pi-402 is not configured — run /402-setup");
    if (!proxy) {
      proxy = await startProxy({
        getConfig: () => ({
          nwcUrl: config!.nwcUrl,
          upstream: config!.upstream,
          useGateway: config!.useGateway,
        }),
        onLog: (m) => notify?.(m, "info"),
        onPay: (sats) => {
          sessionSats += sats;
          pendingSats += sats;
        },
      });
    }
    const models = toProviderModels(preloaded ?? (await fetchModels(config.upstream)));
    pi.registerProvider(PROVIDER_ID, {
      name: `l402 (→ ${upstreamHost(config.upstream)})`,
      baseUrl: proxy.baseUrl,
      apiKey: "pi-402", // placeholder; real per-request auth is injected by the proxy
      api: "openai-completions",
      authHeader: false,
      models,
    });
    if (process.env.PI_402_DEBUG) {
      console.error(
        `[pi-402] activated: proxy ${proxy.baseUrl}, ${models.length} models, upstream ${config.upstream}, ` +
          `routing ${config.useGateway ? `gateway(${GATEWAY})` : "direct"}`,
      );
    }
    return models;
  }

  /**
   * Prompt for an inference provider — a known pick or a custom full URL.
   * Returns the normalized upstream (and whether it was custom, for error hints),
   * or null if the user cancelled.
   */
  async function promptProvider(
    ctx: ExtensionCommandContext,
  ): Promise<{ upstream: string; isCustom: boolean } | null> {
    const CUSTOM = "Custom — enter full URL…";
    const knownOptions = KNOWN_PROVIDERS.map((p) => `${p.label}  (${p.upstream})`);
    const pick = await ctx.ui.select("Inference provider", [...knownOptions, CUSTOM]);
    if (!pick) return null;
    if (pick === CUSTOM) {
      const entered = (
        await ctx.ui.input(
          "Full provider API base URL — include https:// AND the API path, e.g. https://host/v1",
          "https://…/v1",
        )
      )?.trim();
      if (!entered) return null;
      return { upstream: normalizeUpstream(entered), isCustom: true };
    }
    return {
      upstream: normalizeUpstream(KNOWN_PROVIDERS[knownOptions.indexOf(pick)].upstream),
      isCustom: false,
    };
  }

  /**
   * Switch to `upstream`: load its catalog, probe its payment routing, persist the
   * config (reusing the given NWC secret), and re-activate the provider. Returns
   * true on success. Shared by /402-setup and /402-provider.
   */
  async function applyProvider(
    ctx: ExtensionCommandContext,
    secret: string,
    upstream: string,
    isCustom: boolean,
  ): Promise<boolean> {
    const host = upstreamHost(upstream);

    ctx.ui.notify(`Loading models from ${host}…`, "info");
    let raw: RawModel[];
    try {
      raw = await fetchModels(upstream);
    } catch (e) {
      const hint = isCustom
        ? " — make sure you entered the FULL base URL including the API path (e.g. https://host/v1)"
        : "";
      ctx.ui.notify(
        `Failed to load models from ${upstream}: ${e instanceof Error ? e.message : e}${hint}`,
        "error",
      );
      return false;
    }

    // Probe (unpaid) to decide routing: pay the provider directly if it's
    // L402-native, otherwise bridge its rail through the gateway.
    ctx.ui.notify(`Checking how ${host} accepts payment…`, "info");
    const native = await detectL402Native(upstream, cheapestModelId(raw));
    const useGateway = !native;

    config = { nwcUrl: secret, upstream, useGateway };
    saveConfig(config);
    ctx.ui.notify(
      native
        ? `${host} is L402-native — paying it directly.`
        : `${host} is not L402-native — routing through ${GATEWAY}.`,
      "info",
    );

    // The running proxy reads config via its getConfig closure, so switching the
    // upstream here takes effect immediately; activate() just refreshes the model list.
    const models = await activate(raw);
    ctx.ui.notify(
      `pi-402 ready — ${models.length} models from ${host}. ` +
        `Run /model and choose a "${PROVIDER_ID}" model to start.`,
      "info",
    );
    return true;
  }

  // Capture a notify fn as soon as a session is live so proxy logs are visible even
  // when /402-setup wasn't run this session. Also fetch the BTC/USD rate once, so we
  // can express real sats spent in pi's built-in USD footer cost.
  pi.on("session_start", (_event, ctx) => {
    notify = (m, t) => ctx.ui.notify(m, t);
    void loadFiatRate();
  });

  // pi's footer "cost" sums each assistant message's usage.cost (a USD token×price
  // estimate it computes itself). We can't set that total directly, but message_end
  // lets us replace the finalized message — so we overwrite its cost with what we
  // ACTUALLY paid in Lightning for that request (sats → USD via the session rate).
  pi.on("message_end", (event) => {
    const msg = event.message;
    if (msg.role !== "assistant" || pendingSats <= 0 || usdPerSat == null) return;
    const usd = pendingSats * usdPerSat;
    pendingSats = 0;
    msg.usage.cost = { input: 0, output: usd, cacheRead: 0, cacheWrite: 0, total: usd };
    return { message: msg };
  });

  // If already configured, activate on load so `/model` lists the models.
  if (config) {
    try {
      await activate();
    } catch {
      // Surface via /402-status instead of crashing the session.
    }
  }

  pi.registerCommand("402-setup", {
    description: "Connect an NWC wallet, choose a provider, and pick a model",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      notify = (m, t) => ctx.ui.notify(m, t);

      const secret = (
        await ctx.ui.input("Paste your NWC connection secret", "nostr+walletconnect://...")
      )?.trim();
      if (!secret) {
        ctx.ui.notify("pi-402 setup cancelled", "info");
        return;
      }
      if (!secret.startsWith("nostr+walletconnect://")) {
        ctx.ui.notify("That does not look like an NWC connection string", "error");
        return;
      }

      ctx.ui.notify("Connecting to wallet…", "info");
      const err = await validate(secret);
      if (err) {
        ctx.ui.notify(`NWC connection failed: ${err}`, "error");
        return;
      }
      const [bal, budget] = await Promise.all([balanceSats(secret), budgetInfo(secret)]);
      const budgetNote = budget
        ? ` Budget: ${budget.remainingSats}/${budget.totalSats} sats` +
          `${budget.renewalPeriod !== "never" ? `/${budget.renewalPeriod}` : ""} left.`
        : "";
      ctx.ui.notify(`Wallet connected — ${bal ?? "?"} sats.${budgetNote}`, "info");

      // Pick a known provider, or enter a custom full URL.
      const picked = await promptProvider(ctx);
      if (!picked) {
        ctx.ui.notify("pi-402 setup cancelled", "info");
        return;
      }

      await applyProvider(ctx, secret, picked.upstream, picked.isCustom);
    },
  });

  pi.registerCommand("402-provider", {
    description: "Switch the inference provider (keeps your wallet) and reload models",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      notify = (m, t) => ctx.ui.notify(m, t);
      if (!config) {
        ctx.ui.notify("pi-402 not configured — run /402-setup first", "warning");
        return;
      }
      const current = upstreamHost(config.upstream);
      const picked = await promptProvider(ctx);
      if (!picked) {
        ctx.ui.notify(`Provider unchanged — still ${current}`, "info");
        return;
      }
      await applyProvider(ctx, config.nwcUrl, picked.upstream, picked.isCustom);
    },
  });

  pi.registerCommand("402-status", {
    description: "Show pi-402 wallet balance, provider, routing, and proxy status",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      notify = (m, t) => ctx.ui.notify(m, t);
      if (!config) {
        ctx.ui.notify("pi-402 not configured — run /402-setup", "warning");
        return;
      }
      const [bal, budget] = await Promise.all([
        balanceSats(config.nwcUrl),
        budgetInfo(config.nwcUrl),
      ]);
      const lines = [
        `provider: ${config.upstream}`,
        `routing:  ${config.useGateway ? `via gateway (${GATEWAY})` : "direct (provider is L402-native)"}`,
        `wallet:   ${bal != null ? `${bal} sats` : "unreachable"}`,
      ];
      // Only show a budget line when the NWC connection actually has one.
      if (budget) {
        const period = budget.renewalPeriod !== "never" ? `/${budget.renewalPeriod}` : "";
        lines.push(
          `budget:   ${budget.remainingSats} sats left of ${budget.totalSats}${period} ` +
            `(${budget.usedSats} used)`,
        );
      }
      lines.push(
        `spent:    ${sessionSats} sats this session`,
        `model:    ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(run /model)"}`,
        `proxy:    ${proxy ? proxy.baseUrl : "not running"}`,
      );
      ctx.ui.notify(`pi-402 status\n${lines.join("\n")}`, "info");
    },
  });

  pi.on("session_shutdown", async () => {
    await proxy?.close();
    closeNwc();
  });
}
