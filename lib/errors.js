/**
 * Failure vocabulary shared by every provider this plugin registers.
 *
 * `@deepseek-ai/dsh-web` exports its own `WebError`, but a third-party plugin
 * reaches host packages through the profile's own resolution: a bare import can
 * fail in a checkout that the Plugin Manager linked instead of copied. The web
 * seam's consumers route on `error.code`, not on the constructor, so a local
 * four-line class keeps the plugin loadable and behaves identically.
 */

/** A provider-side failure: the backend answered badly or not at all. */
export const WEB_PROVIDER_ERROR = 'WEB_PROVIDER_ERROR';
/** The caller cancelled the operation; never a backend fault. */
export const WEB_ABORTED = 'WEB_ABORTED';

/**
 * Provider failure carrying a machine-routable `code`.
 */
export class WebSearchError extends Error {
  /**
   * @param {string} message Human- and model-readable failure description.
   * @param {string} [code] Stable failure class (`WEB_PROVIDER_ERROR` / `WEB_ABORTED`).
   * @param {{ cause?: unknown }} [options] Standard `Error` options.
   */
  constructor(message, code = WEB_PROVIDER_ERROR, options) {
    super(message, options);
    this.name = 'WebSearchError';
    this.code = code;
  }
}

/** Collapse an unknown thrown value into a one-line message, keeping its cause. */
export function messageOf(error) {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
    return `${error.message}${cause}`;
  }
  return String(error);
}

/**
 * Read a config value that may be a live (volatile) reference.
 *
 * A schemastery field declared `.volatile()` reaches the plugin as `{ get() }`
 * instead of a plain value, because the host updates it in place without
 * remounting the plugin.
 *
 * @param {unknown} value Plain value or volatile reference.
 * @param {unknown} fallback Used when the value is `undefined` or the reference is empty.
 * @returns {unknown} The current value.
 */
export function readLive(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const current = value.get();
    return current === undefined ? fallback : current;
  }
  return value === undefined ? fallback : value;
}

/**
 * Resolve a per-operation timeout and link it to the caller's cancellation.
 *
 * A timeout is reported as {@link WEB_PROVIDER_ERROR}, never as `WEB_ABORTED`,
 * because the caller did not ask to stop and a chain may legitimately move on.
 *
 * @param {AbortSignal | undefined} signal The caller's signal.
 * @param {number} timeoutMs Milliseconds; `<= 0` disables the timer.
 * @param {string} label Backend name used in the timeout message.
 * @returns {{ signal: AbortSignal | undefined, cancel: () => void, timedOut: () => boolean, reason: () => unknown }}
 */
export function withTimeout(signal, timeoutMs, label) {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) {
    return { signal, cancel: () => {}, timedOut: () => false, reason: () => undefined };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // The reason is ours, so the transport error can be told apart from a
    // caller cancellation even when both surface as the same rejection shape.
    const reason = new WebSearchError(`${label} timed out after ${ms} ms`, WEB_PROVIDER_ERROR);
    controller.abort(reason);
  }, ms);
  timer.unref?.();

  const onAbort = () => controller.abort(signal?.reason);
  if (signal !== undefined) {
    if (signal.aborted === true) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    },
    timedOut: () => timedOut,
    reason: () => controller.signal.reason,
  };
}
