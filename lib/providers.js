/**
 * The two search providers this plugin registers on the Harness web seam.
 *
 * Both are `WebSearchProvider`s. Which one `web_search` uses is
 * `web.searchProvider` — an ordinary volatile field, so a deployment can pin it
 * in the profile patch and a user can change it on the Web search settings
 * page without either side knowing about the other.
 *
 * ## Why `available()` is gated on the selection
 *
 * The seam fails every search with `WEB_PROVIDER_AMBIGUOUS` when no provider is
 * configured and more than one reports `available() === true`. DSH's own
 * DeepSeek providers are always mounted, so an always-available plugin provider
 * would break search the moment it was installed and *not* selected. Each
 * provider therefore offers itself only while `web.searchProvider` names it.
 *
 * An unreadable selection is treated as "selected": the settings row is only
 * published while a schema has a volatile field, and refusing to serve when the
 * row is hidden would silently disable the plugin on such a host.
 */

import { WEB_ABORTED, WEB_PROVIDER_ERROR, WebSearchError, readLive } from './errors.js';
import { searchKagi } from './kagi-client.js';
import { searchRustxng } from './rustxng-client.js';
import { credentialConfigured, resolveCredential } from './credentials.js';

/** Provider id of the Kagi-only backend. */
export const KAGI_PROVIDER_ID = 'kagi';
/** Provider id of the RustXNG → Kagi fallback chain. */
export const CHAIN_PROVIDER_ID = 'chain';

/** Settings namespace that owns `searchProvider` (`@deepseek-ai/dsh-web` mounts as `web`). */
const WEB_SETTINGS_NS = 'web';

/**
 * Read `web.searchProvider` as far as this host publishes it.
 *
 * `known: false` means the host does not expose the row at all; callers must
 * then assume the plugin may be selected rather than refusing to serve.
 *
 * @param {object} ctx Cordis context.
 * @param {string} field `searchProvider` or `fetchProvider`.
 * @param {string} envName Environment variable the host honours for the same field.
 * @returns {{ known: boolean, value?: string }} The current selection.
 */
export function readWebSelection(ctx, field = 'searchProvider', envName = 'DSH_WEB_SEARCH_PROVIDER') {
  let settings;
  try {
    settings = typeof ctx.get === 'function' ? ctx.get('settings', false) ?? undefined : undefined;
  } catch {
    settings = undefined;
  }
  if (settings === undefined || typeof settings.describe !== 'function') return { known: false };

  let rows;
  try {
    rows = settings.describe();
  } catch {
    return { known: false };
  }
  if (!Array.isArray(rows)) return { known: false };

  const row = rows.find((entry) => {
    const ns = entry?.ns;
    return (
      typeof ns === 'string' &&
      (ns === WEB_SETTINGS_NS || ns.endsWith(`:${WEB_SETTINGS_NS}`) || ns.split(':').pop() === WEB_SETTINGS_NS)
    );
  });
  if (row === undefined) {
    // The host hides the row; DSH itself still honours the environment
    // variable for the same setting, so respect an explicit choice.
    const env = process.env[envName];
    if (typeof env === 'string' && env.length > 0) return { known: true, value: env };
    return { known: false };
  }
  const value = row.value?.[field];
  return { known: true, value: typeof value === 'string' && value.length > 0 ? value : undefined };
}

/**
 * Build the "am I the selected provider?" predicate shared by both providers.
 *
 * @param {object} ctx Cordis context.
 * @param {string} id This provider's id.
 * @returns {() => boolean} Whether the plugin should offer itself right now.
 */
function selectionGate(ctx, id) {
  return () => {
    const state = readWebSelection(ctx);
    if (state.known === true) return state.value === id;
    // Unknown: offer the capability rather than silently going dark.
    return true;
  };
}

/**
 * The `kagi` provider: Kagi Search API v1, nothing else.
 *
 * @param {object} ctx Cordis context.
 * @param {() => object} getConfig Live config reader.
 * @returns {object} A `WebSearchProvider`.
 */
export function createKagiProvider(ctx, getConfig) {
  const selected = selectionGate(ctx, KAGI_PROVIDER_ID);
  const settings = () => readLive(getConfig()?.kagi, {}) ?? {};

  return {
    id: KAGI_PROVIDER_ID,
    title: 'Kagi Search',
    description: {
      en: 'Kagi premium search results. Needs a Kagi API key (credential KAGI_SEARCH_API_KEY) and bills $12 per 1,000 searches.',
      ja: 'Kagi の有料検索結果。Kagi API キー（資格情報 KAGI_SEARCH_API_KEY）が必要で、1,000 検索あたり $12 の従量課金です。',
    },

    /** Local check only, as the seam requires; never touches the network. */
    available() {
      if (readLive(getConfig()?.enabled, true) !== true) return false;
      const config = settings();
      const baseUrl = readLive(config.baseUrl, 'https://kagi.com/api/v1');
      const apiKeyEnv = readLive(config.apiKeyEnv, 'KAGI_SEARCH_API_KEY');
      if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false;
      if (typeof apiKeyEnv !== 'string' || apiKeyEnv.trim() === '') return false;
      return selected();
    },

    /** Configuration-only: does a key exist? Keeps `web_search` visible to Agents. */
    async ready() {
      const apiKeyEnv = readLive(settings().apiKeyEnv, 'KAGI_SEARCH_API_KEY');
      return credentialConfigured(ctx, apiKeyEnv);
    },

    async search(request, signal) {
      if (signal?.aborted === true) {
        throw new WebSearchError('Kagi search was canceled', WEB_ABORTED, { cause: signal.reason });
      }
      const config = settings();
      const apiKeyEnv = readLive(config.apiKeyEnv, 'KAGI_SEARCH_API_KEY');
      const apiKey = await resolveCredential(ctx, apiKeyEnv);
      const result = await searchKagi(
        {
          query: request?.query,
          limit: request?.maxResults,
          baseUrl: readLive(config.baseUrl, 'https://kagi.com/api/v1'),
          safeSearch: readLive(config.safeSearch, true),
          region: readLive(config.region, ''),
          timeoutMs: readLive(config.timeoutMs, 20000),
          apiKey,
        },
        signal,
      );
      return { sources: result.sources, truncated: result.truncated };
    },
  };
}

/**
 * Parse the configured backend order.
 *
 * Unknown names are dropped rather than failing the search: a typo should not
 * take web search down, and the remaining backends still answer.
 *
 * @param {unknown} value Comma-separated order.
 * @returns {string[]} Deduplicated known backend ids.
 */
export function parseOrder(value) {
  const known = new Set(['rustxng', 'kagi']);
  const text = typeof value === 'string' ? value : 'rustxng,kagi';
  const order = [];
  for (const part of text.split(',')) {
    const name = part.trim().toLowerCase();
    if (known.has(name) && !order.includes(name)) order.push(name);
  }
  return order.length > 0 ? order : ['rustxng', 'kagi'];
}

/**
 * The `chain` provider: try each configured backend in order.
 *
 * RustXNG is free and Kagi costs $0.012 per call, so the default order asks the
 * free backend first and only spends money when it fails or comes back thin.
 * A backend "wins" when it returns at least `minResults` sources; otherwise the
 * chain continues, and the first non-empty result set is returned even when
 * every backend stayed below the threshold.
 *
 * @param {object} ctx Cordis context.
 * @param {() => object} getConfig Live config reader.
 * @returns {object} A `WebSearchProvider`.
 */
export function createChainProvider(ctx, getConfig) {
  const selected = selectionGate(ctx, CHAIN_PROVIDER_ID);
  const settings = () => readLive(getConfig(), {}) ?? {};

  return {
    id: CHAIN_PROVIDER_ID,
    title: 'RustXNG → Kagi',
    description: {
      en: 'Runs your RustXNG instance first and falls back to Kagi when it fails or returns too little. Only a fallback is billed.',
      ja: 'RustXNG を先に使い、失敗または結果不足のときだけ Kagi にフォールバックします。課金はフォールバック時のみです。',
    },

    available() {
      if (readLive(getConfig()?.enabled, true) !== true) return false;
      const config = settings();
      const order = parseOrder(readLive(config.chain?.order, 'rustxng,kagi'));
      if (order.length === 0) return false;
      if (order.includes('kagi')) {
        const kagi = readLive(config.kagi, {}) ?? {};
        const baseUrl = readLive(kagi.baseUrl, 'https://kagi.com/api/v1');
        const apiKeyEnv = readLive(kagi.apiKeyEnv, 'KAGI_SEARCH_API_KEY');
        if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false;
        if (typeof apiKeyEnv !== 'string' || apiKeyEnv.trim() === '') return false;
      }
      return selected();
    },

    async ready() {
      const config = settings();
      const order = parseOrder(readLive(config.chain?.order, 'rustxng,kagi'));
      // Ready while any configured backend could answer without new setup.
      // RustXNG needs no credential, so a chain that starts with it is ready.
      if (order.includes('rustxng')) {
        const baseUrl = readLive(config.rustxng?.baseUrl, '');
        if (typeof baseUrl === 'string' && baseUrl.trim() !== '') return true;
      }
      if (order.includes('kagi')) {
        const apiKeyEnv = readLive(config.kagi?.apiKeyEnv, 'KAGI_SEARCH_API_KEY');
        return credentialConfigured(ctx, apiKeyEnv);
      }
      return false;
    },

    async search(request, signal) {
      if (signal?.aborted === true) {
        throw new WebSearchError('Chain search was canceled', WEB_ABORTED, { cause: signal.reason });
      }
      const config = settings();
      const chain = readLive(config.chain, {}) ?? {};
      const order = parseOrder(readLive(chain.order, 'rustxng,kagi'));
      const minResults = Math.max(1, Math.trunc(Number(readLive(chain.minResults, 1))) || 1);
      const promoteOnError = readLive(chain.promoteOnError, true) !== false;
      const promoteOnEmpty = readLive(chain.promoteOnEmpty, true) !== false;
      const totalTimeoutMs = Number(readLive(chain.totalTimeoutMs, 30000)) || 30000;

      // One shared deadline for the whole chain, so a slow first backend cannot
      // consume the budget the fallback needs.
      const deadline = Date.now() + totalTimeoutMs;
      const failures = [];
      let best;

      for (const backend of order) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          failures.push(`${backend}: skipped, the chain budget of ${totalTimeoutMs} ms was exhausted`);
          break;
        }
        try {
          const result =
            backend === 'kagi'
              ? await runKagi(ctx, config, request, signal, remaining)
              : await runRustxng(config, request, signal, remaining);
          if (best === undefined || result.sources.length > best.sources.length) best = result;
          if (result.sources.length >= minResults) {
            // `meta` is not part of the seam's result contract, but the seam
            // forwards whatever the provider returns (`capSources` spreads the
            // object), so a diagnostic that never reaches a caller is only
            // dead weight. Keeping it lets the chain be inspected in tests and
            // in the debug log without changing what the model sees.
            return {
              sources: result.sources,
              truncated: result.truncated,
              meta: {
                answeredBy: backend,
                ...(failures.length > 0 ? { fellBack: true, skipped: failures } : {}),
              },
            };
          }
          if (!promoteOnEmpty) {
            return {
              sources: result.sources,
              truncated: result.truncated,
              meta: { answeredBy: backend, belowThreshold: true },
            };
          }
          failures.push(`${backend}: returned ${result.sources.length} of ${minResults} expected sources`);
        } catch (error) {
          if (signal?.aborted === true) throw error;
          if (!promoteOnError) throw error;
          failures.push(`${backend}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      if (best !== undefined && best.sources.length > 0) {
        // Every backend stayed below the threshold; a partial answer is better
        // than an error, and the caller can see why it is thin.
        return {
          sources: best.sources,
          truncated: best.truncated,
          meta: { answeredBy: best.meta?.endpoint ?? 'unknown', belowThreshold: true, skipped: failures },
        };
      }
      throw new WebSearchError(
        `Every search backend failed.\n${failures.map((line) => `- ${line}`).join('\n')}`,
        WEB_PROVIDER_ERROR,
      );
    },
  };
}

/** Run Kagi for the chain, sharing credential resolution with the solo provider. */
async function runKagi(ctx, config, request, signal, timeoutMs) {
  const kagi = readLive(config.kagi, {}) ?? {};
  const apiKeyEnv = readLive(kagi.apiKeyEnv, 'KAGI_SEARCH_API_KEY');
  const apiKey = await resolveCredential(ctx, apiKeyEnv);
  const localTimeout = Math.min(Number(readLive(kagi.timeoutMs, 20000)) || 20000, timeoutMs);
  return await searchKagi(
    {
      query: request?.query,
      limit: request?.maxResults,
      baseUrl: readLive(kagi.baseUrl, 'https://kagi.com/api/v1'),
      safeSearch: readLive(kagi.safeSearch, true),
      region: readLive(kagi.region, ''),
      timeoutMs: localTimeout,
      apiKey,
    },
    signal,
  );
}

/** Run RustXNG for the chain. */
async function runRustxng(config, request, signal, timeoutMs) {
  const rustxng = readLive(config.rustxng, {}) ?? {};
  const baseUrl = readLive(rustxng.baseUrl, '');
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new WebSearchError('No RustXNG base URL is configured', WEB_PROVIDER_ERROR);
  }
  const localTimeout = Math.min(Number(readLive(rustxng.timeoutMs, 8000)) || 8000, timeoutMs);
  return await searchRustxng(
    {
      query: request?.query,
      limit: request?.maxResults,
      baseUrl,
      language: readLive(rustxng.language, ''),
      timeRange: readLive(rustxng.timeRange, ''),
      safeSearch: readLive(rustxng.safeSearch, -1),
      categories: readLive(rustxng.categories, []),
      timeoutMs: localTimeout,
    },
    signal,
  );
}
