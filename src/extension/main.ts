import { ExtensionWakeEngine, type ExtensionContextLike, type ExtensionWakeEngineOptions } from "./engine.js";

/**
 * Compiled extension entry loaded by the tracked `extension/index.js` wrapper.
 *
 * Host contract: ESM exports `activate(ctx)` and `deactivate()`.
 * `ExtensionWakeEngineOptions` on activate is used by tests to inject stateDir,
 * clock and service client fakes; the real host only passes `ctx`.
 * Real ZCode 4.2.1 host behavior (grant dialog, cold-session wake,
 * sendToSession source badge, forbidden remote-workspace sessions) remains a
 * manual acceptance item.
 */
let activeEngine: ExtensionWakeEngine | undefined;

export async function activate(ctx: unknown, options: ExtensionWakeEngineOptions = {}): Promise<void> {
  if (activeEngine) {
    const previous = activeEngine;
    activeEngine = undefined;
    await previous.stop().catch(() => undefined);
  }
  const engine = new ExtensionWakeEngine(ctx as ExtensionContextLike, options);
  activeEngine = engine;
  await engine.start();
}

export async function deactivate(): Promise<void> {
  const engine = activeEngine;
  activeEngine = undefined;
  if (engine) await engine.stop();
}
