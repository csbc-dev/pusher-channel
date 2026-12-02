import type { PusherChannelLike, PusherClientLike } from "../src/types.js";

type Listener = (data: any) => void;

class Emitter {
  private readonly _listeners = new Map<string, Set<Listener>>();
  readonly globals = new Set<(event: string, data: unknown) => void>();

  bind(event: string, callback: Listener): void {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event)!.add(callback);
  }
  unbind(event: string, callback: Listener): void {
    this._listeners.get(event)?.delete(callback);
  }
  bind_global(callback: (event: string, data: unknown) => void): void {
    this.globals.add(callback);
  }
  unbind_global(callback: (event: string, data: unknown) => void): void {
    this.globals.delete(callback);
  }
  emit(event: string, data?: unknown): void {
    for (const callback of [...this.globals]) callback(event, data);
    for (const callback of [...(this._listeners.get(event) ?? [])]) callback(data);
  }
  /** Listener count, to assert that nothing leaks. */
  get size(): number {
    let size = this.globals.size;
    for (const set of this._listeners.values()) size += set.size;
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
    this.subscribed = true;
    this.emit("pusher:subscription_succeeded", members);
  }
}

class FakeConnection extends Emitter {
  state = "connecting";
  socket_id = "1.1";

  go(state: string): void {
    const previous = this.state;
    this.state = state;
    this.emit("state_change", { previous, current: state });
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

let counter = 0;
/** Connections are pooled per page, so every test uses its own key. */
export function uniqueKey(): string {
  return `key-${++counter}`;
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
