/**
 * HTTP client for Kagi's Search API v1.
 *
 * Verified against the published OpenAPI document
 * (`https://redocly-api-docs.kagi.com/api/docs/_bundle/openapi.yaml`) and live
 * requests:
 *
 *   - `POST https://kagi.com/api/v1/search` with `Authorization: Bearer <key>`.
 *   - The envelope is `{ meta, data, errors }`. The OpenAPI document says
 *     `error` (singular) while the service actually answers `errors` (plural),
 *     so both are read.
 *   - Citeable pages live in `data.search[]`; `data` also carries 17 other
 *     collections (`news`, `infobox`, `related_search`, …) that this provider
 *     deliberately ignores.
 *   - `title` and `snippet` arrive with `<strong>` highlight tags and HTML
 *     entities, so both are stripped before they reach the model.
 *   - `limit` caps how many results come back; it does NOT change the price.
 *     One request costs $12/1000 whatever the limit is, so the chain must
 *     avoid redundant calls rather than tune the count.
 *
 * No dependency beyond the global `fetch` (Node >= 20 / Electron).
 */

import { WEB_ABORTED, WEB_PROVIDER_ERROR, WebSearchError, messageOf, withTimeout } from './errors.js';

/** Kagi Search API v1 base URL. */
export const KAGI_DEFAULT_BASE_URL = 'https://kagi.com/api/v1';
/** Results asked for when the caller names no limit. */
export const KAGI_DEFAULT_LIMIT = 10;
/** Hard ceiling the API accepts for `limit`. */
export const KAGI_MAX_LIMIT = 1024;
/** `timeout` field bounds imposed by the API, in seconds. */
const KAGI_MIN_TIMEOUT_S = 0.5;
const KAGI_MAX_TIMEOUT_S = 4;

/** Strip the inline highlight markup Kagi puts inside `title` and `snippet`. */
function stripTags(value) {
  return value.replace(/<[^>]*>/g, '');
}

/** Decode the handful of HTML entities the upstream snippets actually use. */
function decodeEntities(value) {
  return value
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Normalize a Kagi `time` value to ISO-8601, or `undefined` when absent/unparseable. */
function toIsoDate(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : undefined;
}

/**
 * Canonical form of an absolute URL, used only as a deduplication key.
 *
 * `new URL()` adds a trailing slash to a bare origin, so `https://a.example` and
 * `https://a.example/` collapse; the URL handed to the model keeps the exact
 * spelling the engine returned.
 */
function canonicalUrl(value) {
  try {
    return new URL(value).toString();
  } catch {
    return value;
  }
}

/**
 * Convert one `data.search[]` entry to the seam's source shape.
 *
 * @param {unknown} entry One Kagi search result.
 * @returns {{ url: string, title: string, snippet: string, publishedAt?: string } | null}
 *   The normalized source, or `null` when the entry has no absolute http(s) URL.
 */
export function toSource(entry) {
  if (entry === null || typeof entry !== 'object') return null;
  const raw = typeof entry.url === 'string' ? entry.url.trim() : '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }

  const title = typeof entry.title === 'string' ? decodeEntities(stripTags(entry.title)).trim() : '';
  const snippet = typeof entry.snippet === 'string' ? decodeEntities(stripTags(entry.snippet)).trim() : '';
  // Emit the URL as Kagi sent it (minus surrounding space) rather than the
  // parser's canonical form, so a citation reads like the page the engine
  // returned. Deduplication canonicalizes separately.
  const source = { url: raw, title: title === '' ? new URL(raw).hostname : title, snippet };
  const publishedAt = toIsoDate(entry.time);
  if (publishedAt !== undefined) source.publishedAt = publishedAt;
  return source;
}

/**
 * Project a Kagi search response onto seam sources, dropping duplicates.
 *
 * @param {unknown} payload The parsed response body.
 * @returns {{ sources: Array<object>, meta: object }} Normalized sources plus provider metadata.
 */
export function normalizeKagiPayload(payload) {
  const body = payload !== null && typeof payload === 'object' ? payload : {};
  const data = body.data !== null && typeof body.data === 'object' ? body.data : {};
  const raw = Array.isArray(data.search) ? data.search : [];
  const sources = [];
  const seen = new Set();
  for (const entry of raw) {
    const source = toSource(entry);
    if (source === null) continue;
    const key = canonicalUrl(source.url);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
  }
  return {
    sources,
    meta: {
      trace: typeof body.meta?.trace === 'string' ? body.meta.trace : undefined,
      elapsedMs: typeof body.meta?.ms === 'number' ? body.meta.ms : undefined,
      returned: raw.length,
    },
  };
}

/**
 * Read the API's error envelope. The document says `error`, the service says
 * `errors`; reading both keeps the diagnostic useful after either changes.
 *
 * @param {unknown} payload The parsed response body.
 * @returns {string | undefined} A one-line description, or `undefined` when the body is clean.
 */
export function errorOf(payload) {
  const body = payload !== null && typeof payload === 'object' ? payload : {};
  const list = Array.isArray(body.errors) ? body.errors : Array.isArray(body.error) ? body.error : [];
  const parts = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const code = typeof item.code === 'string' ? item.code : undefined;
    const message = typeof item.message === 'string' ? item.message : undefined;
    const text = [code, message].filter((value) => typeof value === 'string' && value !== '').join(': ');
    if (text !== '') parts.push(text);
  }
  return parts.length === 0 ? undefined : parts.join('; ');
}

/** Clamp a requested limit into the range the API accepts. */
function clampLimit(value) {
  const limit = Number(value);
  if (!Number.isFinite(limit)) return KAGI_DEFAULT_LIMIT;
  return Math.max(1, Math.min(KAGI_MAX_LIMIT, Math.trunc(limit)));
}

/** Clamp the API `timeout` field (seconds) into its documented bounds. */
function clampTimeoutSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return undefined;
  return Math.max(KAGI_MIN_TIMEOUT_S, Math.min(KAGI_MAX_TIMEOUT_S, seconds));
}

/**
 * Build the request body for one search.
 *
 * Only documented fields are sent, and every optional group is omitted when
 * empty so Kagi applies its own defaults instead of a value we guessed.
 *
 * @param {object} request Search parameters.
 * @returns {object} The JSON body.
 */
function buildBody({ query, limit, safeSearch, region, timeoutSeconds }) {
  const body = { query, limit: clampLimit(limit) };
  const filters = {};
  if (typeof safeSearch === 'boolean') filters.safe_search = safeSearch;
  if (typeof region === 'string' && region !== '') filters.region = region;
  if (Object.keys(filters).length > 0) body.filters = filters;
  const timeout = clampTimeoutSeconds(timeoutSeconds);
  if (timeout !== undefined) body.timeout = timeout;
  return body;
}

/**
 * Run one Kagi search.
 *
 * @param {object} request Search parameters.
 * @param {string} request.query The user query.
 * @param {number} [request.limit] Results to ask for (1–1024).
 * @param {string} [request.baseUrl] API base; defaults to {@link KAGI_DEFAULT_BASE_URL}.
 * @param {string} [request.apiKey] Bearer token; the caller resolves it before calling.
 * @param {boolean} [request.safeSearch] `filters.safe_search`.
 * @param {string} [request.region] `filters.region` (ISO-3166-1 alpha-2, or `no_region`).
 * @param {number} [request.timeoutSeconds] API `timeout` field, 0.5–4.
 * @param {number} [request.timeoutMs] Local cap around the whole request.
 * @param {AbortSignal} [signal] The caller's cancellation signal.
 * @returns {Promise<{ sources: Array<object>, truncated: boolean, meta: object }>}
 * @throws {WebSearchError} `WEB_ABORTED` on cancellation, `WEB_PROVIDER_ERROR` otherwise.
 */
export async function searchKagi(request, signal) {
  const query = String(request?.query ?? '').trim();
  if (query === '') {
    throw new WebSearchError('Kagi search needs a non-empty query', WEB_PROVIDER_ERROR);
  }
  if (signal?.aborted === true) {
    throw new WebSearchError('Kagi search was canceled', WEB_ABORTED, { cause: signal.reason });
  }
  const apiKey = typeof request?.apiKey === 'string' ? request.apiKey.trim() : '';
  if (apiKey === '') {
    throw new WebSearchError(
      'No Kagi API key is configured. Store one as the credential reference KAGI_SEARCH_API_KEY ' +
        '(Settings → Plugins → this plugin), or unset KAGI_SEARCH_API_KEY and use another provider.',
      WEB_PROVIDER_ERROR,
    );
  }

  const base = String(request?.baseUrl ?? KAGI_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const endpoint = `${base}/search`;
  const guard = withTimeout(signal, request?.timeoutMs, 'Kagi');
  const started = Date.now();

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      // A redirect would leave the configured base with the API key attached;
      // the API never redirects, so refuse instead of following.
      redirect: 'error',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(buildBody(request)),
      signal: guard.signal,
    });
  } catch (error) {
    guard.cancel();
    const canceled = signal?.aborted === true;
    const timedOut = guard.timedOut();
    throw new WebSearchError(
      canceled
        ? 'Kagi search was canceled'
        : timedOut
          ? `Kagi did not answer within ${Number(request?.timeoutMs)} ms`
          : `Kagi could not be reached: ${messageOf(error)}`,
      canceled ? WEB_ABORTED : WEB_PROVIDER_ERROR,
      { cause: error },
    );
  } finally {
    guard.cancel();
  }

  const text = await response.text().catch(() => '');
  let payload;
  try {
    payload = text === '' ? {} : JSON.parse(text);
  } catch (error) {
    throw new WebSearchError(
      `Kagi answered HTTP ${response.status} with a body that is not JSON: ${messageOf(error)}`,
      WEB_PROVIDER_ERROR,
      { cause: error },
    );
  }

  if (!response.ok) {
    const detail = errorOf(payload);
    const hint =
      response.status === 401 || response.status === 403
        ? ' Check the KAGI_SEARCH_API_KEY credential.'
        : response.status === 429
          ? ' Kagi is rate limiting this account.'
          : '';
    throw new WebSearchError(
      `Kagi answered HTTP ${response.status}${detail === undefined ? '' : ` (${detail})`}.${hint}`,
      WEB_PROVIDER_ERROR,
    );
  }

  const normalized = normalizeKagiPayload(payload);
  // A 200 carrying only errors is a failure, not an empty result set.
  if (normalized.sources.length === 0) {
    const detail = errorOf(payload);
    if (detail !== undefined) {
      throw new WebSearchError(`Kagi reported ${detail}`, WEB_PROVIDER_ERROR);
    }
  }

  const limit = clampLimit(request?.limit);
  const sources = normalized.sources.slice(0, limit);
  return {
    sources,
    truncated: normalized.sources.length > sources.length,
    meta: {
      ...normalized.meta,
      elapsedMs: Date.now() - started,
      endpoint,
    },
  };
}
