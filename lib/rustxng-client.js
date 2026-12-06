/**
 * HTTP client for a RustXNG instance.
 *
 * RustXNG answers the same `/search` endpoint SearXNG does, so this module only
 * builds the query and normalizes the payload onto the shape the Harness web
 * seam understands. The request form was confirmed against
 * `dsh-rustxng@0.5.5` and by live requests: a **GET** whose parameters travel in
 * the query string with `format=json` mandatory — the endpoint rejects a body.
 *
 * Unlike Kagi, RustXNG costs nothing per search, so the chain calls it first and
 * only promotes to a paid backend when it fails or returns nothing usable.
 *
 * No dependency beyond the global `fetch` (Node >= 20 / Electron).
 */

import { WEB_ABORTED, WEB_PROVIDER_ERROR, WebSearchError, messageOf, withTimeout } from './errors.js';

/** Default instance address when the plugin config names none. */
export const RUSTXNG_DEFAULT_BASE_URL = 'http://127.0.0.1:8888';
/** Results requested when the caller names no limit. */
export const RUSTXNG_DEFAULT_LIMIT = 12;

/** First non-empty trimmed string among `keys`, or `undefined`. */
function pickString(record, keys) {
  if (record === null || typeof record !== 'object') return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/** Normalize a date-ish string to ISO-8601, or `undefined` when it does not parse. */
function toIsoDate(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : undefined;
}

/**
 * Normalize a `/search?format=json` payload.
 *
 * `results[]` is the citeable list. `answers` and `infoboxes` become the seam's
 * optional `content`, which is what makes a zero-result search still useful.
 *
 * @param {unknown} payload The parsed response body.
 * @returns {{ sources: Array<object>, content?: string, meta: object }}
 */
export function normalizeRustxngPayload(payload) {
  const body = payload !== null && typeof payload === 'object' ? payload : {};
  const raw = Array.isArray(body.results) ? body.results : [];

  const sources = [];
  const seen = new Set();
  const engines = new Set();
  for (const result of raw) {
    const url = pickString(result, ['url', 'link']);
    if (url === undefined || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const source = { url };
    const title = pickString(result, ['title', 'name']);
    if (title !== undefined) source.title = title;
    const snippet = pickString(result, ['content', 'snippet', 'description']);
    if (snippet !== undefined) source.snippet = snippet;
    const publishedAt = toIsoDate(result?.publishedDate ?? result?.published_at);
    if (publishedAt !== undefined) source.publishedAt = publishedAt;
    sources.push(source);
    if (typeof result?.engine === 'string') engines.add(result.engine);
    if (Array.isArray(result?.engines)) {
      for (const name of result.engines) engines.add(String(name));
    }
  }

  const lines = [];
  for (const answer of Array.isArray(body.answers) ? body.answers : []) {
    const text = pickString(answer, ['answer', 'content', 'text']);
    if (text !== undefined && !lines.includes(text)) lines.push(text);
  }
  for (const box of Array.isArray(body.infoboxes) ? body.infoboxes : []) {
    const text = pickString(box, ['content', 'infobox']);
    if (text !== undefined && !lines.includes(text)) lines.push(text);
  }

  const meta = {
    query: typeof body.query === 'string' ? body.query : undefined,
    returned: raw.length,
    engines: [...engines].sort(),
    unresponsiveEngines: Array.isArray(body.unresponsive_engines)
      ? body.unresponsive_engines.map((entry) => (Array.isArray(entry) ? entry.join(': ') : String(entry)))
      : [],
    suggestions: Array.isArray(body.suggestions) ? body.suggestions.slice(0, 8) : [],
    corrections: Array.isArray(body.corrections) ? body.corrections.slice(0, 8) : [],
  };

  const normalized = { sources, meta };
  if (lines.length > 0) normalized.content = lines.join('\n');
  return normalized;
}

/** Trim a trailing slash so `${base}/search` never becomes `//search`. */
function normalizeBaseUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

/**
 * Run one RustXNG metasearch.
 *
 * A zero-result answer resolves with `sources: []`; the chain decides whether
 * that counts as success, so this function never throws for emptiness.
 *
 * @param {object} request Search parameters.
 * @param {string} request.query The user query.
 * @param {number} [request.limit] Results to keep (1–50).
 * @param {string} [request.baseUrl] Instance address; defaults to {@link RUSTXNG_DEFAULT_BASE_URL}.
 * @param {string} [request.language] RustXNG `language` parameter, e.g. `ja`.
 * @param {string} [request.timeRange] RustXNG `time_range`, e.g. `month`.
 * @param {number} [request.safeSearch] RustXNG `safesearch`; `-1` leaves the instance default.
 * @param {string[]} [request.categories] RustXNG `categories`.
 * @param {string} [request.engine] Prefix the query with `!<engine>`.
 * @param {number} [request.timeoutMs] Local cap around the whole request.
 * @param {AbortSignal} [signal] The caller's cancellation signal.
 * @returns {Promise<{ sources: Array<object>, content?: string, truncated: boolean, meta: object }>}
 * @throws {WebSearchError} `WEB_ABORTED` on cancellation, `WEB_PROVIDER_ERROR` otherwise.
 */
export async function searchRustxng(request, signal) {
  const query = String(request?.query ?? '').trim();
  if (query === '') {
    throw new WebSearchError('RustXNG search needs a non-empty query', WEB_PROVIDER_ERROR);
  }
  if (signal?.aborted === true) {
    throw new WebSearchError('RustXNG search was canceled', WEB_ABORTED, { cause: signal.reason });
  }
  const base = normalizeBaseUrl(request?.baseUrl ?? RUSTXNG_DEFAULT_BASE_URL);
  if (base === '') {
    throw new WebSearchError('No RustXNG base URL is configured', WEB_PROVIDER_ERROR);
  }

  const engine = typeof request?.engine === 'string' ? request.engine.trim().replace(/^!+/, '') : '';
  const params = new URLSearchParams({ q: engine === '' ? query : `!${engine} ${query}`, format: 'json' });
  if (typeof request?.language === 'string' && request.language !== '') params.set('language', request.language);
  if (typeof request?.timeRange === 'string' && request.timeRange !== '') {
    params.set('time_range', request.timeRange);
  }
  if (Array.isArray(request?.categories) && request.categories.length > 0) {
    params.set('categories', request.categories.join(','));
  }
  const safeSearch = Number(request?.safeSearch);
  if (Number.isFinite(safeSearch) && safeSearch >= 0) params.set('safesearch', String(safeSearch));

  const endpoint = `${base}/search?${params.toString()}`;
  const guard = withTimeout(signal, request?.timeoutMs, 'RustXNG');
  const started = Date.now();

  let response;
  try {
    response = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      signal: guard.signal,
    });
  } catch (error) {
    const canceled = signal?.aborted === true;
    const timedOut = guard.timedOut();
    throw new WebSearchError(
      canceled
        ? 'RustXNG search was canceled'
        : timedOut
          ? `RustXNG did not answer within ${Number(request?.timeoutMs)} ms (${base})`
          : `RustXNG could not be reached: ${messageOf(error)}`,
      canceled ? WEB_ABORTED : WEB_PROVIDER_ERROR,
      { cause: error },
    );
  } finally {
    guard.cancel();
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new WebSearchError(
      `RustXNG answered HTTP ${response.status}: ${body.slice(0, 300)}`,
      WEB_PROVIDER_ERROR,
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new WebSearchError(
      `RustXNG returned a body that is not JSON: ${messageOf(error)}`,
      WEB_PROVIDER_ERROR,
      { cause: error },
    );
  }

  const normalized = normalizeRustxngPayload(payload);
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(request?.limit)) || RUSTXNG_DEFAULT_LIMIT));
  const sources = normalized.sources.slice(0, limit);
  const result = {
    sources,
    truncated: normalized.sources.length > sources.length,
    meta: { ...normalized.meta, elapsedMs: Date.now() - started, endpoint },
  };
  if (normalized.content !== undefined) result.content = normalized.content;
  return result;
}
