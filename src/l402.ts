/**
 * L402 challenge parsing for the client side.
 *
 * An L402 402 carries the challenge in the WWW-Authenticate header:
 *   WWW-Authenticate: L402 macaroon="AgEL...", invoice="lnbc..."
 * Some servers also repeat it (and a sats `price`) in a JSON body:
 *   { "error": "Payment Required", "price": 21, "invoice": "lnbc...", "macaroon": "AgEL..." }
 * We prefer the header (spec-canonical) and fall back to the body.
 *
 * The retry credential is `Authorization: L402 <macaroon>:<preimage>`.
 */
import { Invoice } from "@getalby/lightning-tools";
export interface L402Challenge {
  macaroon: string;
  invoice: string;
  /** Price in sats, when the server advertises it in the body. */
  priceSats?: number;
}

/** Pull `key="value"` (or bare `key=value`) for a given key from a header string. */
function param(header: string, key: string): string | undefined {
  const m = header.match(new RegExp(`${key}\\s*=\\s*"([^"]*)"`, "i")) ??
    header.match(new RegExp(`${key}\\s*=\\s*([^,\\s]+)`, "i"));
  return m?.[1];
}

/** Parse an L402 (or legacy LSAT) challenge from a 402 response. */
export async function parseChallenge(res: Response): Promise<L402Challenge> {
  const header = res.headers.get("www-authenticate") ?? "";
  let macaroon = param(header, "macaroon") ?? param(header, "token");
  let invoice = param(header, "invoice");
  let priceSats: number | undefined;

  // Body fallback (and price extraction). Read defensively; some servers send no body.
  try {
    const body = (await res.clone().json()) as Record<string, unknown>;
    macaroon ??= typeof body.macaroon === "string" ? body.macaroon : undefined;
    invoice ??= typeof body.invoice === "string" ? body.invoice : undefined;
    if (typeof body.price === "number") priceSats = body.price;
  } catch {
    // no/invalid JSON body — header is authoritative
  }

  if (!macaroon || !invoice) {
    throw new Error("402 response had no parsable L402 macaroon/invoice");
  }
  return { macaroon, invoice, priceSats };
}

/** Build the L402 Authorization header value from a macaroon + preimage. */
export function authHeader(macaroon: string, preimage: string): string {
  return `L402 ${macaroon}:${preimage}`;
}

/** The amount (sats) encoded in a BOLT-11 invoice — the real amount we'll pay. */
export function invoiceSats(bolt11: string): number | null {
  try {
    const sats = new Invoice({ pr: bolt11 }).satoshi;
    return Number.isFinite(sats) ? sats : null;
  } catch {
    return null;
  }
}
