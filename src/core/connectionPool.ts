import { authorizeChannel } from "./authorizeChannel.js";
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

export interface ChannelLease {
  readonly client: PusherClientLike;
  readonly channel: PusherChannelLike;
  /** The typed cause of the channel's last authorization failure, if any. */
  authFailure(): PusherChannelError | undefined;
  /** Must be called exactly once. */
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
 * share a socket.
 */
export function connectionKey(options: PusherConnectionOptions): string {
  return JSON.stringify([
    options.appKey,
    options.host ?? "",
    options.port ?? 0,
    options.scheme ?? "https",
    options.path ?? "",
    options.cluster ?? "",
    options.authEndpoint ?? "",
    Object.entries(options.authHeaders ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
    authorizerId(options.authorizer),
    options.identity ?? "",
  ]);
}

class SharedConnection {
  readonly client: PusherClientLike;
  private readonly _authFailures = new Map<string, PusherChannelError>();
  private readonly _refs = new Map<string, number>();
  /**
   * Channels nobody holds that `pusher-js` has not dropped yet. Its
   * `unsubscribe()` only *cancels* a pending subscription and leaves the
   * channel in its table; if authorization then fails, or the socket drops,
   * the cancellation is forgotten and the next reconnect subscribes to it
   * again. See `_sweep()`.
   */
  private readonly _abandoned = new Set<string>();
  private _lingerTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(Pusher: PusherConstructor, private readonly _options: PusherConnectionOptions) {
    this.client = new Pusher(_options.appKey, this._clientOptions());
    // `state_change` fires before `connected`, and `connected` is what makes
    // pusher-js resubscribe its table, so the sweep runs ahead of it.
    this.client.connection.bind("state_change", () => this._sweep());
    // A rejection sent by the server, unlike one by the authorization endpoint,
    // leaves the channel pending, and pusher-js does not send another
    // subscription for a pending channel.
    this.client.connection.bind("message", ({ event, channel }) => {
      if (event !== "pusher:subscription_error") return;
      const rejected = this.client.channel(channel);
      if (rejected) rejected.subscriptionPending = false;
    });
  }

  acquire(name: string): ChannelLease {
    if (this._lingerTimer !== null) {
      clearTimeout(this._lingerTimer);
      this._lingerTimer = null;
    }
    // subscribe() can throw (bad name, missing encryption support), so it runs
    // before any bookkeeping.
    const channel = this.client.subscribe(name);
    this._abandoned.delete(name);
    this._refs.set(name, (this._refs.get(name) ?? 0) + 1);
    if (this.client.connection.state === "disconnected") this.client.connect();
    return {
      client: this.client,
      channel,
      authFailure: () => this._authFailures.get(name),
      release: () => this._release(name),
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
    this._authFailures.delete(name);
    this._abandoned.add(name);
    this._sweep();
    this.scheduleClose();
  }

  private _sweep(): void {
    for (const name of [...this._abandoned]) {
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
      ...(host === undefined ? {} : { wsHost: host }),
      ...(port === undefined ? {} : { wsPort: port, wssPort: port }),
      ...(path === undefined ? {} : { wsPath: path }),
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

    if (outcome.ok) {
      this._authFailures.delete(channelName);
      callback(null, outcome.result);
      return;
    }
    if (this._refs.has(channelName)) this._authFailures.set(channelName, outcome.error);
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
): ChannelLease {
  const key = connectionKey(options);
  let shared = pool.get(key);
  if (!shared) {
    shared = new SharedConnection(Pusher, options);
    pool.set(key, shared);
  }
  try {
    return shared.acquire(channelName);
  } catch (error) {
    shared.scheduleClose();
    throw error;
  }
}
