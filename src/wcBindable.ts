import type { IWcBindable, IWcBindableInput } from "./types.js";

/** A declaration is shared by every reader of `constructor.wcBindable`. */
function freezeDeclaration(declaration: Required<IWcBindable>): IWcBindable {
  for (const list of [declaration.properties, declaration.inputs, declaration.commands]) {
    for (const entry of list) Object.freeze(entry);
    Object.freeze(list);
  }
  return Object.freeze(declaration);
}

const properties = [
  { name: "connectionState", event: "pusher-channel:connection-state-changed" },
  { name: "socketId", event: "pusher-channel:socket-id-changed" },
  { name: "subscribed", event: "pusher-channel:subscribed-changed" },
  { name: "message", event: "pusher-channel:message" },
  { name: "members", event: "pusher-channel:members-changed" },
  { name: "me", event: "pusher-channel:me-changed" },
  { name: "error", event: "pusher-channel:error" },
];

const commands = [{ name: "subscribe" }, { name: "unsubscribe" }, { name: "send" }];

/** The Core takes its inputs as `subscribe(options)`, so it declares none. */
export const CORE_WC_BINDABLE = freezeDeclaration({
  protocol: "wc-bindable",
  version: 1,
  properties,
  inputs: [],
  commands,
});

// `authHeaders` and `authorizer` deliberately have no attribute: credentials
// must not be serialised into markup.
export const SHELL_INPUTS: IWcBindableInput[] = [
  { name: "appKey", attribute: "app-key" },
  { name: "host", attribute: "host" },
  { name: "port", attribute: "port" },
  { name: "scheme", attribute: "scheme" },
  { name: "path", attribute: "path" },
  { name: "cluster", attribute: "cluster" },
  { name: "authEndpoint", attribute: "auth-endpoint" },
  { name: "identity", attribute: "identity" },
  { name: "channel", attribute: "channel" },
  { name: "events", attribute: "events" },
  { name: "manual", attribute: "manual" },
  { name: "authHeaders" },
  { name: "authorizer" },
];

export const SHELL_WC_BINDABLE = freezeDeclaration({
  protocol: "wc-bindable",
  version: 1,
  properties,
  inputs: SHELL_INPUTS,
  commands,
});
