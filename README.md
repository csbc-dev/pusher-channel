# @csbc-dev/pusher-channel

A headless Web Component that subscribes to one channel of a [Pusher-protocol](https://pusher.com/docs/channels/library_auth_reference/pusher-websockets-protocol/) server — such as **Laravel Reverb** — and exposes the result as bindable state through [wc-bindable-protocol](https://github.com/wc-bindable-protocol/wc-bindable-protocol).

```html
<pusher-channel
  app-key="your-reverb-app-key"
  host="ws.example.com"
  channel="private-orders.1"
  events="App\Events\OrderShipped">
</pusher-channel>
```

This is an independent project. It is not affiliated with or endorsed by Pusher or Laravel.

> **Status.** Tested with `pusher-js` 8.6 against an in-process server that implements the published protocol and verifies signatures. Run against Laravel 13.45 with Reverb 1.14, and against Laravel Rust 0.1.4 with the Reverb it bundles, with and without TLS, in Chrome 158, Edge 158, and Playwright's Firefox 151 and WebKit 26.5: private and presence channels, client events, a signature the server refuses, and a change of user without a page load. The time limits for an `authorizer` and for the server's answer (see [Errors](#errors)) were run in Node against Laravel 13.50 with Reverb 1.15, without horizontal scaling: a subscription answered only with a 4200 or a 4301, and, through a proxy that delays it, a success after the limit. Not yet run on Laravel Cloud.

## Install

```sh
npm install @csbc-dev/pusher-channel pusher-js
```

```js
import "@csbc-dev/pusher-channel/auto"; // registers <pusher-channel>
```

`pusher-js` is an optional peer dependency. The `Pusher` constructor is looked up in this order:

1. `loadPusher` passed to `bootstrapPusherChannel({ loadPusher })`. It may return the constructor or the module, as in `loadPusher: () => import("pusher-js")`
2. `globalThis.Pusher` (a script tag, or `window.Pusher` as Laravel's starter code sets it)
3. `import("pusher-js")`

## Laravel Reverb

The attributes correspond to Laravel's environment variables:

| Attribute | Laravel variable |
|---|---|
| `app-key` | `VITE_REVERB_APP_KEY` |
| `host` | `VITE_REVERB_HOST` |
| `port` | `VITE_REVERB_PORT` |
| `scheme` | `VITE_REVERB_SCHEME` |

Differences from Laravel Echo that matter when migrating:

- **Channel names are wire names.** Echo's `private('orders.1')` is `channel="private-orders.1"`; `join('room.1')` is `channel="presence-room.1"`.
- **Event names are wire names.** Without `broadcastAs()`, Laravel sends the fully qualified class name (`App\Events\OrderShipped`; Laravel Rust sends `OrderShipped`). With `broadcastAs()`, use that name without Echo's leading dot.
- **Whispers** are client events: Echo's `whisper('typing', data)` is `send("client-typing", data)`. Reverb accepts only an object, an array or `null` as `data`. It refuses another value, such as `true`, a number or plain text, with a `pusher:error` 4200, which every element on the socket reports as a connection error (see [Errors](#errors)).

Authorization posts to `/broadcasting/auth`. For token authentication, assign headers from script:

```js
element.authHeaders = { Authorization: `Bearer ${token}` };
```

A CSRF token is added for a same-origin endpoint, and never sent to another origin. Laravel Rust checks it on `/broadcasting/auth` unless the browser confirms the origin with `Sec-Fetch-Site`, which it does over HTTPS and on localhost. Laravel (PHP) exempts that route, but not an endpoint you define yourself.

- The `XSRF-TOKEN` cookie is sent as `X-XSRF-TOKEN`. It is read for every request, so the token stays current after a login without a page load, here or in another tab. Subscriptions that are already held do not; see [When access changes](#when-access-changes).
- Without that cookie, `<meta name="csrf-token">` is sent as `X-CSRF-TOKEN`. Update the tag after such a login.
- To choose the token yourself, put either header in `authHeaders`. The component then adds none, and a changed value opens another socket. Do this when another application on the same host overwrites the cookie.

A rejected token appears as `error.status === 419`. That response sets no new cookie: request any page of the `web` middleware group, then call `subscribe()`.

## Inputs

| Property | Attribute | Description |
|---|---|---|
| `appKey` | `app-key` | Application key (public by design) |
| `channel` | `channel` | Full channel name, including `private-` / `presence-` |
| `host` | `host` | WebSocket host. Required unless `cluster` is set |
| `port` | `port` | WebSocket port |
| `scheme` | `scheme` | `https` (default) or `http`. `pusher-js` always uses TLS on an HTTPS page |
| `path` | `path` | WebSocket path prefix |
| `cluster` | `cluster` | Cluster of hosted Pusher Channels |
| `events` | `events` | Whitespace-separated event names to deliver. Empty delivers all |
| `authEndpoint` | `auth-endpoint` | Defaults to `/broadcasting/auth`. Redirects are not followed |
| `identity` | `identity` | Any name for the current user, such as the user id, to keep users on separate sockets. Never sent. See [When access changes](#when-access-changes) |
| `manual` | `manual` | Do not subscribe until `subscribe()` is called |
| `authHeaders` | — | Extra headers for the authorization request: a plain object, not a `Headers` |
| `authorizer` | — | `async ({ socketId, channelName }) => ({ auth, channel_data? })`; replaces the request, and has the same 10 seconds to answer. On a presence channel, `channel_data` is required: a JSON object in a string. Assign the same function each time (see [Connection sharing](#connection-sharing)) |

`authHeaders` and `authorizer` have no attribute so that credentials do not end up in markup.

While `app-key` or `channel` is empty, or neither `host` nor `cluster` is set, the element stays idle and reports no error, so the inputs may arrive one at a time. Writing an input the value it already has changes nothing.

## Outputs

| Property | Event | Value |
|---|---|---|
| `connectionState` | `pusher-channel:connection-state-changed` | `initialized`, `connecting`, `connected`, `unavailable`, `failed`, `disconnected` |
| `socketId` | `pusher-channel:socket-id-changed` | Id of the socket while it is `connected`, else `null`. See [Leaving out the sender](#leaving-out-the-sender) |
| `subscribed` | `pusher-channel:subscribed-changed` | `boolean` |
| `message` | `pusher-channel:message` | `{ event, data }`, or `null` when cleared |
| `members` | `pusher-channel:members-changed` | `{ id, info }[]` (presence channels) |
| `me` | `pusher-channel:me-changed` | `{ id, info }` or `null` (presence channels) |
| `error` | `pusher-channel:error` | `{ code, message, status?, pusherCode? }` or `null` |

Commands: `subscribe()`, `unsubscribe()`, `send(event, data)`. `send()` returns whether the frame was handed to the socket; the protocol has no delivery receipt.

### Two things to know about messages

- **`message` holds the latest event only.** A framework that batches renders can skip values. To process every event, listen to `pusher-channel:message`.
- **The protocol does not replay.** Events sent while disconnected are lost. Refetch when `subscribed` becomes `true` again.

### Leaving out the sender

Laravel's `broadcast(new Event)->toOthers()` (`to_others()` in Laravel Rust) leaves out the connection whose id arrives in the `X-Socket-ID` request header. Echo adds that header for you; here, send `socketId` with the request that causes the broadcast:

```html
<pusher-channel channel="private-notices" … data-wcs="message: notice; socketId: socketId"></pusher-channel>

<wcs-fetch url="/notices" method="POST" manual data-wcs="body: draft; trigger: post">
  <wcs-fetch-header name="X-Socket-ID" data-wcs="value: socketId"></wcs-fetch-header>
</wcs-fetch>
```

```js
const { socketId } = element;
await fetch("/notices", { method: "POST", headers: socketId ? { "X-Socket-ID": socketId } : {}, body });
```

The value is `null` until the socket connects and while it reconnects, and a reconnect gives a new id. While it is `null`, `<wcs-fetch-header>` sends no header, and the broadcast reaches every tab, the sender's included. Elements that share a socket report the same id. The socket id is not a secret: the server hands it to the browser, and a private subscription still needs the server's signature.

## Errors

`subscribe()` and `unsubscribe()` never throw; failures appear in `error`. `send()` throws when misused, or when `data` cannot be serialized as JSON.

| `code` | Meaning | Retried automatically |
|---|---|---|
| `PUSHER_CHANNEL_INVALID_OPTIONS` | Missing, malformed or unsupported input, such as an encrypted channel | No — fix the input |
| `PUSHER_CHANNEL_CLIENT_UNAVAILABLE` | `pusher-js` could not be loaded | No — call `subscribe()` |
| `PUSHER_CHANNEL_CONNECTION_ERROR` | Socket or server error, with `pusherCode` if given | By `pusher-js` if the socket closed, unless the state is `disconnected` or `failed` |
| `PUSHER_CHANNEL_AUTH_FAILED` | Authorization failed, or had no answer after 10 seconds, with `status` if a response arrived | No — call `subscribe()` (a reconnect also retries) |
| `PUSHER_CHANNEL_SUBSCRIBE_FAILED` | The client or the server refused the channel, or the server did not answer the subscription within 15 seconds. A signature the server refused has `pusherCode: 4009` | No — call `subscribe()` (a reconnect also retries what the server refused or did not answer) |

"Call `subscribe()`" means the command. Writing an input the value it already has, or moving the element, does not retry; changing an input does. A page that renders on every change of `error` and assigns its inputs again would otherwise repeat a refused authorization without end.

The state `unavailable` alone sets no error: `pusher-js` keeps trying to connect, and `connectionState` reports it.

Connection errors concern the socket, so every element sharing it reports them. A dropped socket reports an error that is cleared when the subscription is restored. An error that leaves the socket open, such as Reverb's refusal of a client event, stays until the subscription succeeds again or is dropped.

With horizontal scaling, Reverb can answer a presence channel late. A signature refused for another channel on the same socket can then show on the presence element first, until that answer arrives.

A subscription that has no answer 15 seconds after it was sent fails with `PUSHER_CHANNEL_SUBSCRIBE_FAILED`. Reverb answers some subscriptions only with an error that names no channel, such as a 4200 for a request it cannot read; that shows as a connection error first, and the time limit then ends the subscription so that `subscribe()` can send it again. If the server accepts the subscription after the limit, the element becomes subscribed and the error is cleared.

## Connection sharing

Elements with the same endpoint and credentials share one socket, and elements on the same channel share one subscription. Different `authHeaders`, `authorizer` or `identity` values use separate sockets. An unused socket closes after one second.

The protocol does not send a client event back to the socket it came from. Elements of one page that share the sender's socket therefore do not receive what `send()` sends.

`authHeaders` is compared by value, but `authorizer` by reference. Assign the same function each time, not a new one on every render: a new function opens another socket and authorizes again, and the old client stays in memory until the page unloads.

## When access changes

The server decides once per subscription and socket. The protocol cannot end a single subscription later.

- **Permission withdrawn:** it takes effect at the next connection. If that is too late, broadcast only identifiers and fetch the data through requests your server authorizes.
- **User changed without a page load:** subscriptions still held keep the authorization of the previous user, and elements that join them are not authorized again. Reload the page, or change `identity` on every element after the login or logout request has completed:

  ```js
  const user = await logIn(); // from here on the browser sends the new session cookie
  element.identity = user.id; // null after a logout
  ```

  Each element then leaves the old subscription and is authorized again. Set `identity` from the first render whenever a user is logged in: if it was never set, `null` after a logout is no change, and the subscriptions keep the authorization of the user who left. `identity` itself grants nothing: the server still decides by the cookie. A change made in another tab has to be noticed by the application.

## Not supported

- Encrypted channels (`private-encrypted-*`), whichever `pusher-js` build is loaded. They are refused with `PUSHER_CHANNEL_INVALID_OPTIONS` before anything is sent.
- User authentication (`signin`) and watchlist events
- The cache-miss notification (`pusher:cache_miss`) of cache channels. The channels themselves work like any other.
- The sender of a client event. On presence channels the protocol adds the sender's user id, but `pusher-js` 8 passes it only to listeners bound to one event name. A name inside `data` is whatever the sender wrote.
- Sharing a socket with an existing Laravel Echo instance

## Documents

- [SPEC.md](SPEC.md) — normative contract
- [docs/adr/0001-case-a-and-pusher-js.md](docs/adr/0001-case-a-and-pusher-js.md) — why it is built this way

## License

MIT
