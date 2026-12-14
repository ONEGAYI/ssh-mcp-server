/**
 * Tracked ZCode extension entry for ssh-mcp-server.
 *
 * The host requires `extension.main` to exist in the installed plugin root.
 * `build/` is gitignored and produced by the plugin setup skill, so this pure
 * ESM wrapper is always present and dynamically imports the compiled entry
 * `../build/extension/main.js`.
 *
 * When the build output is missing (fresh install before `npm run build`),
 * the wrapper logs a diagnostic and retries the import with bounded
 * exponential backoff while the extension remains active. It never calls
 * `process.exit`.
 *
 * Note on `extension.engines.zcode`: the manifest declares `^1.3.0`, which is
 * compatible with the ZCode 4.2.0 host `EXTENSION_API_VERSION = "1.4.0"` and
 * covers `sessions.sendToSession` (introduced in extension API 1.3.0).
 * ZCode 4.2.1 source is not available in this repository, so the host API
 * version and sendToSession behavior must be re-verified in the real 4.2.1
 * environment.
 */

const DEFAULT_TARGET = new URL('../build/extension/main.js', import.meta.url).href;
const DEFAULT_RETRY_BASE_MS = 2000;
const DEFAULT_RETRY_MAX_MS = 30000;

function contextLog(ctx, level, message) {
  try {
    const logger = ctx && typeof ctx === 'object' ? ctx.log : undefined;
    const fn = logger && typeof logger === 'object' ? logger[level] : undefined;
    if (typeof fn === 'function') {
      fn.call(logger, message);
      return true;
    }
  } catch {
    // Logging must never break activation or retries.
  }
  return false;
}

function defaultLog(level, message) {
  try {
    if (level === 'error' && typeof console.error === 'function') console.error(message);
    else if (typeof console.warn === 'function') console.warn(message);
  } catch {
    // Ignore console failures in the extension utility process.
  }
}

function errorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}

/**
 * Create an entry controller. Exported for tests; the real plugin entry below
 * uses the default target and timers.
 */
export function createExtensionEntry(options = {}) {
  const targetUrl = options.targetUrl ?? DEFAULT_TARGET;
  const importModule = options.importModule ?? (url => import(url));
  const retryBaseMs = Number.isFinite(options.retryBaseMs) && options.retryBaseMs > 0
    ? options.retryBaseMs
    : DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = Number.isFinite(options.retryMaxMs) && options.retryMaxMs >= retryBaseMs
    ? options.retryMaxMs
    : Math.max(retryBaseMs, DEFAULT_RETRY_MAX_MS);
  const setTimeoutFn = options.setTimeout ?? ((callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  });
  const clearTimeoutFn = options.clearTimeout ?? (handle => clearTimeout(handle));
  const log = typeof options.log === 'function' ? options.log : defaultLog;

  let generation = 0;
  let activeContext;
  let innerModule;
  let retryTimer;
  let retryDelayMs = retryBaseMs;
  let stopped = true;
  let activationPromise;

  function logForContext(level, message) {
    if (!contextLog(activeContext, level, message)) {
      try { log(level, message); } catch { /* ignore */ }
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== undefined) {
      try { clearTimeoutFn(retryTimer); } catch { /* ignore */ }
      retryTimer = undefined;
    }
  }

  function scheduleRetry(gen) {
    if (stopped || gen !== generation || retryTimer !== undefined) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(retryMaxMs, Math.max(retryBaseMs, retryDelayMs * 2));
    retryTimer = setTimeoutFn(() => {
      retryTimer = undefined;
      if (stopped || gen !== generation) return;
      void attemptLoad(gen, false).catch(error => {
        logForContext('error', `ssh-mcp extension activation failed: ${errorMessage(error)}`);
      });
    }, delay);
  }

  function resolveExports(mod) {
    const source = mod && typeof mod === 'object' && mod.activate === undefined && mod.default && typeof mod.default === 'object'
      ? mod.default
      : mod;
    const activateFn = source && typeof source.activate === 'function' ? source.activate : undefined;
    const deactivateFn = source && typeof source.deactivate === 'function' ? source.deactivate : undefined;
    return { activateFn, deactivateFn };
  }

  async function attemptLoad(gen, propagateInnerError) {
    let mod;
    try {
      mod = await importModule(targetUrl);
    } catch (error) {
      if (stopped || gen !== generation) return;
      const delay = retryDelayMs;
      logForContext(
        'warn',
        `ssh-mcp extension build output is not ready (${errorMessage(error)}); retrying in ${delay}ms. Run the plugin setup skill to build.`,
      );
      scheduleRetry(gen);
      return;
    }
    if (stopped || gen !== generation) return;
    clearRetryTimer();
    const { activateFn } = resolveExports(mod);
    if (!activateFn) {
      logForContext('error', 'ssh-mcp extension build output does not export activate');
      return;
    }
    innerModule = mod;
    retryDelayMs = retryBaseMs;
    try {
      await activateFn(activeContext);
    } catch (error) {
      logForContext('error', `ssh-mcp extension activation failed: ${errorMessage(error)}`);
      if (propagateInnerError) throw error;
    }
  }

  return {
    async activate(ctx) {
      activeContext = ctx;
      stopped = false;
      if (innerModule) {
        const { activateFn } = resolveExports(innerModule);
        if (activateFn) await activateFn(ctx);
        return;
      }
      if (activationPromise) return activationPromise;
      const gen = ++generation;
      retryDelayMs = retryBaseMs;
      const promise = attemptLoad(gen, true);
      activationPromise = promise;
      try {
        await promise;
      } finally {
        if (activationPromise === promise) activationPromise = undefined;
      }
    },

    async deactivate() {
      stopped = true;
      generation++;
      clearRetryTimer();
      retryDelayMs = retryBaseMs;
      const mod = innerModule;
      innerModule = undefined;
      const ctx = activeContext;
      activeContext = undefined;
      activationPromise = undefined;
      if (!mod) return;
      const { deactivateFn } = resolveExports(mod);
      if (!deactivateFn) return;
      try {
        await deactivateFn(ctx);
      } catch (error) {
        try { log('warn', `ssh-mcp extension deactivation failed: ${errorMessage(error)}`); } catch { /* ignore */ }
      }
    },
  };
}

const entry = createExtensionEntry();

export function activate(ctx) {
  return entry.activate(ctx);
}

export function deactivate() {
  return entry.deactivate();
}

export default { activate, deactivate };
