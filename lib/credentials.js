/**
 * Credential lookup for the Kagi API key.
 *
 * The key is never stored in configuration: the config names a credential
 * *reference* (`KAGI_SEARCH_API_KEY`), and the value is resolved through the
 * credentials service on every operation. That per-operation read is what makes
 * a key rotated in `~/.dsh/.credentials.yaml` or the settings page reach the
 * next search without restarting the plugin.
 *
 * The seams below are reached through `ctx.get()` so that a host mounting no
 * credentials service still loads the plugin, and so that a linked checkout
 * never needs a bare import the profile cannot resolve.
 */

/** Grammar the credentials service accepts for a reference name. */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Resolve the value behind a credential reference.
 *
 * Order matches the host's own `resolveCredentialRef`: the credentials service
 * when it is mounted, otherwise the launch environment (process env and the
 * harness `.env` layers). An empty value counts as absent.
 *
 * @param {object} ctx Cordis context.
 * @param {string} name Reference name, e.g. `KAGI_SEARCH_API_KEY`.
 * @returns {Promise<string | undefined>} The value, or `undefined` when unconfigured.
 */
export async function resolveCredential(ctx, name) {
  const ref = String(name ?? '').trim();
  if (!REF_PATTERN.test(ref)) return undefined;
  try {
    const credentials = ctx.get('credentials');
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(ref);
      const value = resolved?.value;
      return typeof value === 'string' && value !== '' ? value : undefined;
    }
  } catch {
    /* An unreadable store reads as "no key"; search() turns that into a clear error. */
    return undefined;
  }
  const ambient = process.env[ref];
  return typeof ambient === 'string' && ambient !== '' ? ambient : undefined;
}

/**
 * Report whether a reference holds a value, without reading the secret.
 *
 * Used by `ready()`, which the seam requires to answer from configuration only
 * and never from a network call.
 *
 * @param {object} ctx Cordis context.
 * @param {string} name Reference name.
 * @returns {Promise<boolean>} Whether a value is stored.
 */
export async function credentialConfigured(ctx, name) {
  const ref = String(name ?? '').trim();
  if (!REF_PATTERN.test(ref)) return false;
  try {
    const credentials = ctx.get('credentials');
    if (credentials !== undefined && typeof credentials.describe === 'function') {
      const described = await credentials.describe(ref);
      return described?.configured === true;
    }
  } catch {
    return false;
  }
  const ambient = process.env[ref];
  return typeof ambient === 'string' && ambient !== '';
}
