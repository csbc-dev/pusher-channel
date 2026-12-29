# CLAUDE.md

`@csbc-dev/pusher-channel` is a member of the csbc-dev family. Background: [wc-bindable-protocol](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC.md) (how state is declared) and [csbc-dev/arch](https://github.com/csbc-dev/arch/blob/main/README.md) (Core / Shell separation).

## Position

**Case A**: the Core runs in the browser and the Shell is thin. Authority over who may subscribe stays with the application server, which signs each private subscription. See [docs/adr/0001-case-a-and-pusher-js.md](docs/adr/0001-case-a-and-pusher-js.md).

The contract is [SPEC.md](SPEC.md). Change it before changing behaviour.

## Layout

```
src/
├── index.ts                    Browser barrel
├── bootstrapPusherChannel.ts   Config + registration
├── wcBindable.ts               Frozen declarations (Core and Shell)
├── components/PusherChannel.ts <pusher-channel> (Shell)
├── core/PusherChannelCore.ts   Subscription state machine (Core, DOM-free)
├── core/connectionPool.ts      Shared sockets and channel reference counts
├── core/authorizeChannel.ts    /broadcasting/auth request
├── core/loadPusher.ts          Finds the Pusher constructor
└── auto/                       Side-effect entry, shipped as is (not built by tsc)
```

## Commands

| Command | Purpose |
|---|---|
| `npm run build` | `tsc` to `dist/` |
| `npm run typecheck` | Sources and tests |
| `npm test` | Unit tests (happy-dom, fake client) |
| `npm run test:coverage` | Unit tests with a 100% threshold |
| `npm run test:integration` | Real `pusher-js` against an in-process protocol server |

On Windows, start vitest from a path with an upper-case drive letter (`C:\...`). With `c:\...` the suites fail to load with `Cannot read properties of undefined (reading 'config')`.

## Do not "fix" these

- **`_sweep()` in `connectionPool.ts` looks redundant** next to `client.unsubscribe()`. It is not: `pusher-js` forgets a cancellation on reconnect and resubscribes the channel. It must run on `state_change`, which fires before `connected`.
- **The socket id comparison in `_authorize()`.** Without it a late answer sends a signature for a dead socket.
- **`_setMessage()` does not deduplicate.** Two equal payloads are two messages.
- **Pool entries are never deleted.** `pusher-js` clients cannot be destroyed; reusing them bounds their number.
- **`csrfHeader` is not part of `connectionKey()`**, and everything else that affects identity is, except the session cookie, which script cannot see; `identity` stands in for it and is never sent (SPEC 7.7). Adding an authentication option means adding it to the key.
- **Only one CSRF header is sent**, from the cookie before the meta tag. Laravel reads `X-CSRF-TOKEN` first, so sending both lets a stale meta tag defeat a fresh cookie.
- **`self.origin`, not `location.origin`.** Only the former is opaque in a sandboxed frame, where reading cookies throws. happy-dom lacks it, so the tests stub it.
- **`redirect: "error"` in `authorizeChannel.ts`.** A redirect would carry the headers to an origin that was not checked (SPEC 7.3).
- **The `message` handler in `connectionPool.ts`.** A rejection sent by the server leaves `subscriptionPending` set, and `pusher-js` then never sends the next subscription.
- **`_sweep()` keeps a refused channel that nobody holds.** The 4009 may have been another subscription's (SPEC 6.6), so the server may still hold this one, and `pusher-js` ignores a success for a channel it has dropped. It stays until it is answered or the connection state changes.
- **The time limit in `connectionPool.ts` (`_sent()`, `_expire()`).** `pusher-js` has none: a subscription the server never answers by name, as after Reverb's 4200, stays pending for the life of the socket, and for a pending channel `unsubscribe()` then `subscribe()` sends nothing. The limit starts when the subscription is sent, so `_sentUnsigned()` leaves signed channels to `_authorize()` and does not restart a limit that runs (SPEC 6.12).
- **`_sweep()` keeps a channel that ran out of time too** (`_expired`), for the same reason as a refused one: the server may accept it after all. Unlike `_rejected`, nothing passes on from it. When it was signed, `_expire()` also marks the oldest rejection held for another channel as spent (`null`): it was meant for this one, and passed on later it would fail a healthy subscription (SPEC 6.6).
- **The early return in `_answered()`.** It keeps the refusal taken for an earlier subscription of the same channel: the answer may be that subscription's late success, and only a further answer tells (SPEC 6.6).
- **`authHeaders` and `authorizer` have no attribute.** Credentials must not reach markup.
- **An incomplete element is idle, not an error.** Frameworks stamp attributes one at a time. `host` counts like `app-key` and `channel` (SPEC 4.7).
- **`_applied` in `PusherChannel.ts` looks like state the Shell should not hold.** It is what the element last asked for, not what it got. Without it every reconciliation calls `subscribe()` on the Core, where an equal call retries a failed request (SPEC 6.3): a page that assigns its inputs again on every change of `error` then repeats a refused authorization without end (SPEC 4.15).
- **`inTime()` around the `authorizer` in `authorizeChannel.ts`.** `pusher-js` keeps a channel pending until its authorization answers, and for a pending channel `unsubscribe()` then `subscribe()` only cancels and reinstates. Without the limit nothing but a new socket asks again (SPEC 6.9).
- **The `try` in `readRequest()` covers the connection key too**, and its message does not name the cause. `JSON.stringify()` throws on a `BigInt` and calls a `toJSON` of the caller's, and the exception may quote a value (SPEC 4.14).
- **The authorization response body is not put into `error`.** It may hold application details.
- **`globalThis.Pusher` is tried before `import("pusher-js")`.** Buildless pages cannot resolve the bare specifier.

## Releasing

Do not run `npm publish`; the maintainer does. While in `0.x`, a breaking change is a minor bump and anything else a patch (the rule `auth0` and most sibling packages state).
