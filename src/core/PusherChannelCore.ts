import { raiseError } from "../raiseError.js";
import { CORE_WC_BINDABLE } from "../wcBindable.js";
import { acquireChannel, connectionKey } from "./connectionPool.js";
import type { ChannelLease } from "./connectionPool.js";
import { channelError, fromConnectionError, messageOf } from "./errors.js";
import { loadPusher } from "./loadPusher.js";
import type {
  ChannelMember,
  ChannelMessage,
  IWcBindable,
  PusherChannelError,
  PusherChannelValues,
  PusherConnectionState,
  PusherSubscriptionOptions,
} from "../types.js";

/**
 * Owns one channel subscription. DOM-free; every event is dispatched on the
 * injected target.
 *
 * Error contract (SPEC §6): `subscribe()` / `unsubscribe()` never throw —
 * failures land in `error`. `send()` throws on misuse.
 */
export class PusherChannelCore extends EventTarget implements PusherChannelValues {
  static wcBindable: IWcBindable = CORE_WC_BINDABLE;

  private readonly _target: EventTarget;
  private _connectionState: PusherConnectionState = "initialized";
  private _socketId: string | null = null;
  private _subscribed = false;
  private _message: ChannelMessage | null = null;
  private _members: ChannelMember[] = [];
  private _me: ChannelMember | null = null;
  private _error: PusherChannelError | null = null;

  /** Identity of the requested subscription; `null` while idle. */
  private _key: string | null = null;
  /** The request ended in a failure nothing will retry on its own. */
  private _failed = false;
  private _channelName = "";
  private _events: ReadonlySet<string> = new Set();
  private _lease: ChannelLease | null = null;
  private _unbind: (() => void) | null = null;
  /**
   * Counts requests. Work for an older request, such as an SDK load or a
   * handler that pusher-js still calls, stops when it sees a newer number.
   */
  private _generation = 0;

  constructor(target?: EventTarget) {
    super();
    this._target = target ?? this;
  }

  get connectionState(): PusherConnectionState { return this._connectionState; }
  get socketId(): string | null { return this._socketId; }
  get subscribed(): boolean { return this._subscribed; }
  get message(): ChannelMessage | null { return this._message; }
  get members(): ChannelMember[] { return this._members; }
  get me(): ChannelMember | null { return this._me; }
  get error(): PusherChannelError | null { return this._error; }

  /**
   * Request a subscription. Same connection and channel: only the event filter
   * is updated, unless that request has failed, in which case it is retried.
   * Otherwise the previous subscription is dropped first.
   */
  subscribe(options: PusherSubscriptionOptions): void {
    const request = readOptions(options);
    if (typeof request === "string") {
      // Straight from the previous error to this one, without `null` between.
      this._drop(channelError("PUSHER_CHANNEL_INVALID_OPTIONS", request));
      return;
    }
    this._events = new Set(request.events);
    const key = JSON.stringify([connectionKey(request), request.channel]);
    if (key === this._key && !this._failed) return;

    // A listener that made another request meanwhile wins (SPEC 4.10).
    if (!this._drop(null)) return;
    this._key = key;
    this._channelName = request.channel;
    void this._open(request, this._generation);
  }

  /** Drop the subscription and clear everything learned from it. */
  unsubscribe(): void {
    this._drop(null);
  }

  /**
   * Send a client event on a private or presence channel. Returns whether the
   * frame was handed to the socket; the protocol has no delivery receipt.
   */
  send(event: string, data: unknown): boolean {
    if (typeof event !== "string" || !event.startsWith("client-")) {
      raiseError("send(): the event name must start with `client-`.");
    }
    if (!this._lease || !this._subscribed) {
      raiseError("send(): the channel is not subscribed.");
    }
    if (!/^(?:private|presence)-/.test(this._channelName)) {
      raiseError("send(): client events require a private or presence channel.");
    }
    return this._lease.channel.trigger(event, data);
  }

  private async _open(options: PusherSubscriptionOptions, generation: number): Promise<void> {
    let Pusher;
    try {
      Pusher = await loadPusher();
    } catch (cause) {
      if (generation !== this._generation) return;
      this._fail(channelError(
        "PUSHER_CHANNEL_CLIENT_UNAVAILABLE",
        `Could not load pusher-js: ${messageOf(cause)}`,
      ));
      return;
    }
    if (generation !== this._generation) return;
    let lease: ChannelLease;
    try {
      lease = acquireChannel(Pusher, options, options.channel, (event, data) => {
        this._deliver(event, data);
      });
    } catch (cause) {
      this._fail(channelError("PUSHER_CHANNEL_SUBSCRIBE_FAILED", messageOf(cause)));
      return;
    }
    // Acquiring can connect the socket, and a listener of that can make
    // another request.
    if (generation !== this._generation) {
      lease.release();
      return;
    }
    this._attach(lease, generation);
  }

  /**
   * Drop the subscription, clear everything learned from it, and set `error`.
   * Returns false when a listener made another request meanwhile.
   */
  private _drop(error: PusherChannelError | null): boolean {
    const generation = ++this._generation;
    this._key = null;
    this._failed = false;
    this._unbind?.();
    this._unbind = null;
    this._lease?.release();
    this._lease = null;
    // Data of one channel must not stay visible under the next one.
    return this._update(
      generation,
      () => this._setSubscribed(false),
      () => this._setMembers([]),
      () => this._setMe(null),
      () => { if (this._message !== null) this._setMessage(null); },
      () => this._setError(error),
      () => this._setSocketId(null),
      () => this._setConnectionState("initialized"),
    );
  }

  /**
   * Run the steps of a request in order. A listener can make another request
   * from inside any step, and then the rest is skipped (SPEC 4.10). Returns
   * whether the request is still the current one.
   */
  private _update(generation: number, ...steps: (() => void)[]): boolean {
    for (const step of steps) {
      if (generation !== this._generation) return false;
      step();
    }
    return generation === this._generation;
  }

  private _fail(error: PusherChannelError): void {
    this._failed = true;
    this._setError(error);
  }

  /** Receives every event of the channel from the pool. */
  private _deliver(event: string, data: unknown): void {
    if (event.startsWith("pusher:") || event.startsWith("pusher_internal:")) return;
    if (this._events.size > 0 && !this._events.has(event)) return;
    this._setMessage({ event, data });
  }

  private _attach(lease: ChannelLease, generation: number): void {
    const { client, channel } = lease;
    this._lease = lease;
    // pusher-js still calls a handler that was unbound during the same event,
    // so every handler goes through this.
    const update = (...steps: (() => void)[]): void => {
      this._update(generation, ...steps);
    };
    // pusher-js keeps the id of a closed socket, so the state decides (SPEC 5.6).
    // It sets the new id before it reports `connected`.
    const syncSocketId = (): void => this._setSocketId(
      client.connection.state === "connected" ? client.connection.socket_id ?? null : null,
    );

    const syncMembers = (): void => update(() => {
      const members: ChannelMember[] = [];
      channel.members?.each((member) => members.push(member));
      this._setMembers(members);
    });
    const onSubscribed = (): void => update(
      () => {
        // Also when a reconnect or another holder caused the retry (SPEC 6.3).
        this._failed = false;
        syncMembers();
      },
      () => {
        const me = channel.members?.me;
        // pusher-js keeps `user_id` as the authorization response typed it, but
        // the ids in `members` are object keys (SPEC 3.6).
        this._setMe(me ? { id: String(me.id), info: me.info } : null);
      },
      () => this._setError(null),
      () => this._setSubscribed(true),
    );
    const onSubscriptionError = (raw: any): void => update(
      () => this._setSubscribed(false),
      () => this._fail(lease.failure() ?? channelError(
        "PUSHER_CHANNEL_SUBSCRIBE_FAILED",
        typeof raw?.error === "string" ? raw.error : "The subscription was rejected.",
      )),
    );
    const onStateChange = ({ current }: { current: string }): void => update(
      // With the subscription still held, these two mean the server refused the
      // connection or no transport is usable; pusher-js does not retry either.
      () => { this._failed = current === "disconnected" || current === "failed"; },
      // pusher-js drops `subscribed` without emitting anything on the channel.
      ...(current === "connected" ? [] : [
        () => this._setSubscribed(false),
        () => this._setMembers([]),
        () => this._setMe(null),
      ]),
      // Before the state, so a listener of `connected` reads the new id.
      syncSocketId,
      () => this._setConnectionState(current as PusherConnectionState),
    );
    const onConnectionError = (raw: unknown): void => {
      // The holders of that subscription report it (SPEC 6.6).
      if (lease.isRejection(raw)) return;
      update(() => this._setError(fromConnectionError(raw)));
    };

    channel.bind("pusher:subscription_succeeded", onSubscribed);
    channel.bind("pusher:subscription_error", onSubscriptionError);
    channel.bind("pusher:member_added", syncMembers);
    channel.bind("pusher:member_removed", syncMembers);
    client.connection.bind("state_change", onStateChange);
    client.connection.bind("error", onConnectionError);
    this._unbind = () => {
      channel.unbind("pusher:subscription_succeeded", onSubscribed);
      channel.unbind("pusher:subscription_error", onSubscriptionError);
      channel.unbind("pusher:member_added", syncMembers);
      channel.unbind("pusher:member_removed", syncMembers);
      client.connection.unbind("state_change", onStateChange);
      client.connection.unbind("error", onConnectionError);
    };

    update(
      syncSocketId,
      () => this._setConnectionState(client.connection.state as PusherConnectionState),
      // Joining a channel another element already holds emits no success event.
      () => { if (channel.subscribed) onSubscribed(); },
    );
  }

  private _emit(event: string, detail: unknown): void {
    this._target.dispatchEvent(
      new CustomEvent(`pusher-channel:${event}`, { detail, bubbles: true }),
    );
  }

  private _setConnectionState(value: PusherConnectionState): void {
    if (this._connectionState === value) return;
    this._connectionState = value;
    this._emit("connection-state-changed", value);
  }

  private _setSocketId(value: string | null): void {
    if (this._socketId === value) return;
    this._socketId = value;
    this._emit("socket-id-changed", value);
  }

  private _setSubscribed(value: boolean): void {
    if (this._subscribed === value) return;
    this._subscribed = value;
    this._emit("subscribed-changed", value);
  }

  // Never deduplicated: two identical payloads are two messages.
  private _setMessage(value: ChannelMessage | null): void {
    this._message = value;
    this._emit("message", value);
  }

  private _setMembers(value: ChannelMember[]): void {
    if (this._members.length === 0 && value.length === 0) return;
    this._members = value;
    this._emit("members-changed", value);
  }

  private _setMe(value: ChannelMember | null): void {
    if (this._me === value) return;
    this._me = value;
    this._emit("me-changed", value);
  }

  // By value, because pusher-js reports one close twice (SPEC 3.4). Every
  // error comes from channelError(), so equal errors list their keys in the
  // same order.
  private _setError(value: PusherChannelError | null): void {
    if (JSON.stringify(value) === JSON.stringify(this._error)) return;
    this._error = value;
    this._emit("error", value);
  }
}

/**
 * Copy the options, then check the copy. A getter can give another value each
 * time it is read, so each option is read once (SPEC 5.5). Returns the copy, or
 * what is wrong with it.
 */
function readOptions(options: PusherSubscriptionOptions): PusherSubscriptionOptions | string {
  // Reading a field of `null` or `undefined` would throw (SPEC 6.1).
  if (typeof options !== "object" || options === null) return "`options` must be an object.";
  const request = copyOptions(options);
  return validate(request) ?? request;
}

/** `null` counts as an omitted field (SPEC 4.9). */
function validate(options: PusherSubscriptionOptions): string | null {
  // A wrong type in `events` or in `authorizer` would make subscribe() throw
  // further on (SPEC 6.1).
  const { appKey, channel, host, cluster, scheme, port, events, authorizer } = options;
  if (!appKey) return "`appKey` is required.";
  if (!channel) return "`channel` is required.";
  // Another type could make startsWith() below throw (SPEC 6.1), or pass it and
  // still look encrypted to pusher-js, which tests a name with indexOf().
  if (typeof channel !== "string") return "`channel` must be a string.";
  // A build of pusher-js that supports them can take a signature and still
  // send nothing, and SPEC 6.6 counts it as sent. Out of scope (SPEC 4.11).
  if (channel.startsWith("private-encrypted-")) return "Encrypted channels (`private-encrypted-`) are not supported.";
  if (!host && !cluster) return "Either `host` or `cluster` is required.";
  if (scheme != null && scheme !== "http" && scheme !== "https") {
    return "`scheme` must be \"http\" or \"https\".";
  }
  if (port != null && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
    return "`port` must be an integer between 1 and 65535.";
  }
  if (events != null && !Array.isArray(events)) return "`events` must be an array of event names.";
  if (authorizer != null && typeof authorizer !== "function") return "`authorizer` must be a function.";
  return null;
}

/**
 * The pool keys a socket by these values and authorizes with them for the life
 * of the page, so a later change to the caller's object must not reach them
 * (SPEC 5.5). Each field is read once, by name, so inherited fields and
 * accessors count; the type stops a new option from compiling until it is
 * listed here. `events` is read at once and needs no copy.
 */
function copyOptions(options: PusherSubscriptionOptions): PusherSubscriptionOptions {
  const { authHeaders } = options;
  const copy: { [K in keyof Required<PusherSubscriptionOptions>]: PusherSubscriptionOptions[K] } = {
    appKey: options.appKey,
    host: options.host,
    port: options.port,
    scheme: options.scheme,
    path: options.path,
    cluster: options.cluster,
    authEndpoint: options.authEndpoint,
    authHeaders: authHeaders && { ...authHeaders },
    authorizer: options.authorizer,
    identity: options.identity,
    csrfHeader: options.csrfHeader,
    channel: options.channel,
    events: options.events,
  };
  return copy;
}
