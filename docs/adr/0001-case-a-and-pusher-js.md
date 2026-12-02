# ADR 0001: Case A, with pusher-js as an optional peer

- Status: Accepted
- Date: 2026-12-03

## Context

The goal is to support Laravel Reverb. Reverb speaks the Pusher protocol, so the component targets the protocol rather than the product. Two decisions shape everything else: where the Core runs, and who implements the protocol.

## Decision 1: the Core runs in the browser (Case A)

In the Pusher model the browser already holds no secret. The application key is public, and each private subscription is signed by the application server at `/broadcasting/auth`. Authority over *who may subscribe* therefore stays on the server without a server-side Core.

Rejected: **a Node Core relaying over `@wc-bindable/remote` (Case B).** It would put a second long-lived server and a second authorization path in front of a Laravel application that already has both, and it protects nothing that is secret.

Consequence: there is no `./server` export. The Core is DOM-free and its integration tests run in Node, so one can be added if a need appears.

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
| Clients cannot be destroyed | Pool entries are kept and reconnected |

## Decision 3: no runtime dependencies

Case A needs only the static declaration of wc-bindable, not its code. `@wc-bindable/core` is a development dependency used to test the declaration.

## Open questions

- Sharing a socket with an existing Laravel Echo instance. Both sides would unsubscribe each other's channels.
- Cross-origin authorization with cookies (Sanctum SPA on another subdomain). `authorizer` covers it today.
