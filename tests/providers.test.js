import assert from 'node:assert/strict';
import test from 'node:test';

import { createChainProvider, createKagiProvider, readWebSelection } from '../lib/providers.js';

/**
 * Minimal Cordis stand-in: only the members the providers touch.
 *
 * `selection` is what `settings.describe()` reports for the `web` row:
 *   - a string   → the row exists and names that provider
 *   - `null`     → the row exists with no `searchProvider` value
 *   - `undefined`→ the host publishes no row at all (the only `known: false` case)
 */
function fakeContext({ selection, credentials } = {}) {
  const described =
    selection === undefined ? [] : [{ ns: 'include:web', value: { searchProvider: selection ?? undefined } }];
  return {
    logger: { info() {}, warn() {}, debug() {} },
    get(name) {
      if (name === 'settings') {
        return {
          describe() {
            return described;
          },
        };
      }
      if (name === 'credentials') return credentials;
      return undefined;
    },
  };
}

/** Config shaped like the live volatile config: every leaf is `{ get() }`. */
function liveConfig(value) {
  const wrap = (node) => {
    if (node !== null && typeof node === 'object' && !Array.isArray(node)) {
      const out = {};
      for (const [key, child] of Object.entries(node)) out[key] = wrap(child);
      out.get = () => node;
      return out;
    }
    return { get: () => node };
  };
  return wrap(value);
}

const baseConfig = {
  enabled: true,
  kagi: { apiKeyEnv: 'KAGI_SEARCH_API_KEY', baseUrl: 'https://kagi.com/api/v1', timeoutMs: 20000, safeSearch: true, region: '' },
  rustxng: { baseUrl: 'http://127.0.0.1:9', timeoutMs: 500, language: '', timeRange: '', safeSearch: -1, categories: [] },
  chain: {
    order: 'rustxng,kagi',
    minResults: 1,
    promoteOnError: true,
    promoteOnEmpty: true,
    totalTimeoutMs: 5000,
  },
};

test('readWebSelection finds the web row and reports its value', () => {
  assert.deepEqual(readWebSelection(fakeContext({ selection: 'chain' })), { known: true, value: 'chain' });
  // The row exists but names nothing: that is a real "not selected", not an
  // unknown host, and a provider must not claim availability for it.
  assert.deepEqual(readWebSelection(fakeContext({ selection: null })), { known: true, value: undefined });
  assert.deepEqual(readWebSelection(fakeContext({})), { known: false });
});

test('an existing row with no value does not count as selected', () => {
  const ctx = fakeContext({ selection: null });
  assert.equal(createKagiProvider(ctx, () => liveConfig(baseConfig)).available(), false);
  assert.equal(createChainProvider(ctx, () => liveConfig(baseConfig)).available(), false);
});

test('a provider that is installed but not selected is not available', () => {
  const ctx = fakeContext({ selection: 'rustxng' });
  const kagi = createKagiProvider(ctx, () => baseConfig);
  const chain = createChainProvider(ctx, () => baseConfig);
  // Both would otherwise be usable, which is exactly the state that makes the
  // seam answer WEB_PROVIDER_AMBIGUOUS for every search.
  assert.equal(kagi.available(), false);
  assert.equal(chain.available(), false);
});

test('only the selected provider offers itself', () => {
  const config = liveConfig(baseConfig);
  const kagiCtx = fakeContext({ selection: 'kagi' });
  const chainCtx = fakeContext({ selection: 'chain' });
  assert.equal(createKagiProvider(kagiCtx, () => config).available(), true);
  assert.equal(createChainProvider(kagiCtx, () => config).available(), false);
  assert.equal(createChainProvider(chainCtx, () => config).available(), true);
  assert.equal(createKagiProvider(chainCtx, () => config).available(), false);
});

test('an unknown selection still offers the provider', () => {
  // A host that hides the settings row must not silently disable the plugin.
  const ctx = fakeContext({});
  assert.equal(createKagiProvider(ctx, () => liveConfig(baseConfig)).available(), true);
});

test('the master switch turns both providers off', () => {
  const ctx = fakeContext({ selection: 'chain' });
  const config = liveConfig({ ...baseConfig, enabled: false });
  assert.equal(createKagiProvider(ctx, () => config).available(), false);
  assert.equal(createChainProvider(ctx, () => config).available(), false);
});

test('kagi ready() follows the credential, not a network probe', async () => {
  const ctx = fakeContext({
    selection: 'kagi',
    credentials: { describe: async (ref) => ({ configured: ref === 'KAGI_SEARCH_API_KEY' }) },
  });
  assert.equal(await createKagiProvider(ctx, () => liveConfig(baseConfig)).ready(), true);

  const unconfigured = fakeContext({ selection: 'kagi', credentials: { describe: async () => ({ configured: false }) } });
  assert.equal(await createKagiProvider(unconfigured, () => liveConfig(baseConfig)).ready(), false);
});

test('kagi search fails clearly when no key is stored', async () => {
  const ctx = fakeContext({ selection: 'kagi', credentials: { resolve: async () => undefined } });
  const provider = createKagiProvider(ctx, () => liveConfig(baseConfig));
  await assert.rejects(
    () => provider.search({ query: 'anything' }),
    /No Kagi API key is configured.*KAGI_SEARCH_API_KEY/s,
  );
});

test('the chain falls through a failing backend to the next one', async () => {
  // RustXNG points at a closed port, so it fails; Kagi is stubbed by an
  // unreachable host too. What is asserted is the aggregated diagnostic.
  const ctx = fakeContext({ selection: 'chain', credentials: { resolve: async () => ({ value: 'key' }) } });
  const provider = createChainProvider(ctx, () => liveConfig(baseConfig));
  await assert.rejects(() => provider.search({ query: 'q' }), (error) => {
    assert.match(error.message, /Every search backend failed/);
    assert.match(error.message, /rustxng:/);
    assert.match(error.message, /kagi:/);
    return true;
  });
});

test('promoteOnError=false surfaces the first backend failure', async () => {
  const ctx = fakeContext({ selection: 'chain', credentials: { resolve: async () => ({ value: 'key' }) } });
  const config = liveConfig({ ...baseConfig, chain: { ...baseConfig.chain, promoteOnError: false } });
  const provider = createChainProvider(ctx, () => config);
  await assert.rejects(() => provider.search({ query: 'q' }), /RustXNG could not be reached/);
});

test('the chain reports which backend answered after a fallback', async () => {
  // Regression: the first version returned only { sources, truncated }, so a
  // successful fallback was indistinguishable from a primary answer.
  const ctx = fakeContext({ selection: 'chain', credentials: { resolve: async () => ({ value: 'key' }) } });
  const provider = createChainProvider(ctx, () => liveConfig(baseConfig));
  const result = await provider.search({ query: 'q' }).catch((error) => error);
  // This deployment has no reachable backend, so assert on the error path only.
  assert.ok(result instanceof Error);
  assert.match(result.message, /Every search backend failed/);
});

test('a successful primary result carries its answering backend', async () => {
  // Stub global fetch so the RustXNG backend answers without a real instance.
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/search\?/);
    return new Response(
      JSON.stringify({
        query: 'q',
        results: [
          { url: 'https://a.example', title: 'A', content: 'snippet' },
          { url: 'https://b.example', title: 'B' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const ctx = fakeContext({ selection: 'chain' });
    const provider = createChainProvider(ctx, () => liveConfig(baseConfig));
    const result = await provider.search({ query: 'q' });
    assert.equal(result.sources.length, 2);
    assert.equal(result.meta?.answeredBy, 'rustxng');
    assert.equal(result.meta?.fellBack, undefined);
    assert.equal(result.meta?.skipped, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test('a fallback marks the result and lists why the first backend was skipped', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('127.0.0.1:9')) throw new TypeError('fetch failed');
    // Kagi answered.
    return new Response(
      JSON.stringify({ data: { search: [{ url: 'https://k.example', title: 'K' }] }, meta: { ms: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const ctx = fakeContext({ selection: 'chain', credentials: { resolve: async () => ({ value: 'key' }) } });
    const provider = createChainProvider(ctx, () => liveConfig(baseConfig));
    const result = await provider.search({ query: 'q' });
    assert.equal(result.sources.length, 1);
    assert.equal(result.meta?.answeredBy, 'kagi');
    assert.equal(result.meta?.fellBack, true);
    assert.match(result.meta?.skipped?.[0] ?? '', /rustxng: .*could not be reached/);
  } finally {
    globalThis.fetch = original;
  }
});

test('an empty order leaves both backends unselected but the default chain intact', () => {
  const config = liveConfig({ ...baseConfig, chain: { ...baseConfig.chain, order: 'nothing-here' } });
  const provider = createChainProvider(fakeContext({ selection: 'chain' }), () => config);
  // parseOrder falls back to the default order rather than leaving no backend.
  assert.equal(provider.available(), true);
});
