import { raiseError } from "./raiseError.js";
import type { IConfig, IWritableConfig, PusherLoader } from "./types.js";

interface IInternalConfig {
  tagNames: { pusherChannel: string };
  loadPusher: PusherLoader | null;
}

const _config: IInternalConfig = {
  tagNames: { pusherChannel: "pusher-channel" },
  loadPusher: null,
};

export const config: IConfig = _config;

export function getConfig(): IConfig {
  return Object.freeze({
    tagNames: Object.freeze({ ..._config.tagNames }),
    loadPusher: _config.loadPusher,
  });
}

/** A checked partial config. An omitted field is `undefined`. */
export interface ConfigUpdate {
  readonly tagName?: string;
  readonly loadPusher?: PusherLoader;
}

/** Partial update: omitted (or `undefined`) fields keep their current value. */
export function setConfig(partial: IWritableConfig): void {
  applyConfig(checkConfig(partial));
}

/**
 * Check a partial config without writing anything. Each field is read once,
 * so the values checked are the values written.
 */
export function checkConfig(partial: IWritableConfig): ConfigUpdate {
  const tagName: unknown = partial.tagNames?.pusherChannel;
  if (tagName !== undefined) {
    // Reject here rather than inside customElements.define(), which would
    // report the problem far from the call that caused it.
    if (typeof tagName !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(tagName)) {
      raiseError(
        "setConfig(): `tagNames.pusherChannel` must be a valid lower-case custom element name; " +
        `got ${JSON.stringify(tagName)}.`,
      );
    }
  }
  const loadPusher: unknown = partial.loadPusher;
  if (loadPusher !== undefined && typeof loadPusher !== "function") {
    raiseError("setConfig(): `loadPusher` must be a function.");
  }
  return { tagName: tagName as string | undefined, loadPusher: loadPusher as PusherLoader | undefined };
}

/** Write a checked update. */
export function applyConfig({ tagName, loadPusher }: ConfigUpdate): void {
  if (tagName !== undefined) _config.tagNames.pusherChannel = tagName;
  if (loadPusher !== undefined) _config.loadPusher = loadPusher;
}
