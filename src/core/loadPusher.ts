import { config } from "../config.js";
import { raiseError } from "../raiseError.js";
import type { PusherConstructor } from "../types.js";

/**
 * Resolve the `Pusher` constructor: `config.loadPusher`, then a global
 * `Pusher` (script tag, or `window.Pusher` as Laravel sets it), then the
 * optional peer. The global comes before the import because a buildless page
 * cannot resolve the bare specifier.
 */
export async function loadPusher(): Promise<PusherConstructor> {
  // A loader may hand back the module, as `import()` does.
  if (config.loadPusher) return pickConstructor(await config.loadPusher());

  const fromGlobal = (globalThis as { Pusher?: unknown }).Pusher;
  if (typeof fromGlobal === "function") return fromGlobal as PusherConstructor;

  return pickConstructor(await import("pusher-js"));
}

/** pusher-js ships UMD, so the interop shape depends on the bundler. */
export function pickConstructor(module: unknown): PusherConstructor {
  let candidate: any = module;
  for (let depth = 0; depth < 3 && candidate; depth++) {
    if (typeof candidate === "function") return candidate as PusherConstructor;
    candidate = candidate.default ?? candidate.Pusher;
  }
  return raiseError("pusher-js did not export a constructor.");
}
