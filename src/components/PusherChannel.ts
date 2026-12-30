import { PusherChannelCore, isRecord } from "../core/PusherChannelCore.js";
import { SHELL_INPUTS, SHELL_WC_BINDABLE } from "../wcBindable.js";
import type {
  ChannelAuthorizer,
  ChannelMember,
  ChannelMessage,
  CsrfHeader,
  IWcBindable,
  PusherChannelError,
  PusherChannelValues,
  PusherConnectionState,
  PusherScheme,
  PusherSubscriptionOptions,
} from "../types.js";

/**
 * The CSRF header for `endpoint`. The token is a same-origin secret, so it is
 * never handed to another origin. The cookie comes first: Laravel replaces the
 * token at login, and the meta tag of a page that stays open then holds the old
 * one.
 */
function readCsrfHeader(endpoint: string): CsrfHeader | null {
  // `location.origin` is not opaque in a sandboxed frame, where reading
  // `document.cookie` throws.
  if (new URL(endpoint, document.baseURI).origin !== self.origin) return null;
  const cookie = readXsrfCookie();
  if (cookie) return ["X-XSRF-TOKEN", cookie];
  const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content");
  return meta ? ["X-CSRF-TOKEN", meta] : null;
}

function readXsrfCookie(): string | null {
  const match = /(?:^|; )XSRF-TOKEN=([^;]*)/.exec(document.cookie);
  try {
    return match && decodeURIComponent(match[1]);
  } catch {
    return null; // Not percent-encoded, so not written by Laravel.
  }
}

/** The inputs of one request, as far as the element needs them to tell a change. */
interface AppliedInputs {
  /**
   * The attributes that the request was built from, in the order of
   * `REQUEST_ATTRIBUTES`. A missing one reads as empty (SPEC 4.15).
   */
  readonly attributes: string;
  readonly authHeaders: Readonly<Record<string, string>> | null;
  readonly authorizer: ChannelAuthorizer | null;
}

/** `manual` decides whether there is a request, not what it asks for. */
const REQUEST_ATTRIBUTES = SHELL_INPUTS.flatMap(({ attribute }) =>
  attribute && attribute !== "manual" ? attribute : []);

/** By value, like the connection identity (SPEC 5.1): the setter copies the object on every write. */
function sameHeaders(
  a: Readonly<Record<string, string>> | null,
  b: Readonly<Record<string, string>> | null,
): boolean {
  // A value that is no record of headers is the Core's to refuse, and has no keys to compare.
  if (!isRecord(a) || !isRecord(b)) return a === b;
  const names = Object.keys(a);
  return names.length === Object.keys(b).length
    && names.every((name) => Object.prototype.hasOwnProperty.call(b, name) && a[name] === b[name]);
}

/**
 * `<pusher-channel>` — declarative subscription to one Pusher-protocol channel.
 *
 * Thin Case A Shell: maps attributes and DOM lifecycle onto
 * {@link PusherChannelCore}, which dispatches every event on this element.
 */
export class PusherChannel extends HTMLElement implements PusherChannelValues {
  static wcBindable: IWcBindable = SHELL_WC_BINDABLE;

  static get observedAttributes(): string[] {
    return SHELL_INPUTS.flatMap(({ attribute }) => attribute ?? []);
  }

  private readonly _core = new PusherChannelCore(this);
  private _authHeaders: Readonly<Record<string, string>> | null = null;
  private _authorizer: ChannelAuthorizer | null = null;
  /** Explicit subscribe()/unsubscribe(); `null` defers to `manual`. */
  private _requested: boolean | null = null;
  /** subscribe() was called since the last reconciliation: it retries a failed request. */
  private _commanded = false;
  /** Removed, and no command since: the next reconciliation ends `_requested`. */
  private _removed = false;
  private _scheduled = false;
  /**
   * The inputs of the request the Core has; `null` while the element asks for
   * none. A reconciliation that finds them unchanged leaves the Core alone:
   * to the Core an equal subscribe() is a retry (SPEC 6.3), and a page that
   * writes its inputs again whenever `error` changes would retry a refused
   * authorization without end (SPEC 4.15).
   */
  private _applied: AppliedInputs | null = null;

  connectedCallback(): void {
    this._removed = false; // A move is not a removal.
    // Values assigned before the definition loaded shadow the accessors.
    for (const { name } of SHELL_INPUTS) {
      if (Object.prototype.hasOwnProperty.call(this, name)) {
        const value = (this as any)[name];
        delete (this as any)[name];
        (this as any)[name] = value;
      }
    }
    this._schedule();
  }

  disconnectedCallback(): void {
    this._removed = true;
    this._schedule();
  }

  attributeChangedCallback(): void {
    this._schedule();
  }

  // --- inputs ---------------------------------------------------------------

  get appKey(): string { return this._read("app-key"); }
  set appKey(value: string | null) { this._write("app-key", value); }

  get host(): string { return this._read("host"); }
  set host(value: string | null) { this._write("host", value); }

  /** `NaN` when the attribute is present but not a number. */
  get port(): number | null {
    const value = this._read("port");
    return value === "" ? null : Number(value);
  }
  set port(value: number | string | null) { this._write("port", value); }

  get scheme(): string { return this._read("scheme"); }
  set scheme(value: string | null) { this._write("scheme", value); }

  get path(): string { return this._read("path"); }
  set path(value: string | null) { this._write("path", value); }

  get cluster(): string { return this._read("cluster"); }
  set cluster(value: string | null) { this._write("cluster", value); }

  get authEndpoint(): string { return this._read("auth-endpoint"); }
  set authEndpoint(value: string | null) { this._write("auth-endpoint", value); }

  /** Names the current user, to separate sockets. Never sent. */
  get identity(): string { return this._read("identity"); }
  set identity(value: string | number | null) { this._write("identity", value); }

  get channel(): string { return this._read("channel"); }
  set channel(value: string | null) { this._write("channel", value); }

  /** Whitespace-separated exact event names. */
  get events(): string { return this._read("events"); }
  set events(value: string | null) { this._write("events", value); }

  get manual(): boolean { return this.hasAttribute("manual"); }
  set manual(value: boolean) { this.toggleAttribute("manual", Boolean(value)); }

  get authHeaders(): Readonly<Record<string, string>> | null { return this._authHeaders; }
  set authHeaders(value: Readonly<Record<string, string>> | null) {
    // A copy of another type, such as `Headers`, would be empty and lose the
    // headers without an error. The Core reports it instead (SPEC 4.14).
    this._authHeaders = isRecord(value) ? Object.freeze({ ...value }) : value || null;
    this._schedule();
  }

  get authorizer(): ChannelAuthorizer | null { return this._authorizer; }
  set authorizer(value: ChannelAuthorizer | null) {
    this._authorizer = value;
    this._schedule();
  }

  // --- outputs --------------------------------------------------------------

  get connectionState(): PusherConnectionState { return this._core.connectionState; }
  get socketId(): string | null { return this._core.socketId; }
  get subscribed(): boolean { return this._core.subscribed; }
  get message(): ChannelMessage | null { return this._core.message; }
  get members(): ChannelMember[] { return this._core.members; }
  get me(): ChannelMember | null { return this._core.me; }
  get error(): PusherChannelError | null { return this._core.error; }

  // --- commands -------------------------------------------------------------

  subscribe(): void {
    this._request(true);
  }

  unsubscribe(): void {
    this._request(false);
  }

  send(event: string, data: unknown): boolean {
    return this._core.send(event, data);
  }

  // --- reconciliation -------------------------------------------------------

  private _request(value: boolean): void {
    this._requested = value;
    // Of several commands, the last one counts (SPEC 4.6).
    this._commanded = value;
    // A command given after a removal outlives it (SPEC 4.8).
    this._removed = false;
    this._schedule();
  }

  /**
   * Coalesce into one microtask: frameworks stamp attributes one by one, and
   * moving the element disconnects and reconnects it within one task.
   */
  private _schedule(): void {
    if (this._scheduled) return;
    this._scheduled = true;
    queueMicrotask(() => {
      this._scheduled = false;
      this._reconcile();
    });
  }

  private _reconcile(): void {
    const commanded = this._commanded;
    this._commanded = false;
    if (!this.isConnected) {
      // A removal ends a command; an element not inserted yet keeps it (SPEC 4.8).
      if (this._removed) this._requested = null;
      this._removed = false;
      this._idle();
      return;
    }
    // Incomplete is not an error: the framework may still be filling it in.
    // That holds for the server as for the key and the channel (SPEC 4.7).
    const wanted = this._requested ?? !this.manual;
    if (!wanted || !this.appKey || !this.channel || (!this.host && !this.cluster)) {
      this._idle();
      return;
    }
    const inputs: AppliedInputs = {
      attributes: JSON.stringify(REQUEST_ATTRIBUTES.map((name) => this._read(name))),
      authHeaders: this._authHeaders,
      authorizer: this._authorizer,
    };
    // Only a command, a changed input or an insertion reaches the Core (SPEC 4.15).
    if (!commanded && this._applied !== null
      && inputs.attributes === this._applied.attributes
      && sameHeaders(inputs.authHeaders, this._applied.authHeaders)
      && inputs.authorizer === this._applied.authorizer) return;
    this._applied = inputs;
    const options: PusherSubscriptionOptions = {
      appKey: this.appKey,
      channel: this.channel,
      events: this.events.split(/\s+/).filter(Boolean),
      csrfHeader: readCsrfHeader,
    };
    if (this.host) options.host = this.host;
    if (this.port !== null) options.port = this.port;
    if (this.scheme) options.scheme = this.scheme as PusherScheme;
    if (this.path) options.path = this.path;
    if (this.cluster) options.cluster = this.cluster;
    if (this.authEndpoint) options.authEndpoint = this.authEndpoint;
    if (this.identity) options.identity = this.identity;
    if (this._authHeaders) options.authHeaders = this._authHeaders;
    if (this._authorizer) options.authorizer = this._authorizer;
    this._core.subscribe(options);
  }

  /** The element asks for no subscription; whatever it asks for next is new. */
  private _idle(): void {
    this._applied = null;
    this._core.unsubscribe();
  }

  private _read(attribute: string): string {
    return this.getAttribute(attribute) ?? "";
  }

  private _write(attribute: string, value: string | number | null | undefined): void {
    if (value === null || value === undefined) this.removeAttribute(attribute);
    else this.setAttribute(attribute, String(value));
  }
}
