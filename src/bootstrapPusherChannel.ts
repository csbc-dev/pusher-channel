import { applyConfig, checkConfig, config } from "./config.js";
import { registerComponents } from "./registerComponents.js";
import type { IWritableConfig } from "./types.js";

/**
 * Apply an optional config and register `<pusher-channel>`. A registered tag
 * cannot be renamed, so `setConfig` is not exported: configure here, once.
 * The config is written only after the element is registered under its tag,
 * so a call that throws changes nothing (SPEC 2.5).
 */
export function bootstrapPusherChannel(userConfig?: IWritableConfig): void {
  const update = userConfig ? checkConfig(userConfig) : {};
  registerComponents(update.tagName ?? config.tagNames.pusherChannel);
  applyConfig(update);
}
