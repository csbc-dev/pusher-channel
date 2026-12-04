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
| An authorization answer is used even after its socket is gone | Socket id compared before use |
| A lost connection clears `channel.subscribed` without an event | Derived from `state_change` |
| A rejection sent by the server leaves the channel pending, and a pending channel is not subscribed again | `subscriptionPending` reset on that message |
| Clients cannot be destroyed | Pool entries are kept and reconnected |

## Decision 3: no runtime dependencies

Case A needs only the static declaration of wc-bindable, not its code. `@wc-bindable/core` is a development dependency used to test the declaration.

## Open questions

- Sharing a socket with an existing Laravel Echo instance. Both sides would unsubscribe each other's channels.
- Cross-origin authorization with cookies (Sanctum SPA on another subdomain). `authorizer` covers it today.
- The sender of a client event, which the protocol adds on presence channels. `pusher-js` 8 passes it only to listeners bound to one event name, not to the global listener the Core uses. Adding it to `message` later would not break anything.
