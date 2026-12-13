import type { PusherChannelLike, PusherClientLike } from "../src/types.js";

type Listener = (data: any) => void;
type GlobalListener = (event: string, data: unknown) => void;

/**
 * Keeps callbacks as pusher-js 8 does. Binding appends to an array, unbinding
 * replaces the array with a filtered copy, and emit() walks the arrays by
 * index. So a global callback that unbinds itself makes the next one miss the
 * event, and a callback bound to the event name still runs when it is unbound
 * during the emit. One bound to the name during the emit runs too, unless an
 * unbind replaced the array first. A callback bound twice runs twice, and one
 * unbind removes both.
 */
class Emitter {
  private readonly _listeners = new Map<string, Listener[]>();
  private _globals: GlobalListener[] = [];

  bind(event: string, callback: Listener): void {
    const listeners = this._listeners.get(event);
    if (listeners) listeners.push(callback);
    else this._listeners.set(event, [callback]);
  }
  unbind(event: string, callback: Listener): void {
    const rest = (this._listeners.get(event) ?? []).filter((listener) => listener !== callback);
    if (rest.length > 0) this._listeners.set(event, rest);
    else this._listeners.delete(event);
  }
  bind_global(callback: GlobalListener): void {
    this._globals.push(callback);
  }
  unbind_global(callback: GlobalListener): void {
    this._globals = this._globals.filter((global) => global !== callback);
  }
  emit(event: string, data?: unknown): void {
    for (let i = 0; i < this._globals.length; i++) this._globals[i](event, data);
    const listeners = this._listeners.get(event) ?? [];
    for (let i = 0; i < listeners.length; i++) listeners[i](data);
  }
  /** Listener count, to assert that nothing leaks. */
  get size(): number {
    let size = this._globals.length;
    for (const listeners of this._listeners.values()) size += listeners.length;
    return size;
  }
}

export class FakeChannel extends Emitter implements PusherChannelLike {
  subscribed = false;
  /** Like pusher-js, a pending channel survives unsubscribe(). */
  subscriptionPending = false;
  members?: PusherChannelLike["members"];
  readonly triggered: [string, unknown][] = [];

  constructor(readonly name: string) {
    super();
  }
  trigger(event: string, data: unknown): boolean {
    this.triggered.push([event, data]);
    return true;
  }
  succeed(members?: PusherChannelLike["members"]): void {
    this.members = members;
    this.subscriptionPending = false;
    this.subscribed = true;
    this.emit("pusher:subscription_succeeded", members);
  }
}

class FakeConnection extends Emitter {
  state = "connecting";
  socket_id = "1.1";

  /** Like pusher-js: `state_change` first, then the state by its own name. */
  go(state: string): void {
    const previous = this.state;
    this.state = state;
    this.emit("state_change", { previous, current: state });
    this.emit(state);
  }
}

/** Unit-level stand-in. The real client is exercised by tests/integration. */
export class FakePusher implements PusherClientLike {
  static instances: FakePusher[] = [];
  static get last(): FakePusher {
    return FakePusher.instances[FakePusher.instances.length - 1];
  }

  readonly connection = new FakeConnection();
  readonly channels = new Map<string, FakeChannel>();
  connects = 0;
  disconnects = 0;

  constructor(readonly appKey: string, readonly options: any) {
    FakePusher.instances.push(this);
  }
  channel(name: string): FakeChannel | undefined {
    return this.channels.get(name);
  }
  subscribe(name: string): FakeChannel {
    if (name.startsWith("#")) throw new Error("bad channel name");
    if (name === "throws-string") throw "plain string";
    let channel = this.channels.get(name);
    if (!channel) this.channels.set(name, (channel = new FakeChannel(name)));
    return channel;
  }
  unsubscribe(name: string): void {
    if (!this.channels.get(name)?.subscriptionPending) this.channels.delete(name);
  }
  connect(): void {
    this.connects++;
    this.connection.go("connecting");
  }
  disconnect(): void {
    this.disconnects++;
    this.connection.go("disconnected");
  }
}

/**
 * Sends subscriptions as pusher-js does: at once while the socket is open, and
 * its whole table when the socket connects, from a listener bound before any of
 * the pool's. A sent channel is pending until it is answered. A signed one is
 * authorized first, through the handler the pool installed.
 */
export class SendingPusher extends FakePusher {
  constructor(appKey: string, options: any) {
    super(appKey, options);
    this.connection.bind("connected", () => {
      for (const channel of this.channels.values()) {
        // pusher-js forgets both when the socket drops.
        channel.subscribed = false;
        channel.subscriptionPending = false;
        this._send(channel);
      }
    });
  }
  override subscribe(name: string): FakeChannel {
    const channel = super.subscribe(name);
    if (this.connection.state === "connected") this._send(channel);
    return channel;
  }
  private _send(channel: FakeChannel): void {
    if (channel.subscribed || channel.subscriptionPending) return;
    channel.subscriptionPending = true;
    if (!/^(?:private|presence)-/.test(channel.name)) return;
    this.options.channelAuthorization.customHandler(
      { socketId: this.connection.socket_id, channelName: channel.name },
      (error: Error | null) => {
        if (!error) return;
        channel.subscriptionPending = false;
        channel.emit("pusher:subscription_error", { type: "AuthError", error: error.message });
      },
    );
  }
}

let counter = 0;
/** Connections are pooled per page, so every test uses its own key. */
export function uniqueKey(): string {
  return `key-${++counter}`;
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
