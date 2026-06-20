/**
 * Fetch the upstream model catalog and map it to pi's provider-model shape.
 * `/models` is free (no payment), so we GET it directly from the upstream — no
 * gateway, no invoice.
 *
 * blockrun.ai model entries look like:
 *   { id: "openai/gpt-4o-mini", name, description, context_window, max_output,
 *     categories: ["chat","reasoning","coding","vision"], billing_mode,
 *     pricing: { input, output } }   // USD per 1M tokens
 */
import { normalizeUpstream } from "./config.js";

// Tolerates both common OpenAI-compatible catalog shapes:
//  - blockrun-style: context_window, max_output, categories, pricing.{input,output}
//  - openrouter/tx402-style: contextWindow, maxOutputTokens, pricing.{inputPerMillion,outputPerMillion}
// Prices are USD per 1,000,000 tokens in both.
export interface RawModel {
  id: string;
  name?: string;
  context_window?: number;
  contextWindow?: number;
  max_output?: number;
  maxOutputTokens?: number | null;
  categories?: string[];
  pricing?: {
    input?: number;
    output?: number;
    inputPerMillion?: number;
    outputPerMillion?: number;
  };
}

function ctxWindow(m: RawModel): number {
  return m.context_window ?? m.contextWindow ?? 128_000;
}
function pricePerMillion(m: RawModel): { input: number; output: number } {
  return {
    input: m.pricing?.input ?? m.pricing?.inputPerMillion ?? 0,
    output: m.pricing?.output ?? m.pricing?.outputPerMillion ?? 0,
  };
}

/** A pi provider model descriptor (subset used by registerProvider). */
export interface ProviderModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
}

export async function fetchModels(upstream: string): Promise<RawModel[]> {
  const res = await fetch(`${normalizeUpstream(upstream)}/models`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`GET /models failed: ${res.status} ${res.statusText}`);
  const json = (await res.json()) as { data?: RawModel[] } | RawModel[];
  const data = Array.isArray(json) ? json : json.data;
  if (!data?.length) throw new Error("no models returned from /models");
  return data;
}

/** Only models that can serve /chat/completions (skip image/audio/video/embeddings). */
function isChat(m: RawModel): boolean {
  return !m.categories || m.categories.includes("chat");
}

export function toProviderModels(raw: RawModel[]): ProviderModel[] {
  return raw.filter(isChat).map((m) => {
    const ctx = ctxWindow(m);
    const cats = m.categories ?? [];
    const price = pricePerMillion(m); // USD per 1M tokens
    return {
      id: m.id,
      name: m.name ?? m.id,
      reasoning: cats.includes("reasoning"),
      input: cats.includes("vision") ? ["text", "image"] : ["text"],
      cost: {
        input: price.input / 1e6, // pi tracks per-token cost
        output: price.output / 1e6,
        cacheRead: 0,
        cacheWrite: 0,
      },
      contextWindow: ctx,
      maxTokens: Math.min(m.max_output ?? m.maxOutputTokens ?? 8192, ctx),
    };
  });
}

/**
 * The cheapest chat model to drive a tiny test completion: lowest output price,
 * tie-broken by input price. Used by the e2e harness so test payments stay small.
 */
export function cheapestModelId(raw: RawModel[]): string {
  const chat = raw.filter(isChat);
  const pool = chat.length ? chat : raw;
  const score = (m: RawModel) => {
    const p = pricePerMillion(m);
    return p.output * 1e6 + p.input;
  };
  return [...pool].sort((a, b) => score(a) - score(b))[0].id;
}
