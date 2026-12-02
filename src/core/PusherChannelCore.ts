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
  /** Invalidates an in-flight SDK load when the request changes under it. */
  private _generation = 0;

  constructor(target?: EventTarget) {
    super();
    this._target = target ?? this;
  }

  get connectionState(): PusherConnectionState { return this._connectionState; }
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
    const problem = validate(options);
    if (problem) {
      this.unsubscribe();
      this._setError(channelError("PUSHER_CHANNEL_INVALID_OPTIONS", problem));
      return;
    }
    this._events = new Set(options.events);
    const key = JSON.stringify([connectionKey(options), options.channel]);
    if (key === this._key && !this._failed) return;

    this.unsubscribe();
    this._key = key;
    this._channelName = options.channel;
    void this._open(options, this._generation);
  }

  /** Drop the subscription and clear everything learned from it. */
  unsubscribe(): void {
    this._generation++;
    this._key = null;
    this._failed = false;
    this._unbind?.();
    this._unbind = null;
    this._lease?.release();
    this._lease = null;
    // Data of one channel must not stay visible under the next one.
    this._setSubscribed(false);
    this._setMembers([]);
    this._setMe(null);
    if (this._message !== null) this._setMessage(null);
    this._setError(null);
    this._setConnectionState("initialized");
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
      lease = acquireChannel(Pusher, options, options.channel);
    } catch (cause) {
      this._fail(channelError("PUSHER_CHANNEL_SUBSCRIBE_FAILED", messageOf(cause)));
      return;
    }
    this._attach(lease);
  }

  private _fail(error: PusherChannelError): void {
    this._failed = true;
    this._setError(error);
  }

  private _attach(lease: ChannelLease): void {
    const { client, channel } = lease;
    this._lease = lease;

    const syncMembers = (): void => {
      const members: ChannelMember[] = [];
      channel.members?.each((member) => members.push(member));
      this._setMembers(members);
    };
    const onSubscribed = (): void => {
      syncMembers();
      this._setMe(channel.members?.me ?? null);
      this._setError(null);
      this._setSubscribed(true);
    };
    const onSubscriptionError = (raw: any): void => {
      this._setSubscribed(false);
      this._fail(lease.authFailure() ?? channelError(
        "PUSHER_CHANNEL_SUBSCRIBE_FAILED",
        typeof raw?.error === "string" ? raw.error : "The subscription was rejected.",
      ));
    };
    const onEvent = (event: string, data: unknown): void => {
      if (event.startsWith("pusher:") || event.startsWith("pusher_internal:")) return;
      if (this._events.size > 0 && !this._events.has(event)) return;
      this._setMessage({ event, data });
    };
    const onStateChange = (change: { current: string }): void => {
      // With the subscription still held, these two mean the server refused the
      // connection or no transport is usable; pusher-js does not retry either.
      this._failed = change.current === "disconnected" || change.current === "failed";
      // pusher-js drops `subscribed` without emitting anything on the channel.
      if (change.current !== "connected") {
        this._setSubscribed(false);
        this._setMembers([]);
        this._setMe(null);
      }
      this._setConnectionState(change.current as PusherConnectionState);
    };
    const onConnectionError = (raw: unknown): void => this._setError(fromConnectionError(raw));

    channel.bind_global(onEvent);
    channel.bind("pusher:subscription_succeeded", onSubscribed);
    channel.bind("pusher:subscription_error", onSubscriptionError);
    channel.bind("pusher:member_added", syncMembers);
    channel.bind("pusher:member_removed", syncMembers);
    client.connection.bind("state_change", onStateChange);
    client.connection.bind("error", onConnectionError);
    this._unbind = () => {
      channel.unbind_global(onEvent);
      channel.unbind("pusher:subscription_succeeded", onSubscribed);
      channel.unbind("pusher:subscription_error", onSubscriptionError);
      channel.unbind("pusher:member_added", syncMembers);
      channel.unbind("pusher:member_removed", syncMembers);
      client.connection.unbind("state_change", onStateChange);
      client.connection.unbind("error", onConnectionError);
    };

    this._setConnectionState(client.connection.state as PusherConnectionState);
    // Joining a channel another element already holds emits no success event.
    if (channel.subscribed) onSubscribed();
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

  private _setError(value: PusherChannelError | null): void {
    if (this._error === null && value === null) return;
    this._error = value;
    this._emit("error", value);
  }
}

function validate(options: PusherSubscriptionOptions): string | null {
  const { appKey, channel, host, cluster, scheme, port } = options;
  if (!appKey) return "`appKey` is required.";
  if (!channel) return "`channel` is required.";
  if (!host && !cluster) return "Either `host` or `cluster` is required.";
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") {
    return "`scheme` must be \"http\" or \"https\".";
  }
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
    return "`port` must be an integer between 1 and 65535.";
  }
  return null;
}
