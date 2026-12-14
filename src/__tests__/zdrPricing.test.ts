import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildZdrPrices, applyZdrPrices } from '../utils/zdrPricing';
import { pickerLabel, formatPricePerMillion, formatPriceTooltip } from '../utils/pickerLabel';

/**
 * ZDR pricing, measured against the live feed on 2026-12-13.
 *
 * The numbers in these tests are the real ones: `amazon/ergo-1.0` is 1.00/3.00 at the model headline
 * and 0.80/2.40 from its ZDR endpoints; `google/gemini-3.7-flash` is 0.75/3.75 against 0.375/1.875.
 * A picker on a ZDR key that shows the headline is overstating what is billed on most rows, which is
 * why the overlay exists at all.
 */

test('the cheapest-prompt endpoint wins and brings its own completion price', () => {
  // Two endpoints for one model. The cheaper prompt is NOT the cheaper completion, so taking the
  // minimum of each field separately would invent a pair no endpoint offers.
  const { byId, rows } = buildZdrPrices([
    { model_id: 'a/x', pricing: { prompt: '0.0000005', completion: '0.000004' } },
    { model_id: 'a/x', pricing: { prompt: '0.0000010', completion: '0.000001' } },
  ]);

  assert.equal(rows, 2);
  assert.deepEqual(byId.get('a/x'), [0.5, 4.0]);
});

test('a negative price is not a price', () => {
  // Routers report "-1" to mean "depends on the route". Multiplying it through would put a negative
  // dollar figure at the top of a cheapest-first list.
  const { byId } = buildZdrPrices([
    { model_id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
    { model_id: 'a/x', pricing: { prompt: '0.000001', completion: '0.000002' } },
  ]);

  assert.equal(byId.has('openrouter/auto'), false);
  assert.deepEqual(byId.get('a/x'), [1.0, 2.0]);
});

test('an unparseable price is skipped, not treated as free', () => {
  const { byId } = buildZdrPrices([
    { model_id: 'a/x', pricing: { prompt: 'N/A', completion: '0.000002' } },
    { model_id: 'b/y', pricing: {} },
    { model_id: undefined, pricing: { prompt: '0.000001', completion: '0.000001' } },
  ]);

  assert.equal(byId.size, 0);
});

test('a null or non-object row does not throw', () => {
  // This parser runs inside provideLanguageModelChatInformation, where an exception blanks the whole
  // model list. A null in the array is enough to trigger it if the guard lives only in the caller.
  const rows = [null, undefined, 'string', 42, { model_id: 'a/x', pricing: { prompt: '0.000001', completion: '0.000002' } }];
  const { byId, rows: seen } = buildZdrPrices(rows as never);

  assert.deepEqual(byId.get('a/x'), [1.0, 2.0]);
  assert.equal(seen, 1, 'only the usable row is counted');
});

test('a model with a ZDR price is repriced; one without keeps the catalogue price', () => {
  const models = [
    { id: 'a/x', pricing: { promptPerMillion: 1.0, completionPerMillion: 3.0, tiered: true } },
    { id: 'b/y', pricing: { promptPerMillion: 2.0, completionPerMillion: 6.0, tiered: false } },
  ];
  const { byId } = buildZdrPrices([
    { model_id: 'a/x', pricing: { prompt: '0.0000008', completion: '0.0000024' } },
  ]);

  const out = applyZdrPrices(models, { byId, rows: 1 });
  assert.equal(out[0].pricing?.promptPerMillion, 0.8);
  assert.equal(out[0].pricing?.completionPerMillion, 2.4);
  assert.equal(out[0].zdr, true);
  // The tier is a model property (pricing.overrides), not an endpoint one, so repricing must not
  // clear it: 36 of the 86 override-bearing models appear in the ZDR feed.
  assert.equal(out[0].pricing?.tiered, true);

  assert.equal(out[1].pricing?.promptPerMillion, 2.0);
  assert.equal(out[1].zdr, undefined);
});

test('no ZDR prices leaves the list untouched', () => {
  const models = [{ id: 'a/x', pricing: { promptPerMillion: 1.0, completionPerMillion: 3.0 } }];
  const out = applyZdrPrices(models, { byId: new Map(), rows: 0 });
  assert.equal(out, models, 'the same array, so nothing is reallocated for no reason');
});

test('the label says which basis the price came from', () => {
  const catalogue = { name: 'Amazon Ergo', pricing: { promptPerMillion: 1.0, completionPerMillion: 3.0 } };
  assert.equal(pickerLabel(catalogue), 'Amazon Ergo · $1.00/$3.00');

  const zdr = {
    name: 'Amazon Ergo',
    pricing: { promptPerMillion: 0.8, completionPerMillion: 2.4 },
    zdr: true,
  };
  assert.equal(pickerLabel(zdr), 'Amazon Ergo · $0.80/$2.40 (ZDR)');
});

test('the ZDR marker does not disturb the tier marker or the free case', () => {
  // `±` is a MODEL property (pricing.overrides: token thresholds and UTC windows), so it must survive
  // repricing. Measured 2026-12-13: 86 of the 466 catalogue models carry overrides and 36 of them
  // appear in the ZDR feed. openai/gpt-6.3-astra bills 8/40 per million up to 272k prompt tokens and
  // 16/60 above, with its cheapest ZDR row also 8/40 - so dropping the marker would advertise a flat
  // price for a request that costs double on input.
  const models = [
    { id: 'a/x', name: 'a/x', pricing: { promptPerMillion: 8, completionPerMillion: 40, tiered: true } },
  ];
  const { byId } = buildZdrPrices([
    { model_id: 'a/x', pricing: { prompt: '0.000008', completion: '0.00004' } },
  ]);
  const out = applyZdrPrices(models, { byId, rows: 1 });

  assert.equal(out[0].pricing?.tiered, true, 'a model-level tier must not be cleared by repricing');
  assert.equal(pickerLabel(out[0]), 'a/x · $8.00/$40.00± (ZDR)');

  const free = { name: 'F', pricing: { promptPerMillion: 0, completionPerMillion: 0 }, zdr: true };
  assert.equal(pickerLabel(free), 'F (ZDR)', 'a free ZDR row still names its basis');
});

test('a non-tiered model stays non-tiered through repricing', () => {
  // The tier test above passes even if applyZdrPrices forces `tiered: true` on every row, which is
  // the opposite of preserving it. This is the case that catches that mutation.
  const models = [
    { id: 'a/x', name: 'a/x', pricing: { promptPerMillion: 1.0, completionPerMillion: 2.0, tiered: false } },
  ];
  const { byId } = buildZdrPrices([
    { model_id: 'a/x', pricing: { prompt: '0.0000008', completion: '0.0000024' } },
  ]);
  const out = applyZdrPrices(models, { byId, rows: 1 });

  assert.equal(out[0].pricing?.tiered, false);
  assert.equal(pickerLabel(out[0]), 'a/x · $0.80/$2.40 (ZDR)');
});

test('an equal prompt price takes the cheaper completion', () => {
  // Feed order decides this if the comparison is prompt-only. Measured 2026-12-13, two live models
  // are affected: google/gemma-3-4b-it lists 0.04/0.08 before 0.04/0.05, qwen/qwen3.8-27b lists
  // 0.04/2.30 before 0.04/1.35.
  const { byId } = buildZdrPrices([
    { model_id: 'a/x', pricing: { prompt: '0.00000004', completion: '0.00000008' } },
    { model_id: 'a/x', pricing: { prompt: '0.00000004', completion: '0.00000005' } },
  ]);

  assert.deepEqual(byId.get('a/x'), [0.04, 0.05]);
});

test('repricing reconciles isFree with the price now shown', () => {
  // isFree is computed from the headline by processModel(), so leaving it alone lets the webview's
  // "free only" filter disagree with the label the user is reading.
  const models = [
    { id: 'a/paid', pricing: { promptPerMillion: 1, completionPerMillion: 2 }, isFree: false },
    { id: 'b/free', pricing: { promptPerMillion: 0, completionPerMillion: 0 }, isFree: true },
  ];
  const { byId } = buildZdrPrices([
    // A priced model whose cheapest ZDR row is free.
    { model_id: 'a/paid', pricing: { prompt: '0', completion: '0' } },
    // A free model that a ZDR endpoint prices - the case where the filter would lie.
    { model_id: 'b/free', pricing: { prompt: '0.000001', completion: '0.000002' } },
  ]);
  const out = applyZdrPrices(models, { byId, rows: 2 });

  assert.equal(out[0].isFree, true, 'a free ZDR price makes the model free');
  assert.equal(out[1].isFree, false, 'a priced ZDR row makes a "free" model not free');
});

test('the tooltip distinguishes a ZDR figure from a catalogue one', () => {
  const pricing = { promptPerMillion: 0.375, completionPerMillion: 1.875 };
  assert.equal(
    formatPriceTooltip(pricing, true),
    'Price: $0.38/M input, $1.88/M output - cheapest zero-data-retention endpoint; ' +
      'the one serving a request may cost more'
  );
  assert.equal(formatPriceTooltip(pricing, false), 'Price: $0.38/M input, $1.88/M output');
  // An absent pricing object is not a free ZDR row, so it must stay silent.
  assert.equal(formatPriceTooltip(undefined, true), '');
});

test('a free ZDR row keeps its caveat, a free catalogue row stays silent', () => {
  // 12 of the 377 ZDR-priced models came out at 0/0 on 2026-12-13. Those rows pass the webview's
  // "free only" filter on the strength of their cheapest endpoint, so the caveat belongs in the one
  // place it can still be read.
  const free = { promptPerMillion: 0, completionPerMillion: 0 };
  assert.equal(
    formatPriceTooltip(free, true),
    'Cheapest zero-data-retention endpoint is free; the one serving a request may cost more'
  );
  assert.equal(formatPriceTooltip(free, false), '');
});

test('a sub-cent price never renders as $0.00', () => {
  assert.equal(formatPricePerMillion(0.004), '0.0040');
  assert.equal(formatPricePerMillion(0), '0.00');
});
