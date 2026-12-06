/**
 * Settings schema for the hybrid search plugin.
 *
 * `@deepseek-ai/schemastery` normally resolves because the host maps it into
 * the profile's runtime resolution. A checkout that the Plugin Manager *links*
 * instead of copying resolves to its real path outside the profile, where the
 * bare specifier can fail, so the same two-step lookup `dsh-rustxng` uses is
 * kept here: profile-local first, then the running installation.
 */

import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Outcome of the schema lookup, surfaced in diagnostics. */
export const schemaStatus = { loaded: false, via: '(not attempted)', error: undefined };

/**
 * Bases to try when resolving a package the host provides.
 *
 * `process.argv[1]` alone is not enough: a Linux npm-global install puts the
 * launcher at `<prefix>/bin/dsh`, a symlink into `<prefix>/lib/node_modules`,
 * so resolving from the symlink looks for `<prefix>/bin/node_modules`. The
 * real path of the entry point and this module's own file are tried as well.
 *
 * @param {string} [entry] Entry point to start from; defaults to `process.argv[1]`.
 * @returns {string[]} Distinct absolute paths, most specific first.
 */
export function hostResolutionBases(entry = process.argv[1]) {
  const bases = [];
  if (typeof entry === 'string' && entry !== '') {
    bases.push(entry);
    try {
      const real = realpathSync(entry);
      if (real !== entry) bases.push(real);
    } catch {
      /* an entry point that cannot be resolved contributes no base */
    }
  }
  try {
    bases.push(fileURLToPath(import.meta.url));
  } catch {
    /* a non-file module (a bundler) contributes no base */
  }
  return [...new Set(bases)];
}

/**
 * Import a host-provided package through the running Harness's resolution.
 *
 * @param {string} specifier Bare specifier, e.g. `@deepseek-ai/schemastery`.
 * @returns {Promise<{ module: object, resolved: string, base: string }>} The imported module.
 */
export async function importFromHost(specifier) {
  let lastError;
  for (const base of hostResolutionBases()) {
    try {
      const hostRequire = createRequire(pathToFileURL(base));
      const resolved = hostRequire.resolve(specifier);
      const module = await import(pathToFileURL(resolved).href);
      return { module, resolved, base };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`no resolution base for ${specifier}`);
}

/** Load the schema builder: profile-local first, then through the host installation. */
async function loadSchemaModule() {
  try {
    const module = await import('@deepseek-ai/schemastery');
    schemaStatus.loaded = true;
    schemaStatus.via = 'plugin-local';
    return module.default ?? module;
  } catch (error) {
    schemaStatus.error = String(error?.code ?? error?.message ?? error);
  }
  try {
    const { module, resolved } = await importFromHost('@deepseek-ai/schemastery');
    const candidate = module.default ?? module;
    schemaStatus.loaded = true;
    schemaStatus.via = `host (${resolved})`;
    schemaStatus.error = undefined;
    return candidate;
  } catch (error) {
    schemaStatus.error = `${schemaStatus.error ?? ''} / host fallback: ${String(error?.message ?? error)}`;
    return undefined;
  }
}

/**
 * Build the config schema.
 *
 * Every field the settings page must edit is `.volatile()`: the settings
 * service only lists a row whose schema has a volatile field, and a volatile
 * field is read as `config.field.get()` on each operation, so an edit takes
 * effect on the next search without remounting the plugin.
 *
 * @returns {Promise<object | undefined>} The schemastery object, or `undefined` when unavailable.
 */
export async function loadConfigSchema() {
  const z = await loadSchemaModule();
  if (z === undefined) return undefined;
  return z.object({
    /** Master switch: false unregisters both providers. */
    enabled: z.boolean().default(true).volatile().description('Offer the Kagi and chain search providers.'),

    /** Verbose plugin logging; the log line lands in the DSH debug log. */
    debug: z.boolean().default(false).volatile().description('Log provider activity to the DSH debug log.'),

    /** Kagi Search API v1 settings. */
    kagi: z.object({
      /** Credential reference resolved on every search, never a stored literal. */
      apiKeyEnv: z
        .string()
        .default('KAGI_SEARCH_API_KEY')
        .volatile()
        .description('Credential reference holding the Kagi API key (kagi.com/api/keys).'),
      /** API base; `/search` is appended. */
      baseUrl: z
        .string()
        .default('https://kagi.com/api/v1')
        .volatile()
        .description('Kagi Search API base URL.'),
      /** Local cap around one request, in milliseconds. */
      timeoutMs: z
        .number()
        .default(20000)
        .volatile()
        .description('Timeout for one Kagi request, in milliseconds.'),
      /** `filters.safe_search`; Kagi defaults to true. */
      safeSearch: z
        .boolean()
        .default(true)
        .volatile()
        .description('Ask Kagi for safe results (filters.safe_search).'),
      /** `filters.region`; empty leaves Kagi's default. */
      region: z
        .string()
        .default('')
        .volatile()
        .description('Kagi region filter such as jp or us. Empty leaves the account default.'),
    }),

    /** RustXNG instance settings. */
    rustxng: z.object({
      /** Instance address; the empty string removes RustXNG from the chain. */
      baseUrl: z
        .string()
        .default('http://100.66.232.115:29483')
        .volatile()
        .description('Address of the RustXNG instance. Empty removes it from the chain.'),
      /** Local cap around one request, in milliseconds. */
      timeoutMs: z
        .number()
        .default(8000)
        .volatile()
        .description('Timeout for one RustXNG request, in milliseconds.'),
      /** RustXNG `language`; empty leaves the instance default. */
      language: z.string().default('').volatile().description('Search language such as ja or en.'),
      /** RustXNG `time_range`; empty leaves the instance default. */
      timeRange: z.string().default('').volatile().description('day / week / month / year, or empty.'),
      /** RustXNG `safesearch`; -1 leaves the instance default. */
      safeSearch: z
        .number()
        .default(-1)
        .volatile()
        .description('Safe search level: -1 instance default, 0 / 1 / 2 force a level.'),
      /** RustXNG `categories`; empty leaves the instance default. */
      categories: z.array(z.string()).default([]).volatile().description('Limit to these RustXNG categories.'),
    }),

    /** Fallback chain behaviour. */
    chain: z.object({
      /** Backend order; the first that satisfies `minResults` wins. */
      order: z
        .string()
        .default('rustxng,kagi')
        .volatile()
        .description('Comma-separated backend order, e.g. rustxng,kagi.'),
      /** How many sources a backend must return to stop the chain. */
      minResults: z
        .number()
        .default(1)
        .volatile()
        .description('Sources a backend must return to count as success. 1 means only empty results fail over.'),
      /** Move to the next backend when one throws. */
      promoteOnError: z
        .boolean()
        .default(true)
        .volatile()
        .description('Try the next backend when one fails.'),
      /** Move to the next backend when one returns fewer than `minResults`. */
      promoteOnEmpty: z
        .boolean()
        .default(true)
        .volatile()
        .description('Try the next backend when one returns too few results.'),
      /** Wall-clock budget for the whole chain, in milliseconds. */
      totalTimeoutMs: z
        .number()
        .default(30000)
        .volatile()
        .description('Timeout for the whole chain, in milliseconds.') ,
    }),
  });
}

export const Config = await loadConfigSchema();
