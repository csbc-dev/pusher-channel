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

/** Partial update: omitted (or `undefined`) fields keep their current value. */
export function setConfig(partial: IWritableConfig): void {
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
  // Validate everything before writing anything.
  if (tagName !== undefined) _config.tagNames.pusherChannel = tagName as string;
  if (loadPusher !== undefined) _config.loadPusher = loadPusher as PusherLoader;
}
