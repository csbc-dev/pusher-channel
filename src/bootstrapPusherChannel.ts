import { setConfig } from "./config.js";
import { registerComponents } from "./registerComponents.js";
import type { IWritableConfig } from "./types.js";

/**
 * Apply an optional config and register `<pusher-channel>`. A registered tag
 * cannot be renamed, so `setConfig` is not exported: configure here, once.
 */
export function bootstrapPusherChannel(userConfig?: IWritableConfig): void {
  if (userConfig) setConfig(userConfig);
  registerComponents();
}
