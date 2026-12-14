import type { ProcessedModel } from '../types/models';

/**
 * Price per million tokens, at a precision that never rounds a real price to $0.00.
 *
 * The panel already formats this way (`fmtPrice`), so the two surfaces agree. Two decimals would
 * render any model under $0.005/M as "$0.00", and a model that looks free is worse than no price.
 */
export function formatPricePerMillion(perMillion: number): string {
  if (!Number.isFinite(perMillion) || perMillion <= 0) {
    return '0.00';
  }
  return perMillion < 0.01 ? perMillion.toFixed(4) : perMillion.toFixed(2);
}

/**
 * Picker label = model name plus the catalogue price.
 *
 * `name` is the field VS Code renders in the picker row and the only extension-controlled text there
 * (plus `tooltip` and `detail`), so the price has to ride on it. Routing uses `id`, so this cannot
 * affect dispatch. Free and unpriced models get no suffix rather than "$0.00/$0.00", and a missing
 * `pricing` object must not throw - an exception inside provideLanguageModelChatInformation blanks
 * the entire model list.
 *
 * `±` means the headline price is not the only tier that applies: the model carries
 * `pricing.overrides`, which covers time windows and prompt-token thresholds alike. That is a
 * different question from `variablePricing` (a router whose price cannot be known), so the two
 * flags stay separate.
 */
export function pickerLabel(
  model: Pick<ProcessedModel, 'name'> & {
    pricing?: ProcessedModel['pricing'];
    zdr?: boolean;
  }
): string {
  const prompt = model.pricing?.promptPerMillion ?? 0;
  const completion = model.pricing?.completionPerMillion ?? 0;

  // The basis marker is decided before the free case. A model whose cheapest ZDR endpoint is free
  // still got that zero from the ZDR feed (12 of the 377 ZDR-priced models on 2026-12-13), and
  // unlabelled it is indistinguishable from a model with no price at all.
  const basis = model.zdr ? ' (ZDR)' : '';

  if (prompt <= 0 && completion <= 0) {
    return model.name + basis;
  }

  // A ZDR figure is a FLOOR, not the bill. Measured 2026-12-13: deepseek-v4.1-flash-1017 had 56 ZDR
  // endpoints whose prompt price spans 0.02 to 1.2 per million (60x), so the endpoint that actually
  // serves a request can cost far more than the cheapest one quoted here. Saying "ZDR" identifies
  // the basis; it must not imply a guarantee about the bill.
  const price = ` · $${formatPricePerMillion(prompt)}/$${formatPricePerMillion(completion)}`;
  return model.name + price + (model.pricing?.tiered ? '±' : '') + basis;
}

/** Hover text for the same row, so the price is still readable when the label truncates. */
export function formatPriceTooltip(
  pricing: ProcessedModel['pricing'] | undefined,
  zdr?: boolean
): string {
  const prompt = pricing?.promptPerMillion ?? 0;
  const completion = pricing?.completionPerMillion ?? 0;
  if (!pricing) {
    return '';
  }
  if (prompt <= 0 && completion <= 0) {
    // A free ZDR row still came from the ZDR feed, and the caveat matters more here than anywhere:
    // the model passes the webview's "free only" filter on the strength of its cheapest endpoint.
    return zdr
      ? 'Cheapest zero-data-retention endpoint is free; the one serving a request may cost more'
      : '';
  }
  const base = `Price: $${formatPricePerMillion(prompt)}/M input, $${formatPricePerMillion(completion)}/M output`;
  const tier = pricing?.tiered ? `${base} (varies - see the model page)` : base;
  return zdr
    ? `${tier} - cheapest zero-data-retention endpoint; the one serving a request may cost more`
    : tier;
}
