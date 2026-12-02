# pusher-channel SPEC

Design contract of `@csbc-dev/pusher-channel`. The **why** is in [docs/adr/](docs/adr/). Requirements language follows [BCP 14](https://www.rfc-editor.org/info/bcp14).

## 1. Scope

A declarative subscription to one channel of a server that speaks the Pusher Channels WebSocket protocol, version 7. Out of scope: publishing from a server, encrypted channels, user authentication, watchlist events, and message history.

## 2. Component model

2.1 `PusherChannelCore` (`EventTarget`) owns the subscription state machine. It MUST NOT depend on the DOM.

2.2 `<pusher-channel>` (`HTMLElement`) maps attributes and DOM lifecycle onto the Core. It MUST NOT hold subscription state of its own.

2.3 The Core MUST dispatch on the injected target, so its events fire from the element without re-dispatching.

2.4 One element represents one channel.

## 3. Bindable surface

3.1 The outputs, inputs and commands are those declared in [src/wcBindable.ts](src/wcBindable.ts). The declarations MUST be frozen.

3.2 `authHeaders` and `authorizer` MUST NOT have an attribute.

3.3 No credential MAY appear among the outputs. This includes the CSRF token, the authorization headers and the subscription signature.

3.4 `message` MUST dispatch for every delivered event, including one equal to the previous. Other outputs SHOULD NOT dispatch when unchanged.

3.5 Events whose name starts with `pusher:` or `pusher_internal:` MUST NOT be delivered as `message`.

## 4. Subscription lifecycle

4.1 `subscribe(options)` with the same connection identity and channel MUST only update the event filter, unless the request has failed (§6.3).

4.2 Any other `subscribe(options)` MUST drop the previous subscription first.

4.3 Dropping a subscription MUST reset `message`, `members`, `me`, `subscribed` and `error`, so that data of one channel is never visible under the next.

4.4 `subscribed` MUST become `false`, and `members` and `me` MUST be cleared, whenever the connection leaves `connected`.

4.5 An asynchronous result that belongs to a superseded request MUST be ignored.

4.6 The element MUST coalesce input changes into one microtask. Moving the element within one task MUST NOT interrupt the subscription.

4.7 While `app-key` or `channel` is empty, the element MUST stay idle without reporting an error.

4.8 An explicit `subscribe()` / `unsubscribe()` overrides `manual` until the element is removed.

## 5. Connection sharing

5.1 The connection identity consists of the application key, host, port, scheme, path, cluster, authorization endpoint, authorization headers, authorizer and `identity`. Requests with different connection identities MUST NOT share a socket. The session cookie is not visible to script and therefore not part of it (§7.7).

5.2 Requests with the same connection identity MUST share one socket; requests for the same channel on it MUST share one subscription.

5.3 A channel MUST be unsubscribed when its last holder leaves, and MUST NOT be resubscribed by a later reconnect. `pusher-js` does not guarantee this for a subscription cancelled while pending.

5.4 A socket without subscriptions MUST close after a linger of 1000 ms unless a subscription is requested first.

## 6. Errors

6.1 `subscribe()` and `unsubscribe()` MUST NOT throw. Failures are reported through `error` as a JSON-safe plain object without `undefined` values.

6.2 `send()` MUST throw when the event name does not start with `client-`, when the channel is not subscribed, or when it is neither private nor presence.

6.3 A request has failed when the client could not be loaded, the subscription was rejected (by `pusher-js`, the authorization endpoint, or a `pusher:subscription_error` from the server), or the connection reached `disconnected` or `failed` while the subscription was held. An equal `subscribe()` MUST then retry it.

6.4 `error` MUST become `null` when the subscription succeeds.

## 7. Security

7.1 The application secret never reaches the browser. Subscription signatures come from the application server.

7.2 A CSRF token MUST be sent only to an endpoint of the document's own origin, and MUST be read again for every request. The element uses the `XSRF-TOKEN` cookie, percent-decoded, as `X-XSRF-TOKEN`, or without it `<meta name="csrf-token">` as `X-CSRF-TOKEN`. At most one of the two headers MUST be added, and none when `authHeaders` contains either.

7.3 The authorization request MUST use `credentials: "same-origin"` and MUST NOT follow a redirect, which would carry its headers to an origin that was not checked (§7.2).

7.4 The body of an authorization response MUST NOT be copied into `error`.

7.5 A signature MUST be discarded when its socket id is no longer the current one.

7.6 A private or presence subscription is authorized once per socket, and MUST be authorized again on every new socket. Until then, a permission withdrawn on the server does not affect it.

7.7 Joining a held channel does not authorize again (§5.2). When the user changes without a page load, the application MUST change the connection identity of its subscriptions, and not before the new session is in place. `identity` exists for this; the component MUST NOT send it.
