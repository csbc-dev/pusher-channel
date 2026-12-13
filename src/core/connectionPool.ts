import { DEFAULT_AUTH_ENDPOINT, authorizeChannel } from "./authorizeChannel.js";
import { channelError, fromConnectionError } from "./errors.js";
import type {
  ChannelAuthorizationParams,
  ChannelAuthorizationResult,
  ChannelAuthorizer,
  PusherChannelError,
  PusherChannelLike,
  PusherClientLike,
  PusherConnectionOptions,
  PusherConstructor,
} from "../types.js";

/**
 * How long an unused socket stays open. A route change removes one view and
 * inserts the next within the same task or shortly after; without a linger
 * each navigation would cost a reconnect.
 */
export const LINGER_MS = 1_000;

type AuthorizationCallback = (
  error: Error | null,
  data: ChannelAuthorizationResult | null,
) => void;

/** Receives every event of a held channel. */
export type ChannelListener = (event: string, data: unknown) => void;

export interface ChannelLease {
  readonly client: PusherClientLike;
  readonly channel: PusherChannelLike;
  /** The typed cause of the channel's last failure, if any. */
  failure(): PusherChannelError | undefined;
  /** Whether a connection error was taken as the rejection of a subscription (SPEC 6.6). */
  isRejection(error: unknown): boolean;
  /** Must be called exactly once. The listener gets no event after it. */
  release(): void;
}

const authorizerIds = new WeakMap<ChannelAuthorizer, number>();
let nextAuthorizerId = 1;

function authorizerId(authorizer: ChannelAuthorizer | undefined): number {
  if (!authorizer) return 0;
  let id = authorizerIds.get(authorizer);
  if (id === undefined) {
    id = nextAuthorizerId++;
    authorizerIds.set(authorizer, id);
  }
  return id;
}

/**
 * Identity of a connection. Everything that decides *who* the socket is
 * authorized as is included, so elements holding different credentials never
 * share a socket. Values are compared as written, after the defaults: an
 * omitted endpoint and Laravel's, spelled out, are one endpoint (SPEC 5.1).
 */
export function connectionKey(options: PusherConnectionOptions): string {
  return JSON.stringify([
    options.appKey,
    options.host ?? "",
    options.port ?? 0,
    options.scheme ?? "https",
    options.path ?? "",
    options.cluster ?? "",
    options.authEndpoint || DEFAULT_AUTH_ENDPOINT,
    Object.entries(options.authHeaders ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
    authorizerId(options.authorizer),
    options.identity ?? "",
  ]);
}

class SharedConnection {
  readonly client: PusherClientLike;
  private readonly _failures = new Map<string, PusherChannelError>();
  private readonly _refs = new Map<string, number>();
  /**
   * Signed subscriptions sent on this socket that have no answer yet, oldest
   * first. Reverb rejects a signature with a `pusher:error` 4009 that names no
   * channel, and answers subscriptions in order, except for a presence success
   * that it may send late (SPEC 6.6).
   */
  private _awaiting: string[] = [];
  /**
   * The rejection each channel was taken to have. If the channel is answered
   * by name after all, as a presence channel can be when Reverb delays its
   * success, the rejection belonged to a later one. Kept until then, also
   * when the channel is sent again: an answer that the new subscription waits
   * for may be the late one, and only a further answer tells (SPEC 6.6).
   */
  private readonly _rejected = new Map<string, PusherChannelError>();
  /** Connection errors taken as a rejection, which the holders do not report. */
  private readonly _rejections = new WeakSet<object>();
  /**
   * Channels nobody holds that `pusher-js` has not dropped yet. Its
   * `unsubscribe()` only *cancels* a pending subscription and leaves the
   * channel in its table; if authorization then fails, or the socket drops,
   * the cancellation is forgotten and the next reconnect subscribes to it
   * again. See `_sweep()`.
   */
  private readonly _abandoned = new Set<string>();
  /**
   * The listeners of each channel object. pusher-js runs the global callbacks
   * of a channel by index, over an array that unbind_global() replaces, so a
   * holder that left from inside its callback would make pusher-js skip the
   * next holder. Each channel therefore has one global callback, which serves
   * a snapshot of its listeners. See `_join()`.
   */
  private readonly _holders = new WeakMap<
    PusherChannelLike,
    { readonly listeners: Set<ChannelListener>; readonly serve: ChannelListener }
  >();
  private _lingerTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(Pusher: PusherConstructor, private readonly _options: PusherConnectionOptions) {
    this.client = new Pusher(_options.appKey, this._clientOptions());
    // `state_change` fires before `connected`, and `connected` is what makes
    // pusher-js resubscribe its table, so the sweep runs ahead of it.
    this.client.connection.bind("state_change", () => {
      // Nothing sent on the old socket gets an answer on the next.
      this._awaiting = [];
      this._rejected.clear();
      this._sweep();
    });
    // pusher-js emits a `pusher:error` as `error` before `message`, and this
    // listener comes before those of the holders.
    this.client.connection.bind("error", (error) => {
      if (error?.type !== "PusherError" || error.data?.code !== 4009) return;
      const { message } = fromConnectionError(error);
      const rejection = channelError("PUSHER_CHANNEL_SUBSCRIBE_FAILED", message, { pusherCode: 4009 });
      if (this._rejectOldest(rejection)) this._rejections.add(error);
    });
    // A rejection sent by the server, unlike one by the authorization endpoint,
    // leaves the channel pending, and pusher-js does not send another
    // subscription for a pending channel.
    this.client.connection.bind("message", ({ event, channel }) => {
      if (event === "pusher_internal:subscription_succeeded") this._answered(channel);
      if (event !== "pusher:subscription_error") return;
      this._answered(channel);
      const rejected = this.client.channel(channel);
      if (rejected) rejected.subscriptionPending = false;
    });
  }

  acquire(name: string, listener: ChannelListener): ChannelLease {
    if (this._lingerTimer !== null) {
      clearTimeout(this._lingerTimer);
      this._lingerTimer = null;
    }
    // subscribe() can throw (a name that starts with `#`), so it runs before any
    // bookkeeping.
    const channel = this.client.subscribe(name);
    this._abandoned.delete(name);
    this._refs.set(name, (this._refs.get(name) ?? 0) + 1);
    const leave = this._join(channel, listener);
    if (this.client.connection.state === "disconnected") this.client.connect();
    return {
      client: this.client,
      channel,
      failure: () => this._failures.get(name),
      isRejection: (error) => this._rejections.has(error as object),
      release: () => {
        leave();
        this._release(name);
      },
    };
  }

  /** Add a listener to the channel; the returned function removes it. */
  private _join(channel: PusherChannelLike, listener: ChannelListener): () => void {
    let holders = this._holders.get(channel);
    if (!holders) {
      const listeners = new Set<ChannelListener>();
      // A listener removed during the loop gets nothing more, and one added
      // during it waits for the next event.
      const serve: ChannelListener = (event, data) => {
        for (const each of [...listeners]) if (listeners.has(each)) each(event, data);
      };
      channel.bind_global(serve);
      this._holders.set(channel, (holders = { listeners, serve }));
    }
    const { listeners, serve } = holders;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      // `serve` is the only global callback, so replacing the array skips nothing.
      channel.unbind_global(serve);
      this._holders.delete(channel);
    };
  }

  /** Close the socket after the linger unless a channel is acquired first. */
  scheduleClose(): void {
    if (this._refs.size > 0) return;
    this._lingerTimer = setTimeout(() => {
      this._lingerTimer = null;
      this.client.disconnect();
      this._sweep();
    }, LINGER_MS);
  }

  private _release(name: string): void {
    const remaining = this._refs.get(name)! - 1;
    if (remaining > 0) {
      this._refs.set(name, remaining);
      return;
    }
    this._refs.delete(name);
    this._failures.delete(name);
    this._abandoned.add(name);
    this._sweep();
    this.scheduleClose();
  }

  /**
   * A channel was answered by name. The answer goes to its subscription that
   * waits for one. Without such a subscription, a rejection taken for the
   * channel was another's (SPEC 6.6).
   */
  private _answered(name: string): void {
    const index = this._awaiting.indexOf(name);
    if (index >= 0) {
      // A rejection taken for an earlier subscription of the channel stays.
      // This answer may be the late one for that subscription, and only a
      // further answer tells. See `_rejected`.
      this._awaiting.splice(index, 1);
      return;
    }
    const rejection = this._rejected.get(name);
    if (rejection === undefined) return;
    this._rejected.delete(name);
    // A channel nobody holds was kept for this answer. See `_sweep()`.
    this._sweep();
    this._rejectOldest(rejection);
  }

  /** Take the oldest subscription without an answer as rejected. */
  private _rejectOldest(rejection: PusherChannelError): boolean {
    const name = this._awaiting.shift();
    if (name === undefined) return false;
    this._rejected.set(name, rejection);
    if (this._refs.has(name)) this._failures.set(name, rejection);
    // pusher-js does not see this rejection, so it is handled like one by name,
    // which pusher-js reports. The channel is missing if it was sent twice, as
    // an older channel object can do, and pusher-js dropped it after the first
    // answer. The rejection then passes on with the second (see `_answered()`).
    const channel = this.client.channel(name);
    if (channel) {
      channel.subscriptionPending = false;
      channel.emit("pusher:subscription_error", rejection);
    }
    return true;
  }

  private _sweep(): void {
    for (const name of [...this._abandoned]) {
      const channel = this.client.channel(name);
      // pusher-js would drop this channel without telling the server. If the
      // rejection taken for it was another's, the server holds it, and pusher-js
      // ignores a success for a channel it has dropped. So it stays until its
      // answer, or until the connection state changes, which sweeps it before
      // pusher-js subscribes its table again. A success makes it subscribed,
      // and then unsubscribe() tells the server.
      if (channel && !channel.subscriptionPending && !channel.subscribed && this._rejected.has(name)) continue;
      this.client.unsubscribe(name);
      if (!this.client.channel(name)) this._abandoned.delete(name);
    }
  }

  private _clientOptions(): object {
    const { host, port, path, scheme, cluster } = this._options;
    return {
      // pusher-js requires the key even when `wsHost` makes it irrelevant.
      cluster: cluster ?? "",
      forceTLS: scheme !== "http",
      enabledTransports: ["ws", "wss"],
      // `null` counts as omitted (SPEC 4.9).
      ...(host == null ? {} : { wsHost: host }),
      ...(port == null ? {} : { wsPort: port, wssPort: port }),
      ...(path == null ? {} : { wsPath: path }),
      channelAuthorization: {
        customHandler: (params: ChannelAuthorizationParams, callback: AuthorizationCallback) =>
          void this._authorize(params, callback),
      },
    };
  }

  private async _authorize(
    params: ChannelAuthorizationParams,
    callback: AuthorizationCallback,
  ): Promise<void> {
    const { channelName } = params;
    const outcome = await authorizeChannel(params, this._options);
    // The signature is bound to a socket id. After a reconnect pusher-js has
    // already asked again for the new socket; using the old one would be
    // rejected by the server and reported against a healthy subscription.
    if (this.client.connection.socket_id !== params.socketId) return;
    // The answer is stale once the channel is no longer pending: a late success
    // can subscribe it while it is authorized again (SPEC 6.6), and its holders
    // can leave after that. pusher-js would still send the subscription, also
    // for a channel it has dropped, or report the failure on a subscribed one.
    // It authorizes a subscribed channel only to fetch the key of an encrypted
    // channel, and the Core refuses those (SPEC 4.11).
    if (!this.client.channel(channelName)?.subscriptionPending) return;

    if (outcome.ok) {
      this._failures.delete(channelName);
      // pusher-js sends the subscription from inside the callback. Only an
      // encrypted channel, which the Core refuses, might not (SPEC 4.11).
      this._awaiting.push(channelName);
      callback(null, outcome.result);
      return;
    }
    if (this._refs.has(channelName)) this._failures.set(channelName, outcome.error);
    callback(new Error(outcome.error.message), null);
    this._sweep();
  }
}

/**
 * Entries live for the page. pusher-js never releases a client (its network
 * listeners cannot be removed), so reconnecting the same one on the next
 * acquire is what keeps the number of clients bounded.
 */
const pool = new Map<string, SharedConnection>();

export function acquireChannel(
  Pusher: PusherConstructor,
  options: PusherConnectionOptions,
  channelName: string,
  listener: ChannelListener,
): ChannelLease {
  const key = connectionKey(options);
  let shared = pool.get(key);
  if (!shared) {
    shared = new SharedConnection(Pusher, options);
    pool.set(key, shared);
  }
  try {
    return shared.acquire(channelName, listener);
  } catch (error) {
    shared.scheduleClose();
    throw error;
  }
}
