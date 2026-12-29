// ---------------------------------------------------------------------------
// wc-bindable declaration (structurally compatible with @wc-bindable/core)
// ---------------------------------------------------------------------------

export interface IWcBindableProperty {
  name: string;
  event: string;
  getter?: (event: Event) => unknown;
}

export interface IWcBindableInput {
  name: string;
  attribute?: string;
}

export interface IWcBindableCommand {
  name: string;
  async?: boolean;
}

/**
 * Lists are mutable arrays so the type stays assignable to the
 * `WcBindableDeclaration` of older `@wc-bindable/core` releases, whose lists
 * were not `readonly`. The declaration objects themselves are frozen.
 */
export interface IWcBindable {
  protocol: "wc-bindable";
  version: number;
  properties: IWcBindableProperty[];
  inputs?: IWcBindableInput[];
  commands?: IWcBindableCommand[];
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ITagNames {
  readonly pusherChannel: string;
}

export interface IConfig {
  readonly tagNames: ITagNames;
  readonly loadPusher: PusherLoader | null;
}

export interface IWritableConfig {
  /** The tag of the element. It cannot change once the element is registered. */
  tagNames?: Partial<ITagNames>;
  /**
   * Supplies the `Pusher` constructor, or a module that exports it, such as
   * `() => import("pusher-js")`. Overrides the default lookup
   * (`globalThis.Pusher`, then `import("pusher-js")`).
   */
  loadPusher?: PusherLoader;
}

// ---------------------------------------------------------------------------
// Public values
// ---------------------------------------------------------------------------

export type PusherScheme = "http" | "https";

/** Connection states of `pusher-js`, passed through unchanged. */
export type PusherConnectionState =
  | "initialized"
  | "connecting"
  | "connected"
  | "unavailable"
  | "failed"
  | "disconnected";

export interface ChannelMessage {
  /** Exact event name on the wire, e.g. `App\Events\OrderShipped`. */
  event: string;
  data: unknown;
}

export interface ChannelMember {
  id: string;
  info: unknown;
}

export type PusherChannelErrorCode =
  | "PUSHER_CHANNEL_INVALID_OPTIONS"
  | "PUSHER_CHANNEL_CLIENT_UNAVAILABLE"
  | "PUSHER_CHANNEL_CONNECTION_ERROR"
  | "PUSHER_CHANNEL_AUTH_FAILED"
  | "PUSHER_CHANNEL_SUBSCRIBE_FAILED";

/** JSON-safe plain object. Absent keys are omitted, never `undefined`. */
export interface PusherChannelError {
  code: PusherChannelErrorCode;
  message: string;
  /** HTTP status of the authorization endpoint, when it responded. */
  status?: number;
  /** Pusher protocol error code (4000-4399) or WebSocket close code (such as 1006), when there is one. */
  pusherCode?: number;
}

export interface ChannelAuthorizationParams {
  socketId: string;
  channelName: string;
}

export interface ChannelAuthorizationResult {
  auth: string;
  channel_data?: string;
  shared_secret?: string;
}

/**
 * Replaces the built-in authorization request entirely, and has the same time
 * to answer: after 10 seconds the authorization has failed (SPEC 6.9).
 */
export type ChannelAuthorizer = (
  params: ChannelAuthorizationParams,
) => Promise<ChannelAuthorizationResult>;

/**
 * A single pair, because two CSRF headers must not be sent together: Laravel
 * reads `X-CSRF-TOKEN` before `X-XSRF-TOKEN`, so a stale one would win.
 */
export type CsrfHeader = readonly [name: "X-CSRF-TOKEN" | "X-XSRF-TOKEN", value: string];

export interface PusherConnectionOptions {
  appKey: string;
  /** WebSocket host. Required unless `cluster` (hosted Pusher) is given. */
  host?: string;
  port?: number;
  /** Defaults to `"https"`. */
  scheme?: PusherScheme;
  /** WebSocket path prefix, for servers mounted below the root. */
  path?: string;
  cluster?: string;
  /** Defaults to Laravel's `/broadcasting/auth`. */
  authEndpoint?: string;
  authHeaders?: Readonly<Record<string, string>>;
  authorizer?: ChannelAuthorizer;
  /**
   * Names the current user, in place of the session cookie, which script
   * cannot see. Part of the connection identity; never sent.
   */
  identity?: string;
  /**
   * Returns the CSRF header that may be sent to `endpoint`, or `null`. Called
   * for every authorization request so a rotated token is picked up, unless
   * `authHeaders` already has a CSRF header. Not part of the connection
   * identity.
   */
  csrfHeader?: (endpoint: string) => CsrfHeader | null;
}

export interface PusherSubscriptionOptions extends PusherConnectionOptions {
  /**
   * Full wire name, including the `private-` / `presence-` prefix. Encrypted
   * channels (`private-encrypted-`) are not supported.
   */
  channel: string;
  /** Exact event names to deliver. Empty or omitted delivers every event. */
  events?: readonly string[];
}

export interface PusherChannelValues {
  connectionState: PusherConnectionState;
  /**
   * Id of the socket that holds the subscription, while it is connected;
   * otherwise `null`. Laravel's `toOthers()` reads it from `X-Socket-ID`.
   */
  socketId: string | null;
  subscribed: boolean;
  message: ChannelMessage | null;
  members: ChannelMember[];
  me: ChannelMember | null;
  error: PusherChannelError | null;
}

// ---------------------------------------------------------------------------
// Structural view of pusher-js. The SDK is an optional peer, so its own types
// must not appear in this package's published declarations.
// ---------------------------------------------------------------------------

export interface PusherMembersLike {
  /** `id` keeps the type that `user_id` had in the authorization response. */
  me: { id: string | number; info: unknown } | null;
  each(callback: (member: ChannelMember) => void): void;
}

export interface PusherChannelLike {
  subscribed: boolean;
  subscriptionPending: boolean;
  members?: PusherMembersLike;
  bind(event: string, callback: (data: any) => void): unknown;
  unbind(event: string, callback: (data: any) => void): unknown;
  bind_global(callback: (event: string, data: unknown) => void): unknown;
  unbind_global(callback: (event: string, data: unknown) => void): unknown;
  trigger(event: string, data: unknown): boolean;
  emit(event: string, data?: unknown): unknown;
}

export interface PusherConnectionLike {
  state: string;
  socket_id?: string;
  bind(event: string, callback: (data: any) => void): unknown;
  unbind(event: string, callback: (data: any) => void): unknown;
}

export interface PusherClientLike {
  connection: PusherConnectionLike;
  channel(name: string): PusherChannelLike | undefined;
  subscribe(name: string): PusherChannelLike;
  unsubscribe(name: string): void;
  connect(): void;
  disconnect(): void;
}

export type PusherConstructor = new (appKey: string, options: any) => PusherClientLike;

/** Resolves to the constructor, or to a module in one of the shapes bundlers give it. */
export type PusherLoader = () => Promise<
  | PusherConstructor
  | { readonly default: PusherConstructor | { readonly default: PusherConstructor } }
  | { readonly Pusher: PusherConstructor }
>;
