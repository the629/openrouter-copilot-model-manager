import type { ProcessedModel } from '../types/models';

/** The pricing block `ProcessedModel` carries; named here so the override is type-checked. */
type ProcessedPricing = NonNullable<ProcessedModel['pricing']>;

/**
 * ZDR endpoint pricing.
 *
 * Why this exists: `/api/v1/models` quotes the model's *headline* price. On a zero-data-retention
 * key, requests are only ever served by ZDR-eligible endpoints, and those are frequently cheaper -
 * measured against this house's key on 2026-12-13, `amazon/ergo-1.0` is 1.00/3.00 at the headline and
 * 0.80/2.40 from its ZDR endpoints, and `google/gemini-3.7-flash` is 0.75/3.75 against 0.375/1.875.
 * The picker showing the headline price therefore overstates what this key pays, on most rows.
 *
 * `/api/v1/endpoints/zdr` is public (no key) and carries per-endpoint pricing. The rule is the same
 * one the homebase dashboard uses: take the endpoint with the lowest PROMPT price and carry that
 * endpoint's completion price with it. Quoting the cheapest prompt beside the cheapest completion
 * would describe a pair no single endpoint offers, which is a number a reader could plan against and
 * never be billed at.
 */

/** Shape of one row from `/api/v1/endpoints/zdr`, only the fields used here. */
export interface ZdrEndpointRow {
  model_id?: string;
  pricing?: {
    prompt?: string;
    completion?: string;
  };
  provider_name?: string;
}

export interface ZdrPrices {
  /** model id -> [usd per million prompt, usd per million completion] */
  byId: Map<string, [number, number]>;
  /** Endpoint rows seen, whether or not they produced a price. For the log line. */
  rows: number;
}

/**
 * Build the per-model ZDR price map.
 *
 * `-1` is not a price: router pseudo-models report it to mean "depends on the route", and multiplying
 * it through would sort first in a cheapest-first list and render as a negative dollar figure. Any
 * row whose price is not finite and non-negative is skipped rather than clamped, so an unknown price
 * stays unknown instead of becoming free.
 */
export function buildZdrPrices(rows: ZdrEndpointRow[]): ZdrPrices {
  const byId = new Map<string, [number, number]>();
  let seen = 0;
  // Six decimals of a per-million price is finer than any real rate, and it keeps 0.8 from arriving
  // as 0.7999999999999999 through the per-token -> per-million multiply.
  const round = (v: number): number => Math.round(v * 1e6) / 1e6;

  for (const row of rows) {
    // A null entry in the array is not hypothetical: JSON arrays can carry one, and this parser is
    // called from provideLanguageModelChatInformation, where an exception blanks the whole picker.
    // Guarding here rather than relying on the caller's catch keeps the function total.
    if (!row || typeof row !== 'object') continue;
    const id = row.model_id;
    if (!id) continue;
    seen += 1;

    const prompt = Number.parseFloat(row.pricing?.prompt ?? '');
    const completion = Number.parseFloat(row.pricing?.completion ?? '');
    if (!Number.isFinite(prompt) || !Number.isFinite(completion)) continue;
    if (prompt < 0 || completion < 0) continue;

    // Compare in the SAME units the map stores. Comparing a per-token prompt against a stored
    // per-million one makes every later row win, because 1e-6 < 0.5 - a bug the tests caught.
    const promptPerM = round(prompt * 1_000_000);
    const completionPerM = round(completion * 1_000_000);

    const current = byId.get(id);
    // On an equal prompt price the cheaper completion wins. Strict `<` alone keeps whichever row
    // the feed listed first, and the feed does list such ties: measured 2026-12-13,
    // `google/gemma-3-4b-it` has 0.04/0.08 before 0.04/0.05 and `qwen/qwen3.8-27b` has 0.04/2.30
    // before 0.04/1.35, so first-seen would have quoted a dominated price for both.
    if (
      current === undefined ||
      promptPerM < current[0] ||
      (promptPerM === current[0] && completionPerM < current[1])
    ) {
      byId.set(id, [promptPerM, completionPerM]);
    }
  }

  return { byId, rows: seen };
}

/**
 * Apply the ZDR prices to a processed model list, returning a new list.
 *
 * A model with no ZDR price keeps its catalogue price: falling back is right, because the catalogue
 * figure is still a real quote for *some* endpoint, and dropping the price entirely would hide
 * information the user had before. Models that were repriced carry `zdr: true`, which `pickerLabel()`
 * turns into a marker so the reader can tell which basis the figure came from.
 */
export function applyZdrPrices<T extends { id: string; pricing?: ProcessedPricing; isFree?: boolean }>(
  models: T[],
  zdr: ZdrPrices
): Array<T & { zdr?: boolean }> {
  if (zdr.byId.size === 0) return models;

  return models.map((model) => {
    const pair = zdr.byId.get(model.id);
    if (!pair) return model;
    const [promptPerMillion, completionPerMillion] = pair;
    return {
      ...model,
      zdr: true,
      pricing: {
        ...(model.pricing ?? { promptPerMillion: 0, completionPerMillion: 0 }),
        promptPerMillion,
        completionPerMillion,
        // `tiered` is NOT cleared here. It comes from `pricing.overrides` on the MODEL - token
        // thresholds and UTC windows - so it describes the model, not the endpoint that quoted this
        // row. Measured 2026-12-13: 86 of the 466 catalogue models carry overrides, and 36 of those
        // 86 appear in the ZDR feed. `openai/gpt-6.3-astra` is one: 8/40 per million up to 272k
        // prompt tokens, 16/60 above it, with its cheapest ZDR row also 8/40. Clearing the marker
        // would advertise a flat price for a request that costs double on input.
      },
      // `isFree` was computed from the headline price by processModel(), so leaving it alone lets the
      // webview's "free only" filter disagree with the label the user is reading.
      isFree: promptPerMillion === 0 && completionPerMillion === 0,
    };
  });
}
