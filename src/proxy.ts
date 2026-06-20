/**
 * Local L402-paying proxy.
 *
 * Pi's provider machinery makes a plain OpenAI-style HTTP call and cannot run a
 * 402 -> pay -> retry loop itself, so the provider points at this loopback server.
 * Each request is sent either directly to the upstream (when it's L402-native) or
 * through the l402.space gateway (when it isn't) — see requestUrl() — then:
 *   1. forward it to the gateway,
 *   2. if the gateway answers 402, parse the L402 challenge, pay the invoice over
 *      NWC to get a preimage, and replay with
 *      `Authorization: L402 <macaroon>:<preimage>`,
 *   3. stream whatever we get back (works for both JSON and SSE streaming).
 *
 * Pi calls `/v1/<suffix>` (e.g. `/v1/chat/completions`); we strip the `/v1` and
 * map `<suffix>` onto the upstream API root before wrapping for the gateway. The
 * body and response are passed through untouched — pi already sends OpenAI-
 * compatible requests.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseChallenge, authHeader, invoiceSats } from "./l402.js";
import { payInvoice } from "./nwc.js";
import { requestUrl } from "./config.js";

export interface ProxyDeps {
  /** Current config, read per-request so /402-setup can swap it without a restart. */
  getConfig: () => { nwcUrl: string; upstream: string; useGateway: boolean };
  /** Optional progress hook (e.g. notify the user when a request is paid for). */
  onLog?: (msg: string) => void;
  /** Called once a payment has actually settled, with the amount paid in sats. */
  onPay?: (sats: number) => void;
}

export interface RunningProxy {
  server: Server;
  port: number;
  /** Base URL to hand to pi's registerProvider, e.g. http://127.0.0.1:PORT/v1 */
  baseUrl: string;
  close: () => Promise<void>;
}

// How many times to (re)pay a 402 before giving up — Lightning routing can flake.
const MAX_PAY_ATTEMPTS = 3;

// Headers we must not copy verbatim when forwarding in either direction.
const STRIP_REQUEST = new Set(["host", "authorization", "content-length", "connection"]);
const STRIP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

/** Map pi's incoming path (`/v1/chat/completions`) to the upstream suffix (`/chat/completions`). */
function upstreamSuffix(reqUrl: string): string {
  return reqUrl.startsWith("/v1") ? reqUrl.slice(3) || "/" : reqUrl;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function forwardRequestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null || STRIP_REQUEST.has(k.toLowerCase())) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  return headers;
}

async function pipeResponse(upstream: Response, res: ServerResponse, signal: AbortSignal): Promise<void> {
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE.has(key.toLowerCase())) headers[key] = value;
  });
  res.writeHead(upstream.status, headers);
  if (!upstream.body) {
    res.end();
    return;
  }
  // Await the full stream so the caller stays alive (and the disconnect listener
  // stays registered) for the whole response. If the client disconnects, the
  // signal aborts the pipe AND the upstream connection.
  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  try {
    await pipeline(source, res, { signal });
  } catch (err) {
    source.destroy();
    if (signal.aborted || (err as { code?: string })?.code === "ERR_STREAM_PREMATURE_CLOSE") return;
    throw err;
  }
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    try {
      res.end();
    } catch {
      /* socket already gone */
    }
    return;
  }
  try {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message, type: "pi_402_error" } }));
  } catch {
    /* socket already gone */
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: ProxyDeps): Promise<void> {
  // Cancel all proxy work if the client (pi) disconnects before we finish: abort
  // in-flight fetches, stop streaming, and — critically — never START a payment for
  // a request the user already cancelled.
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) ac.abort();
  };
  res.on("close", onClose);
  const { signal } = ac;

  try {
    const { nwcUrl, upstream, useGateway } = deps.getConfig();
    const url = requestUrl(upstream, useGateway, upstreamSuffix(req.url ?? "/"));
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
    const headers = forwardRequestHeaders(req);

    // First attempt — no payment.
    const first = await fetch(url, { method, headers, body, signal });

    if (process.env.PI_402_DEBUG) {
      console.error(`[pi-402] ${method} ${req.url} -> ${first.status} (${url})`);
      if (first.status !== 402) {
        console.error(`[pi-402] resp body: ${(await first.clone().text()).slice(0, 600)}`);
      }
    }
    if (first.status !== 402) {
      await pipeResponse(first, res, signal);
      return;
    }

    // Payment required: pay-and-replay, retrying with a fresh invoice on payment
    // failure. Lightning routing (e.g. RouteNotFound) can flake per-invoice, and a
    // failed payment never settles, so re-requesting a fresh challenge and paying
    // again is safe (no double-spend).
    let challengeRes: Response = first;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_PAY_ATTEMPTS; attempt++) {
      if (challengeRes.status !== 402) {
        // The endpoint stopped asking for payment (became free or errored) — relay it.
        await pipeResponse(challengeRes, res, signal);
        return;
      }
      const challenge = await parseChallenge(challengeRes);
      await challengeRes.arrayBuffer().catch(() => undefined); // drain
      signal.throwIfAborted(); // do NOT spend money on a request the client cancelled
      const sats = invoiceSats(challenge.invoice) ?? challenge.priceSats;
      deps.onLog?.(`L402: paying ${sats ?? "?"} sats for ${req.url}`);
      try {
        const preimage = await payInvoice(nwcUrl, challenge.invoice);
        // Payment settled (we have a preimage) — record the real spend. This is a pure
        // side-effect: a throw here must NEVER reach the catch below, or a successful
        // payment would be retried and double-spent.
        if (typeof sats === "number" && Number.isFinite(sats)) {
          try {
            deps.onPay?.(sats);
          } catch {
            /* reporting failure must not affect the (already settled) payment */
          }
        }
        signal.throwIfAborted(); // cancelled while paying — don't bother replaying
        const paidHeaders = new Headers(headers);
        paidHeaders.set("authorization", authHeader(challenge.macaroon, preimage));
        const paid = await fetch(url, { method, headers: paidHeaders, body, signal });
        await pipeResponse(paid, res, signal);
        return;
      } catch (err) {
        if (signal.aborted) throw err; // cancelled — stop, never pay again
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt >= MAX_PAY_ATTEMPTS) break;
        deps.onLog?.(`payment attempt ${attempt} failed (${msg}); retrying with a fresh invoice`);
        challengeRes = await fetch(url, { method, headers, body, signal }); // fresh challenge
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  } finally {
    res.off("close", onClose);
  }
}

/** Start the proxy on an ephemeral loopback port. */
export function startProxy(deps: ProxyDeps): Promise<RunningProxy> {
  const server = createServer((req, res) => {
    handle(req, res, deps).catch((err) => {
      // Client cancelled (disconnect / AbortController) — expected, nothing to report.
      if ((err as { name?: string })?.name === "AbortError" || res.writableEnded || res.destroyed) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      deps.onLog?.(`pi-402 proxy error: ${msg}`);
      sendError(res, 502, msg);
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr == null || typeof addr === "string") {
        reject(new Error("proxy failed to bind to a port"));
        return;
      }
      const port = addr.port;
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
