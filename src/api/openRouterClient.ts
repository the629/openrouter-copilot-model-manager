import * as https from 'https';
import { OpenRouterModel, OpenRouterModelsResponse, ProcessedModel } from '../types/models';
import { Logger } from '../utils/logger';
import { normalizeApiKey } from '../utils/apiKeyUtils';
import { parseModelReasoning } from '../utils/reasoningEffort';
import { isVariablePrice } from '../utils/servedModel';
import { buildZdrPrices, applyZdrPrices, ZdrEndpointRow, ZdrPrices } from '../utils/zdrPricing';

const BASE_URL = 'https://openrouter.ai/api/v1';
const MODELS_ENDPOINT = `${BASE_URL}/models`;
// Public: no key, and it is the only source of per-endpoint (ZDR) pricing.
const ZDR_ENDPOINT = `${BASE_URL}/endpoints/zdr`;

/**
 * Bound the catalogue fetch. A scheduled refresh holds its single-flight flag until the request
 * settles, so a hung socket would silently disable the feature for the rest of the session; a
 * timeout turns that into a logged, retried failure.
 */
const MODELS_TIMEOUT_MS = 30_000;

/**
 * Client for the OpenRouter REST API.
 * Handles model listing, filtering, and rate limiting.
 */
export class OpenRouterClient {
  private lastRequestTime = 0;
  private readonly minRequestInterval = 1000; // 1 second between requests

  constructor(private apiKey?: string) {}

  setApiKey(key: string): void {
    this.apiKey = normalizeApiKey(key);
  }

  /**
   * Fetch the full list of models from OpenRouter.
   * Works with or without API key (endpoint is public).
   */
  async fetchModels(): Promise<ProcessedModel[]> {
    await this.rateLimit();

    Logger.info('Fetching models from OpenRouter API...');

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'VSCode-OpenRouter-Copilot-Manager/0.1.0',
      };

      if (this.apiKey) {
        headers['Authorization'] = `Bearer ${normalizeApiKey(this.apiKey)}`;
      }

      let data: OpenRouterModelsResponse;

      if (typeof fetch === 'function') {
        Logger.info('Using global fetch for API call...');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS);
        try {
          const response = await fetch(MODELS_ENDPOINT, { headers, signal: controller.signal });
          if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`OpenRouter API error ${response.status}: ${errorText}`);
          }
          data = (await response.json()) as OpenRouterModelsResponse;
        } finally {
          clearTimeout(timer);
        }
      } else {
        Logger.info('Using https module fallback for API call...');
        data = await this.httpGetJson<OpenRouterModelsResponse>(MODELS_ENDPOINT, headers);
      }

      if (!data.data || !Array.isArray(data.data)) {
        throw new Error('Invalid response format from OpenRouter API');
      }

      // An empty list is not a valid catalogue. Accepting it would overwrite the cached models with
      // nothing, and the picker intersects the selection with that cache - so one bad response would
      // blank the entire model list until the next successful fetch. Fail instead and keep the cache.
      if (data.data.length === 0) {
        throw new Error('OpenRouter API returned an empty model list; keeping the cached catalogue');
      }

      Logger.info(`Fetched ${data.data.length} models from OpenRouter`);

      // A ZDR-restricted key is only ever served by ZDR endpoints, so the headline price on most rows
      // is not what this account pays. Prefer the ZDR endpoint price where one exists. This is a
      // second request, and it must never take the catalogue down with it: a failure here leaves the
      // headline prices in place and says so once.
      const zdr = await this.fetchZdrPrices(headers);

      const processed = data.data
        .map((model) => this.processModel(model))
        .filter((m): m is ProcessedModel => m !== null);

      const priced = applyZdrPrices(processed, zdr);
      if (zdr.byId.size > 0) {
        Logger.info(
          `Applied ZDR endpoint prices to ${priced.filter((m) => m.zdr).length} of ${processed.length} models (${zdr.rows} endpoint rows)`
        );
      } else {
        // Not decorative: without this the picker silently reverts to headline prices, which for a
        // ZDR key overstate what is billed on most rows, and nothing else would report it.
        Logger.warn('ZDR prices unavailable; the picker is showing catalogue headline prices');
      }
      return priced;
    } catch (error) {
      Logger.error('Failed to fetch models from OpenRouter', error);
      throw error;
    }
  }

  /**
   * HTTPS GET JSON fallback using Node's built-in https module.
   */
  private httpGetJson<T>(urlStr: string, headers: Record<string, string>): Promise<T> {
    return new Promise((resolve, reject) => {
      const url = new URL(urlStr);
      const req = https.get(
        {
          hostname: url.hostname,
          path: url.pathname + url.search,
          headers,
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try {
                resolve(JSON.parse(body));
              } catch (e) {
                reject(new Error('Failed to parse OpenRouter JSON response'));
              }
            } else {
              reject(new Error(`OpenRouter API HTTP ${res.statusCode}: ${body}`));
            }
          });
        }
      );

      req.on('error', (err) => reject(err));
      req.setTimeout(MODELS_TIMEOUT_MS, () =>
        req.destroy(new Error(`OpenRouter API timed out after ${MODELS_TIMEOUT_MS} ms`))
      );
      req.end();
    });
  }

  /**
   * The ZDR endpoint price map, or an empty map on any failure.
   *
   * Deliberately non-throwing: this is an enhancement to the catalogue, and an unreachable feed must
   * not blank the model list (an exception inside provideLanguageModelChatInformation does exactly
   * that). An empty map means "no ZDR prices known", which leaves the headline prices in place - the
   * behaviour before this feature.
   */
  private async fetchZdrPrices(
    headers: Record<string, string>
  ): Promise<ZdrPrices> {
    const empty: ZdrPrices = { byId: new Map<string, [number, number]>(), rows: 0 };
    try {
      // The feed carries no account data, so the Authorization header is not sent with it.
      const zdrHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': headers['User-Agent'],
        Accept: 'application/json',
      };

      let payload: { data?: ZdrEndpointRow[] };
      if (typeof fetch === 'function') {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS);
        try {
          const response = await fetch(ZDR_ENDPOINT, {
            headers: zdrHeaders,
            signal: controller.signal,
          });
          if (!response.ok) {
            Logger.warn(`ZDR endpoint list unavailable (HTTP ${response.status}); using headline prices`);
            return empty;
          }
          payload = (await response.json()) as { data?: ZdrEndpointRow[] };
        } finally {
          clearTimeout(timer);
        }
      } else {
        payload = await this.httpGetJson<{ data?: ZdrEndpointRow[] }>(ZDR_ENDPOINT, zdrHeaders);
      }

      const rows = Array.isArray(payload.data) ? payload.data : [];
      if (rows.length === 0) {
        // A 200 with a missing or empty `data` is a feed failure that reads as success elsewhere.
        Logger.warn('ZDR endpoint feed carried no rows; using headline prices');
      }
      return buildZdrPrices(rows);
    } catch (error) {
      Logger.warn('Could not read ZDR endpoint prices; using headline prices', error);
      return empty;
    }
  }

  private processModel(raw: OpenRouterModel): ProcessedModel | null {
    try {
      const [provider, ...slugParts] = raw.id.split('/');
      const modelSlug = slugParts.join('/');

      if (!provider || !modelSlug) {
        return null;
      }

      const rawPrompt = parseFloat(raw.pricing?.prompt || '0') || 0;
      const rawCompletion = parseFloat(raw.pricing?.completion || '0') || 0;
      // Routers (openrouter/auto, …) are priced "-1": the cost is that of the model they pick
      const variablePricing = isVariablePrice(rawPrompt) || isVariablePrice(rawCompletion);
      const promptCost = variablePricing ? 0 : rawPrompt;
      const completionCost = variablePricing ? 0 : rawCompletion;

      const inputModalities = raw.architecture?.input_modalities || ['text'];
      const outputModalities = raw.architecture?.output_modalities || ['text'];
      const supportedParams = raw.supported_parameters || [];
      const reasoning = parseModelReasoning(raw);

      return {
        id: raw.id,
        name: raw.name || modelSlug,
        description: raw.description || '',
        provider,
        modelSlug,
        contextLength: raw.context_length || 0,
        maxOutputTokens: raw.top_provider?.max_completion_tokens || 4096,
        pricing: {
          promptPerMillion: promptCost * 1_000_000,
          completionPerMillion: completionCost * 1_000_000,
          imagePerUnit: raw.pricing?.image ? parseFloat(raw.pricing.image) : undefined,
          tiered: (raw.pricing?.overrides?.length ?? 0) > 0,
        },
        capabilities: {
          text: inputModalities.includes('text'),
          vision: inputModalities.includes('image'),
          toolCalling: supportedParams.includes('tools') || supportedParams.includes('tool_choice'),
          imageOutput: outputModalities.includes('image'),
          reasoning: !!reasoning,
        },
        reasoning,
        supportedParameters: supportedParams,
        isFree: !variablePricing && promptCost === 0 && completionCost === 0,
        variablePricing: variablePricing || undefined,
        createdAt: raw.created,
      };
    } catch (error) {
      Logger.warn(`Failed to process model ${raw.id}`, error);
      return null;
    }
  }

  private async rateLimit(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < this.minRequestInterval) {
      await new Promise((resolve) => setTimeout(resolve, this.minRequestInterval - elapsed));
    }
    this.lastRequestTime = Date.now();
  }
}
