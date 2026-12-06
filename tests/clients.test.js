import assert from 'node:assert/strict';
import test from 'node:test';

import { errorOf, normalizeKagiPayload, toSource } from '../lib/kagi-client.js';
import { normalizeRustxngPayload } from '../lib/rustxng-client.js';
import { parseOrder } from '../lib/providers.js';
import { readLive } from '../lib/errors.js';

test('Kagi sources strip highlight markup and decode entities', () => {
  const source = toSource({
    url: 'https://example.com/a',
    title: '<strong>DeepSeek</strong> Harness &#39;guide&#39;',
    snippet: 'A &quot;quoted&quot; <strong>phrase</strong> &amp; more',
    time: '2026-11-21T03:04:05Z',
  });
  assert.equal(source.url, 'https://example.com/a');
  assert.equal(source.title, "DeepSeek Harness 'guide'");
  assert.equal(source.snippet, 'A "quoted" phrase & more');
  assert.equal(source.publishedAt, '2026-11-21T03:04:05.000Z');
});

test('Kagi rejects relative and non-http URLs', () => {
  assert.equal(toSource({ url: '/search?q=x', title: 'related' }), null);
  assert.equal(toSource({ url: 'javascript:alert(1)' }), null);
  assert.equal(toSource({ url: '' }), null);
  assert.equal(toSource(null), null);
});

test('Kagi falls back to the hostname when the title is empty', () => {
  const source = toSource({ url: 'https://example.com/page', title: '   ' });
  assert.equal(source.title, 'example.com');
  assert.equal(source.snippet, '');
});

test('Kagi omits publishedAt when time is missing or unparseable', () => {
  assert.equal(toSource({ url: 'https://example.com', title: 't' }).publishedAt, undefined);
  assert.equal(toSource({ url: 'https://example.com', title: 't', time: 'not a date' }).publishedAt, undefined);
});

test('Kagi normalization drops duplicate URLs and ignores other collections', () => {
  const payload = {
    data: {
      search: [
        { url: 'https://a.example', title: 'A' },
        { url: 'https://a.example', title: 'A again' },
        { url: 'https://b.example', title: 'B' },
      ],
      news: [{ url: 'https://news.example', title: 'ignored' }],
      related_search: [{ url: '/search?q=x', title: 'ignored' }],
    },
    meta: { trace: 'abc', ms: 12 },
  };
  const { sources, meta } = normalizeKagiPayload(payload);
  assert.deepEqual(sources.map((source) => source.url), ['https://a.example', 'https://b.example']);
  assert.equal(meta.trace, 'abc');
  assert.equal(meta.returned, 3);
});

test('Kagi reads both the documented error and the shipped errors envelope', () => {
  assert.equal(errorOf({ errors: [{ code: 'search.query_empty', message: 'Query cannot be empty' }] }),
    'search.query_empty: Query cannot be empty');
  assert.equal(errorOf({ error: [{ code: 'search.limit_invalid' }] }), 'search.limit_invalid');
  assert.equal(errorOf({ data: { search: [] } }), undefined);
  assert.equal(errorOf({}), undefined);
});

test('RustXNG normalization maps results and joins answers and infoboxes', () => {
  const payload = {
    query: 'q',
    results: [
      { url: 'https://a.example', title: 'A', content: 'snippet a', engine: 'mwmbl', publishedDate: '2026-11-21T00:00:00' },
      { url: 'https://a.example', title: 'dup' },
      { url: 'ftp://b.example', title: 'bad scheme' },
      { url: 'https://c.example', title: 'C', engines: ['fynd', 'mwmbl'] },
    ],
    answers: [{ answer: 'first answer' }],
    infoboxes: [{ content: 'a box' }, { content: 'first answer' }],
    unresponsive_engines: [['exaapi', 'Access denied']],
    suggestions: ['s1'],
    corrections: ['c1'],
  };
  const { sources, content, meta } = normalizeRustxngPayload(payload);
  assert.deepEqual(sources.map((source) => source.url), ['https://a.example', 'https://c.example']);
  assert.equal(sources[0].snippet, 'snippet a');
  assert.equal(sources[0].publishedAt, new Date('2026-11-21T00:00:00').toISOString());
  assert.equal(content, 'first answer\na box');
  assert.deepEqual(meta.engines, ['fynd', 'mwmbl']);
  assert.deepEqual(meta.unresponsiveEngines, ['exaapi: Access denied']);
});

test('RustXNG normalization tolerates an empty or shapeless payload', () => {
  assert.deepEqual(normalizeRustxngPayload({}).sources, []);
  assert.deepEqual(normalizeRustxngPayload(null).sources, []);
  assert.equal(normalizeRustxngPayload({}).content, undefined);
});

test('parseOrder keeps known backends, deduplicates, and ignores typos', () => {
  assert.deepEqual(parseOrder('rustxng,kagi'), ['rustxng', 'kagi']);
  assert.deepEqual(parseOrder('kagi'), ['kagi']);
  assert.deepEqual(parseOrder('KAGI, kagi , RustXNG'), ['kagi', 'rustxng']);
  assert.deepEqual(parseOrder('bogus'), ['rustxng', 'kagi']);
  assert.deepEqual(parseOrder(undefined), ['rustxng', 'kagi']);
  assert.deepEqual(parseOrder(''), ['rustxng', 'kagi']);
});

test('readLive unwraps a volatile reference and keeps a plain value', () => {
  assert.equal(readLive({ get: () => 'live' }, 'fallback'), 'live');
  assert.equal(readLive('plain', 'fallback'), 'plain');
  assert.equal(readLive(undefined, 'fallback'), 'fallback');
  assert.equal(readLive({ get: () => undefined }, 'fallback'), 'fallback');
});
