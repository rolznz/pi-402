/**
 * Thin wrapper over a Nostr Wallet Connect client used to pay L402 invoices.
 *
 * The client is keyed by connection string so that /402-setup can swap wallets
 * at runtime without leaking a stale connection. We never log the URL or secret.
 */
import { NWCClient } from "@getalby/sdk/nwc";

let cached: { url: string; client: NWCClient } | undefined;

function getClient(nwcUrl: string): NWCClient {
  if (cached?.url !== nwcUrl) {
    cached?.client.close();
    cached = { url: nwcUrl, client: new NWCClient({ nostrWalletConnectUrl: nwcUrl }) };
  }
  return cached.client;
}

/** Pay a BOLT-11 invoice and return the preimage (the L402 proof of payment). */
export async function payInvoice(nwcUrl: string, invoice: string): Promise<string> {
  const res = await getClient(nwcUrl).payInvoice({ invoice });
  if (!res?.preimage) throw new Error("NWC wallet returned no preimage");
  return res.preimage;
}

/** Spendable balance in sats (NIP-47 reports millisats). null if unreadable. */
export async function balanceSats(nwcUrl: string): Promise<number | null> {
  try {
    const res = (await getClient(nwcUrl).getBalance()) as { balance?: number };
    const msat = Number(res?.balance);
    return Number.isFinite(msat) ? Math.floor(msat / 1000) : null;
  } catch {
    return null;
  }
}

export interface NwcBudget {
  /** Spending cap for the current period, in sats. */
  totalSats: number;
  /** Already spent this period, in sats. */
  usedSats: number;
  /** Remaining this period, in sats. */
  remainingSats: number;
  /** How the cap resets: "daily" | "weekly" | "monthly" | "yearly" | "never". */
  renewalPeriod: string;
  /** Unix seconds when the budget next resets, if the wallet reports it. */
  renewsAt?: number;
}

/**
 * Read the NWC connection's spending budget, if it has one. Returns null when the
 * connection has no budget set, or when the wallet doesn't support `get_budget`
 * (the method is optional in NIP-47). NIP-47 reports amounts in millisats.
 */
export async function budgetInfo(nwcUrl: string): Promise<NwcBudget | null> {
  try {
    const res = (await getClient(nwcUrl).getBudget()) as {
      total_budget?: number;
      used_budget?: number;
      renewal_period?: string;
      renews_at?: number;
    };
    // A connection with no budget answers with an empty object.
    if (!res || typeof res.total_budget !== "number") return null;
    const totalSats = Math.floor(res.total_budget / 1000);
    const usedSats = Math.floor(Number(res.used_budget ?? 0) / 1000);
    return {
      totalSats,
      usedSats,
      remainingSats: Math.max(0, totalSats - usedSats),
      renewalPeriod: res.renewal_period ?? "never",
      renewsAt: typeof res.renews_at === "number" ? res.renews_at : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Validate a connection string by opening it and reading wallet info. Returns an
 * error message on failure (so /402-setup can show it), or null on success.
 */
export async function validate(nwcUrl: string): Promise<string | null> {
  try {
    await getClient(nwcUrl).getInfo();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function closeNwc(): void {
  cached?.client.close();
  cached = undefined;
}
