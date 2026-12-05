import { PusherChannel } from "./components/PusherChannel.js";
import { config } from "./config.js";
import { raiseError } from "./raiseError.js";

/**
 * Register the element under `tagName`, or verify that the tag already
 * belongs to this constructor. A silent skip would hide a duplicate install.
 * The registry takes a constructor once, so the tag cannot change after that
 * (SPEC 2.5).
 */
export function registerComponents(tagName: string): void {
  const existing = customElements.get(tagName);
  if (existing === PusherChannel) return;
  // bootstrapPusherChannel() writes a tag only once the element is registered
  // under it, so a registered element is under the configured tag.
  // customElements.getName() would tell too, but older browsers lack it.
  const registered = config.tagNames.pusherChannel;
  if (customElements.get(registered) === PusherChannel) {
    raiseError(
      `registerComponents(): the element is already registered as "${registered}" and cannot be renamed to "${tagName}". ` +
      "Pass the tag name to the first call of bootstrapPusherChannel(), which the /auto entry also makes.",
    );
  }
  if (existing) {
    raiseError(
      `registerComponents(): tag "${tagName}" is already registered with a different constructor. ` +
      "Remove the duplicate copy of @csbc-dev/pusher-channel or pick another tag name.",
    );
  }
  customElements.define(tagName, PusherChannel);
}
