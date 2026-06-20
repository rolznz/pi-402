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
