# ADR 0001: Case A, with pusher-js as an optional peer

- Status: Accepted
- Date: 2026-12-03

## Context

The goal is to support Laravel Reverb. Reverb speaks the Pusher protocol, so the component targets the protocol rather than the product. Two decisions shape everything else: where the Core runs, and who implements the protocol.

Server behaviour below was read from the sources of Laravel 13.45, Laravel Rust 0.1.4 and Reverb 1.14, and from Pusher's documentation. Where it says *measured*, it was also observed on Laravel Rust 0.1.4 and the Reverb it bundles, in Edge 158. Laravel 13.45 with Reverb 1.14 was run later, without repeating these measurements.

## Decision 1: the Core runs in the browser (Case A)

Case A normally wraps a Core that some browser API ties to the browser. This Core is DOM-free and its integration tests run in Node, so it needs another reason to be there.

**Why the browser: the cookie.** By default Laravel authorizes a private subscription by the session cookie. That cookie is `HttpOnly`, so only the browser can send it. The signature Laravel returns is valid for one socket id, so a socket held anywhere else would need the browser again for every connection. With a bearer token in `authHeaders` this reason is weaker; the default decides.

**Why that is safe.** The application key is public. The application secret and the rules for who may subscribe stay in the application server, so neither the Core nor the Shell holds authority.

### Rejected: a Node Core relaying over `@wc-bindable/remote` (Case B)

The relay does not have the cookie. It would have to capture and replay each user's session, send the browser to fetch a signature for every connection, or hold the application secret and repeat the channel rules. It would also put a second stateful server in front of Reverb, and it would protect nothing that is secret.

### Rejected: a server Core with an executing Shell (Case C)

"Sign on the server, connect from the browser" resembles `s3-uploader`. The difference is who decides. There the Core issues the signatures. Here the application server already does, over one HTTP request per subscription. A Core in between would have nothing to decide unless it took over the application secret and the channel rules, which would make it a second authority behind a second long-lived connection. The platform does not force the split either: `pusher-js` also runs in Node, and the one step tied to the browser, the request with the cookie, needs no server Core.

### What Case A gives up: revocation

The server decides once per subscription and socket. A signature has no expiry, and the protocol has no message with which a server ends a single subscription. A permission withdrawn later takes effect at the next connection. Measured: after a logout in another tab, a private subscription kept receiving events.

- Reverb's `terminate_connections` closes a user's sockets, but finds them only through presence channels. `pusher-js` then reconnects and every channel is authorized again, so for presence members it amounts to "check again now".
- The equivalent of hosted Pusher Channels requires user authentication (`signin`), which is out of scope.
- A Core on the server (Case B) could end one subscription at once. An application in which access must end within seconds should reconsider this decision.

A change of user meets the same limit. Script cannot see the session cookie, so it is not part of the connection identity. After a login or logout without a page load, a subscription that is still held remains authorized for the previous user, and an element that joins it is not authorized again. The application therefore names the user in the `identity` input, which separates sockets and is never sent. The application also has to notice a change made in another tab. SPEC 7.6 and 7.7 state what follows for applications.

Rejected ways to separate users without that input:

- **Comparing the `XSRF-TOKEN` cookie.** Laravel encrypts it anew for every response, so its value also changes when the user does not.
- **An `authHeaders` entry.** It works, but sends the server a user name that it must not trust.

### Consequences

- There is no `./server` export. One can be added if a need appears.
- The authorization request is subject to CSRF protection. Laravel Rust protects `/broadcasting/auth`; Laravel (PHP) exempts that route, but not one an application defines itself. Laravel replaces the token at login, so the Shell reads the `XSRF-TOKEN` cookie for every request and falls back to the meta tag, which is fixed when the page loads. It never sends both headers: Laravel reads `X-CSRF-TOKEN` first, so a stale meta tag would defeat a fresh cookie. Measured over plain HTTP after a login without a page load: meta tag 419, cookie 200, both 419. The price is the opposite case: if another application on the same host overwrites the cookie, the cookie fails where a fresh meta tag would not (measured: 419 and 200).

## Decision 2: use pusher-js, loaded on demand

Reconnection, activity checks and close-code handling are the hard part of the protocol, and Reverb's own documentation builds on `pusher-js`. It is an optional peer, resolved at runtime, so applications that already load it do not ship it twice. Its types stay out of the published declarations.

Rejected: **implementing the protocol.** Smaller, but it would repeat the failure handling above and lose the compatibility that other servers test against.

Behaviour of `pusher-js` 8.6 this package compensates for:

| Behaviour | Compensation |
|---|---|
| `unsubscribe()` while authorization is pending only cancels; a later reconnect subscribes again | `SharedConnection._sweep()` |
| A custom authorization handler loses the HTTP status | Typed failure kept per channel |
| A custom authorization handler that never answers leaves the channel pending for the life of the socket, and `unsubscribe()` then `subscribe()` only cancels and reinstates a pending channel | An `authorizer` gets the time limit of the request (SPEC 6.9) |
| An authorization answer is used even after its socket is gone | Socket id compared before use |
| An authorization answer is used even when the channel is no longer pending: the subscription is sent for a channel that is subscribed or dropped, and a failure is reported on a subscribed channel | Discarded unless the channel is pending (SPEC 6.6) |
| A lost connection clears `channel.subscribed` without an event | Derived from `state_change` |
| A rejection sent by the server leaves the channel pending, and a pending channel is not subscribed again | `subscriptionPending` reset on that message |
| Clients cannot be destroyed | Pool entries are kept and reconnected |
| A global callback that unbinds itself during an event makes the next one miss that event | One global callback per channel, in the pool, which serves a copy of the holder list |
| A callback bound to an event name still runs in that event after it is unbound | Each handler checks that its request is still the current one |
| A close of an established connection with code 1002-1004 or 4000 and above emits `error` twice | `error` compared by value |
| A `channel_data` that is not JSON, or is JSON `null`, leaves a presence channel pending without an error. Without one, the subscription fails with no message | On a presence channel, a `channel_data` that is missing or not a JSON object is refused before it is passed on |
| A rejection sent as a `pusher:error`, which names no channel (Reverb's 4009 for a signature), leaves the channel pending and reaches every holder on the socket as a connection error | The oldest signed subscription without an answer is taken as rejected (SPEC 6.6) |
| A subscription that the server never answers by name stays pending for the life of the socket, and nothing is sent again for a pending channel | A subscription that was sent has 15 seconds to be answered, and is then taken as rejected (SPEC 6.12) |
| A success for a channel that is no longer in the client's table is ignored, and the server keeps the subscription | A channel taken as rejected stays in the table after its last holder leaves, until its answer or the next socket |

The 4009 rule relies on the order of the answers. Both Reverb implementations answer the subscriptions of a socket in order, with one exception: with horizontal scaling, Reverb (PHP) sends a presence success only after it has gathered the members from the other servers, which can take up to its 10-second timeout. A later rejection is then taken for the presence channel. The presence element shows it until the success arrives, and then the rejection passes on. A retry that is still being authorized at that point is not sent, since the channel is subscribed by then. If the presence channel was sent again meanwhile, by a retry or a new holder, its first success cannot be told from the answer to the new subscription, so the rejection passes on with the second. Until then, the element whose signature was refused shows no error.

Without horizontal scaling, the rule was run on both servers in Chrome 158, Edge 158, and Playwright's Firefox 151 and WebKit 26.5: a refused signature reached only its own subscription, with another signed subscription in flight sent before or after it. Horizontal scaling was only simulated, in the integration tests.

What the rule cannot tell apart:

- Reverb also answers a subscription with a `pusher:error` that names no channel when the request is malformed (4200, such as a private `channel_data` that is not a JSON object; Reverb (PHP) also accepts an array) and over a rate limit (4301). It sends the same codes for client events, so the rule does not take them as answers. Such a subscription still counts as waiting until its time limit ends it (SPEC 6.12): a 4009 that arrives on that socket within those 15 seconds is taken for it, and the subscription that 4009 was meant for shows no error until its own limit ends it, and then reports the limit, not the refusal. Rejected: **taking a 4200 or a 4301 for the oldest subscription without an answer.** A client event of another element on the socket draws the same codes, and would then fail a subscription that the server is about to accept. The limit costs this: a success that takes longer than 15 seconds is first reported as a failure, and the element recovers when it arrives. The longest delay found in either Reverb is the 10 seconds above. The limit was run against the in-process server and Reverb (PHP) 1.15 without horizontal scaling.
- Reverb also uses 4009 for a client event to a channel the socket does not hold. The Core sends client events only on channels it has subscribed, so that does not arise from it. A rejection that passes on when no subscription waits is dropped.
- `pusher-js` reports a socket that closes with code 4009 in the same form as a `pusher:error` 4009, so the rule takes the close for the oldest subscription without an answer (SPEC 6.6). Neither Reverb closes a socket with that code. If a server did, that subscription would report `PUSHER_CHANNEL_SUBSCRIBE_FAILED`, and the connection error of the close would replace it in the same task.
- Hosted Pusher Channels was not checked.

Encrypted channels are out of scope and are refused before they reach `pusher-js` (SPEC 4.11), whichever build is loaded. A build that supports them can take a signature and still send nothing: it reports a missing `shared_secret` as an error, and throws on one that is not base64. The 4009 rule would then take a later refusal for a subscription that was never sent. Such a build also authorizes a subscribed channel again to fetch a new key, which SPEC 6.6 discards. Rejected: **checking `shared_secret` before it is passed on, and letting key fetches through.** It would also have to check the length of the key, since `tweetnacl` throws on every event for a key of the wrong length, and no server was run with encrypted channels. This gives up encrypted channels through the element, also where `pusher-js/with-encryption` is loaded. An application can subscribe to them with `pusher-js` directly.

## Decision 3: no runtime dependencies

Case A needs only the static declaration of wc-bindable, not its code. `@wc-bindable/core` is a development dependency used to test the declaration.

## Open questions

- Sharing a socket with an existing Laravel Echo instance. Both sides would unsubscribe each other's channels.
- Cross-origin authorization with cookies (Sanctum SPA on another subdomain). `authorizer` covers it today.
- The sender of a client event, which the protocol adds on presence channels. `pusher-js` 8 passes it only to listeners bound to one event name, not to the global listener the Core uses. Adding it to `message` later would not break anything.
