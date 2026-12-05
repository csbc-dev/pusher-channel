# pusher-channel SPEC

Design contract of `@csbc-dev/pusher-channel`. The **why** is in [docs/adr/](docs/adr/). Requirements language follows [BCP 14](https://www.rfc-editor.org/info/bcp14).

## 1. Scope

A declarative subscription to one channel of a server that speaks the Pusher Channels WebSocket protocol, version 7. Out of scope: publishing from a server, encrypted channels, user authentication, watchlist events, and message history.

## 2. Component model

2.1 `PusherChannelCore` (`EventTarget`) owns the subscription state machine. It MUST NOT depend on the DOM.

2.2 `<pusher-channel>` (`HTMLElement`) maps attributes and DOM lifecycle onto the Core. It MUST NOT hold subscription state of its own.

2.3 The Core MUST dispatch on the injected target, so its events fire from the element without re-dispatching.

2.4 One element represents one channel.

2.5 `bootstrapPusherChannel(config)` registers the element once, under the tag that the configuration names. A call that would register it under a second tag, or under a tag that holds another constructor, MUST throw. A call that throws MUST NOT change the configuration.

## 3. Bindable surface

3.1 The outputs, inputs and commands are those declared in [src/wcBindable.ts](src/wcBindable.ts). The declarations MUST be frozen.

3.2 `authHeaders` and `authorizer` MUST NOT have an attribute.

3.3 A credential MUST NOT appear among the outputs. This includes the CSRF token, the authorization headers, the subscription signature, and a user name or password in the authorization endpoint (§7.8). The socket id (§5.6) is not a credential: the server announces it to the client in `pusher:connection_established`, a private or presence subscription still needs the server's signature over it, and Laravel asks the page to send it, as `X-Socket-ID`, so that `toOthers()` leaves the sender out.

3.4 `message` MUST dispatch for every delivered event, including one equal to the previous. Other outputs SHOULD NOT dispatch when unchanged.

3.5 Events whose name starts with `pusher:` or `pusher_internal:` MUST NOT be delivered as `message`.

3.6 The `id` of `me` and of every entry in `members` MUST be a string, also when the authorization response gives `user_id` as a number.

## 4. Subscription lifecycle

4.1 `subscribe(options)` with the same connection identity and channel MUST only update the event filter, unless the request has failed (§6.3).

4.2 Any other `subscribe(options)` MUST drop the previous subscription first.

4.3 Dropping a subscription MUST reset `message`, `members`, `me`, `subscribed` and `socketId`, and MUST set `error` to `null` or to the error that caused the drop (such as invalid options), so that data of one channel is never visible under the next.

4.4 `subscribed` MUST become `false`, and `members`, `me` and `socketId` MUST be cleared, whenever the connection leaves `connected`.

4.5 An asynchronous result that belongs to a superseded request MUST be ignored.

4.6 The element MUST coalesce input changes and its `subscribe()` / `unsubscribe()` commands into one microtask, and apply them there. Of several commands, the last one counts. Moving the element within one task MUST NOT interrupt the subscription.

4.7 While `app-key` or `channel` is empty, the element MUST stay idle without reporting an error.

4.8 An explicit `subscribe()` / `unsubscribe()` overrides `manual` until the element is removed. A command given while the element is out of the document MUST take effect when the element is inserted.

4.9 In the options of `subscribe()`, `null` MUST count as an omitted field, and so MUST an empty `authEndpoint`. An `events` value that is not an array, such as a `Set`, MUST be reported as `PUSHER_CHANNEL_INVALID_OPTIONS`.

4.10 A listener MAY call `PusherChannelCore`'s `subscribe(options)` or `unsubscribe()` from inside an event. The call MUST take effect at once and win over any call still in progress, and the remaining updates of the request it supersedes MUST NOT be applied. The commands of the element wait for the microtask of §4.6 instead.

4.11 A `channel` that is not a string, or that names an encrypted channel (`private-encrypted-`), MUST be reported as `PUSHER_CHANNEL_INVALID_OPTIONS` and MUST NOT reach `pusher-js`. Encrypted channels are out of scope (§1), also with a `pusher-js` build that supports them.

## 5. Connection sharing

5.1 The connection identity consists of the application key, host, port, scheme, path, cluster, authorization endpoint, authorization headers, authorizer and `identity`. Requests with different connection identities MUST NOT share a socket. The session cookie is not visible to script and therefore not part of it (§7.7).

5.2 Requests with the same connection identity MUST share one socket; requests for the same channel on it MUST share one subscription.

5.3 A channel MUST be unsubscribed when its last holder leaves, and MUST NOT be resubscribed by a later reconnect. `pusher-js` does not guarantee this for a subscription cancelled while pending. The same holds for a subscription taken as rejected (§6.6) that the server accepts after all.

5.4 A socket without subscriptions MUST close after a linger of 1000 ms unless a subscription is requested first.

5.5 `subscribe()` MUST use its options as they are at the call, and MUST read each of them once, so that the values it checks (§4.9, §4.11) are the values it uses. Changing the object later MUST NOT affect the request or what its socket sends.

5.6 `socketId` MUST be the socket id of the socket that holds the subscription while that socket is `connected`, and `null` otherwise: while idle, before the socket connects, and whenever the connection leaves `connected` (§4.4). `pusher-js` keeps the id of a closed socket, so the value MUST follow the connection state, not the client's field alone. It MUST take the id of the new socket when `pusher-js` reconnects, and MUST hold it by the time `connectionState` reports `connected`. Every subscription on one socket reports the same value.

## 6. Errors

6.1 `subscribe()` and `unsubscribe()` MUST NOT throw. Failures are reported through `error` as a JSON-safe plain object without `undefined` values.

6.2 `send()` MUST throw when the event name does not start with `client-`, when the channel is not subscribed, or when it is neither private nor presence.

6.3 A request has failed when the client could not be loaded, the subscription was rejected (by `pusher-js`, by the authorization endpoint, or by the server, §6.6), or the connection reached `disconnected` or `failed` while the subscription was held. An equal `subscribe()` MUST then retry it. A request whose subscription then succeeds is no longer failed, even when a reconnect or another holder caused the retry.

6.4 `error` MUST become `null` when the subscription succeeds.

6.5 On a presence channel, an authorization response whose `channel_data` is missing, `null`, or not a string holding a JSON object MUST be reported as `PUSHER_CHANNEL_AUTH_FAILED`. `pusher-js` does without it only for a signed-in user, and user authentication is out of scope (§1). On other channels, `channel_data` MUST be passed on unchanged.

6.6 The server rejects a subscription with a `pusher:subscription_error` that names the channel, or with a `pusher:error` that names none. Reverb does the latter, with code 4009, for a signature it does not accept, and keeps the socket open. Reverb answers the subscriptions of a socket in the order it receives them, except that with horizontal scaling it may send the success of a presence channel late. Therefore:

- A `pusher:error` with code 4009 MUST be taken as the rejection of the oldest signed subscription on that socket that has no answer yet, and MUST NOT then be reported as a connection error. With none waiting, it is a connection error. `pusher-js` reports a close with code 4009 in the same form before it reports the close as a connection error, so such a close MAY be taken the same way. A `pusher:error` with another code is a connection error and does not count as an answer. Reverb sends 4200 or 4301 for some subscriptions, but also for client events.
- An answer that names a channel MUST be taken as the answer to the subscription of that channel that waits for one, if there is one. Otherwise, if a rejection was taken for a subscription of that channel, the rejection was another's: it MUST pass to the oldest signed subscription still without an answer, and MUST be dropped if there is none.
- An authorization that completes when its channel is no longer pending MUST be discarded, whatever its outcome. `pusher-js` acts on it without checking: it sends the subscription even for a channel that is subscribed, or that it has dropped and the server would then hold for nobody (§5.3), and it reports a failure even for a subscribed channel. This happens when the late success of a subscription taken as rejected arrives while the channel is authorized again.

## 7. Security

7.1 The application secret never reaches the browser. Subscription signatures come from the application server.

7.2 A CSRF token MUST be sent only to an endpoint of the document's own origin, and MUST be read again for every request. The element uses the `XSRF-TOKEN` cookie, percent-decoded, as `X-XSRF-TOKEN`, or without it `<meta name="csrf-token">` as `X-CSRF-TOKEN`. The element MUST NOT add both headers, and MUST add neither when `authHeaders` contains either.

7.3 The authorization request MUST use `credentials: "same-origin"` and MUST NOT follow a redirect, which would carry its headers to an origin that was not checked (§7.2).

7.4 The body of an authorization response MUST NOT be copied into `error`.

7.5 A signature MUST be discarded when its socket id is no longer the current one.

7.6 A private or presence subscription is authorized once per socket, and MUST be authorized again on every new socket. Until then, a permission withdrawn on the server does not affect it.

7.7 Joining a held channel does not authorize again (§5.2). When the user changes without a page load, the application MUST change the connection identity of its subscriptions, and not before the new session is in place. `identity` exists for this; the component MUST NOT send it.

7.8 `fetch` resolves the authorization endpoint against the page, and quotes an endpoint that it refuses (§3.3). Whether `http:user:pass@host/` names a host or a path depends on the scheme of the page. An endpoint that is not a valid URL, or holds a user name or password, when resolved against either an `http:` or an `https:` page MUST therefore be reported as `PUSHER_CHANNEL_AUTH_FAILED` before any request, without being quoted.
