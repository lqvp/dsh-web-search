/**
 * dsh-web-search — Kagi and a RustXNG → Kagi fallback chain on the Harness web seam.
 *
 * Registers two `ctx.web` search providers and nothing else:
 *
 *   `kagi`   Kagi Search API v1 alone. Pick it with `web.searchProvider: kagi`.
 *   `chain`  RustXNG first, Kagi only when RustXNG fails or comes back thin.
 *            Pick it with `web.searchProvider: chain`.
 *
 * Selecting one is deployment configuration, not plugin state, so this plugin
 * never writes `web.searchProvider` itself: a plugin that takes the field over
 * fights the user's own choice on the Web search settings page and, when the
 * host refuses plugin-initiated settings writes during load, leaves the field
 * pointing at a provider it does not serve.
 *
 * DSH itself is never patched: this uses only `ctx.web.registerSearchProvider()`
 * and ordinary configuration.
 *
 * @module dsh-web-search
 */

import { schemaStatus, Config } from './lib/config.js';
import { CHAIN_PROVIDER_ID, KAGI_PROVIDER_ID, createChainProvider, createKagiProvider } from './lib/providers.js';
import { readLive } from './lib/errors.js';

/** Cordis plugin name; must match the loader row id in `cordis.patch.yml`. */
export const name = 'dsh-web-search';

/**
 * `web` is the whole point of the plugin, so it is a hard dependency.
 * `credentials` and `settings` are reached through `ctx.get()` and stay optional.
 */
export const inject = ['web'];

export { Config };

/** Providers registered by the most recent mount, exposed for diagnostics. */
export const state = { registered: [], error: undefined };

/**
 * Mount the plugin.
 *
 * @param {object} ctx Cordis context.
 * @param {object} config Live config (volatile fields read through `.get()`).
 */
export function apply(ctx, config) {
  const getConfig = () => {
    const value = typeof config?.get === 'function' ? config.get() : config;
    return value ?? {};
  };
  const log = (message) => {
    try {
      if (readLive(getConfig()?.debug, false) === true) ctx.logger?.debug?.(message);
    } catch {
      /* logging must never break a search */
    }
  };

  state.registered = [];
  state.error = undefined;

  if (readLive(getConfig()?.enabled, true) !== true) {
    ctx.logger?.info?.('[web-search] disabled by configuration; no provider registered');
    return;
  }

  const providers = [
    createKagiProvider(ctx, getConfig),
    createChainProvider(ctx, getConfig),
  ];

  for (const provider of providers) {
    try {
      // The registration is scoped to this fiber: disposing the plugin row
      // unregisters the provider through the returned disposer.
      ctx.web.registerSearchProvider(provider);
      state.registered.push(provider.id);
      log(`[web-search] registered provider "${provider.id}"`);
    } catch (error) {
      // A duplicate id means another plugin already serves it; that is worth a
      // warning, but it must not take the remaining provider down with it.
      const message = `failed to register the "${provider.id}" search provider: ${
        error instanceof Error ? error.message : String(error)
      }`;
      state.error = message;
      ctx.logger?.warn?.(`[web-search] ${message}`);
    }
  }

  ctx.logger?.info?.(
    `[web-search] registered ${state.registered.length} search provider(s): ${state.registered.join(', ') || 'none'}` +
      (schemaStatus.loaded ? '' : ` (settings schema unavailable: ${schemaStatus.error ?? 'unknown'})`),
  );
}

export { CHAIN_PROVIDER_ID, KAGI_PROVIDER_ID };
