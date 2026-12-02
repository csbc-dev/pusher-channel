import { PusherChannel } from "./components/PusherChannel.js";
import { config } from "./config.js";
import { raiseError } from "./raiseError.js";

/**
 * Register the element, or verify that the tag already belongs to this
 * constructor. A silent skip would hide a duplicate install.
 */
export function registerComponents(): void {
  const tagName = config.tagNames.pusherChannel;
  const existing = customElements.get(tagName);
  if (existing === PusherChannel) return;
  if (existing) {
    raiseError(
      `registerComponents(): tag "${tagName}" is already registered with a different constructor. ` +
      "Remove the duplicate copy of @csbc-dev/pusher-channel or pick another tag name.",
    );
  }
  customElements.define(tagName, PusherChannel);
}
