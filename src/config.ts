/**
 * Persistent config for pi-402, stored at ~/.pi/agent/pi-402.json (0600).
 *
 * Architecture: all paid requests go through the **l402.space** gateway (hardcoded).
 * The extension always pays the gateway over Lightning/L402; the gateway settles the
 * upstream provider over whatever 402 rail it speaks (L402, x402, MPP). This lets us
 * reach any 402-capable OpenAI-compatible provider with a Lightning wallet. The
 * upstream defaults to **blockrun.ai** but is configurable.
 *
 * The NWC connection secret can SPEND, so the file is written owner-only and never
 * logged. Spending limits belong on the NWC connection itself, not here.
 *
 * Env overrides (for tests): PI_402_NWC_URL, PI_402_UPSTREAM, PI_402_CONFIG.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The L402 gateway non-L402 requests are routed through. */
export const GATEWAY = "https://l402.space";

/** Known providers offered as picks in /402-setup (first is the default). */
export const KNOWN_PROVIDERS: { label: string; upstream: string }[] = [
  { label: "blockrun.ai", upstream: "https://blockrun.ai/api/v1" },
  { label: "tx402.ai", upstream: "https://tx402.ai/v1" },
];

/** Default upstream OpenAI-compatible base (blockrun's API root, sans trailing slash). */
export const DEFAULT_UPSTREAM = KNOWN_PROVIDERS[0].upstream;

export interface Pi402Config {
  /** NWC connection string (nostr+walletconnect://...). Secret — never log. */
  nwcUrl: string;
  /** Upstream OpenAI-compatible API base, e.g. https://blockrun.ai/api/v1 (no trailing slash). */
  upstream: string;
  /**
   * Route requests through the l402.space gateway. true when the upstream is NOT
   * L402-native (e.g. it settles in x402/USDC) so the gateway bridges to Lightning;
   * false when the upstream issues L402 invoices itself and we can pay it directly.
   * Determined by probing the upstream during /402-setup.
   */
  useGateway: boolean;
}

function envBool(v: string | undefined): boolean | undefined {
  if (v == null) return undefined;
  return /^(1|true|yes|on)$/i.test(v);
}

function configPath(): string {
  return process.env.PI_402_CONFIG ?? join(homedir(), ".pi", "agent", "pi-402.json");
}

/** Drop a trailing slash so we can append `/chat/completions` etc. cleanly. */
export function normalizeUpstream(base: string): string {
  const b = base.trim().replace(/\/+$/, "");
  // Be forgiving about a missing scheme (e.g. "host/v1" -> "https://host/v1").
  // The path is the user's responsibility — see /402-setup's custom-URL prompt.
  if (b && !/^https?:\/\//i.test(b)) return `https://${b}`;
  return b;
}

/** Load config, layering env-var overrides on top of the on-disk file. */
export function loadConfig(): Pi402Config | null {
  let fromFile: Partial<Pi402Config> = {};
  const path = configPath();
  if (existsSync(path)) {
    try {
      fromFile = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      // Corrupt file — treat as absent rather than crashing the session.
    }
  }
  const nwcUrl = process.env.PI_402_NWC_URL ?? fromFile.nwcUrl;
  if (!nwcUrl) return null;
  return {
    nwcUrl,
    upstream: normalizeUpstream(process.env.PI_402_UPSTREAM ?? fromFile.upstream ?? DEFAULT_UPSTREAM),
    useGateway: envBool(process.env.PI_402_USE_GATEWAY) ?? fromFile.useGateway ?? true,
  };
}

/** Persist config to disk with owner-only permissions. */
export function saveConfig(cfg: Pi402Config): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ ...cfg, upstream: normalizeUpstream(cfg.upstream) }, null, 2),
    { mode: 0o600 },
  );
  chmodSync(path, 0o600); // ensure perms even if the file pre-existed
}

/**
 * Build the gateway-wrapped, payable URL for an upstream request path.
 * `path` is the OpenAI-style suffix starting at the API root, e.g. "/chat/completions".
 *   wrap("https://blockrun.ai/api/v1", "/chat/completions")
 *     -> "https://l402.space/https%3A%2F%2Fblockrun.ai%2Fapi%2Fv1%2Fchat%2Fcompletions"
 */
export function gatewayUrl(upstream: string, path: string): string {
  const full = normalizeUpstream(upstream) + (path.startsWith("/") ? path : `/${path}`);
  return `${GATEWAY}/${encodeURIComponent(full)}`;
}

/**
 * The URL to actually fetch for an upstream request path. When `useGateway` is true
 * (upstream is not L402-native) it's wrapped for l402.space; otherwise we hit the
 * upstream directly and pay its own L402 invoice.
 */
export function requestUrl(upstream: string, useGateway: boolean, path: string): string {
  if (useGateway) return gatewayUrl(upstream, path);
  return normalizeUpstream(upstream) + (path.startsWith("/") ? path : `/${path}`);
}
