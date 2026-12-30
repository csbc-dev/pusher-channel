import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bind, isWcBindable } from "@wc-bindable/core";
import { setConfig } from "../src/config.js";
import { PusherChannelCore } from "../src/core/PusherChannelCore.js";
import { LINGER_MS, connectionKey } from "../src/core/connectionPool.js";
import { fromConnectionError } from "../src/core/errors.js";
import type { PusherSubscriptionOptions } from "../src/types.js";
import { FakePusher, flush, uniqueKey } from "./fakePusher.js";

describe("PusherChannelCore", () => {
  let core: PusherChannelCore;
  let options: PusherSubscriptionOptions;

  beforeEach(() => {
    vi.useFakeTimers();
    FakePusher.instances = [];
    setConfig({ loadPusher: async () => FakePusher });
    core = new PusherChannelCore();
    options = { appKey: uniqueKey(), host: "ws.test", channel: "orders" };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function open(extra: Partial<PusherSubscriptionOptions> = {}) {
    Object.assign(options, extra);
    core.subscribe(options);
    await flush();
    const client = FakePusher.last;
    return { client, channel: client.channels.get(options.channel)! };
  }

  it("is wc-bindable, and bind() delivers every declared property", async () => {
    expect(isWcBindable(core)).toBe(true);
    const seen: Record<string, unknown> = {};
    const unbind = bind(core, (name, value) => { seen[name] = value; });
    expect(seen).toEqual({
      connectionState: "initialized", socketId: null, subscribed: false, message: null, members: [], me: null,
      error: null,
    });
    const { channel } = await open();
    channel.succeed();
    channel.emit("E", 1);
    expect(seen).toMatchObject({ connectionState: "connecting", subscribed: true, message: { event: "E", data: 1 } });
    unbind();
  });

  it("freezes its declaration", () => {
    const { properties, inputs, commands } = PusherChannelCore.wcBindable;
    for (const value of [PusherChannelCore.wcBindable, properties, properties[0], inputs, commands, commands![0]]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it("dispatches on an injected target", async () => {
    const target = new EventTarget();
    core = new PusherChannelCore(target);
    const events: string[] = [];
    target.addEventListener("pusher-channel:subscribed-changed", (e) => events.push(e.type));
    (await open()).channel.succeed();
    expect(events).toHaveLength(1);
  });

  describe("options", () => {
    it.each<[string, Partial<PusherSubscriptionOptions>]>([
      ["`appKey`", { appKey: "" }],
      ["`channel`", { channel: "" }],
      // A value of another type is refused as not a string (SPEC 4.11), whether
      // startsWith() would throw on it (SPEC 6.1) or not.
      ["`channel`", { channel: 5 as never }],
      ["`channel`", { channel: new String("private-encrypted-x") as never }],
      // Also with a build of pusher-js that supports them (SPEC 4.11).
      ["`private-encrypted-`", { channel: "private-encrypted-x" }],
      ["`host` or `cluster`", { host: undefined }],
      ["`scheme`", { scheme: "ws" as never }],
      ["`port`", { port: 0 }],
      ["`port`", { port: 65536 }],
      ["`port`", { port: Number.NaN }],
      ["`events`", { events: "A B" as never }],
      ["`events`", { events: 5 as never }],
      ["`events`", { events: new Set(["A"]) as never }],
      // A filter with such a name would match no event, without an error.
      ["`events`", { events: [1] as never }],
      ["`events`", { events: ["A", null] as never }],
      // The characters of a string, or the items of an array, would be sent as headers.
      ["`authHeaders`", { authHeaders: "Bearer x" as never }],
      ["`authHeaders`", { authHeaders: ["Bearer x"] as never }],
      ["`authHeaders`", { authHeaders: new Headers({ A: "1" }) as never }],
      ["`authHeaders`", { authHeaders: new Map([["A", "1"]]) as never }],
      ["`authorizer`", { authorizer: "x" as never }],
    ])("rejects an invalid %s through `error`", async (text, extra) => {
      core.subscribe({ ...options, ...extra });
      await flush();
      expect(core.error?.code).toBe("PUSHER_CHANNEL_INVALID_OPTIONS");
      expect(core.error?.message).toContain(text);
      expect(FakePusher.instances).toHaveLength(0);
    });

    it.each([
      "host", "port", "scheme", "path", "cluster", "authEndpoint", "authHeaders", "authorizer", "identity",
      "csrfHeader", "events",
    ])("treats a null `%s` as omitted", async (name) => {
      const { client } = await open({ cluster: "eu", [name]: null } as never);
      expect(core.error).toBeNull();
      expect(Object.values(client.options)).not.toContain(null);
      expect(connectionKey(options)).toBe(connectionKey({ ...options, [name]: undefined } as never));
    });

    // SPEC 4.9. The empty `scheme` used to be refused, alone among them.
    it.each(["host", "scheme", "path", "cluster", "authEndpoint", "identity"])(
      "treats an empty `%s` as omitted",
      async (name) => {
        const sent = (client: FakePusher) => ({ ...client.options, channelAuthorization: null });
        const empty = { ...options, cluster: "eu", [name]: "" };
        core.subscribe(empty as never);
        await flush();
        expect(core.error).toBeNull();
        const first = FakePusher.last;

        // The same connection identity, so the same socket.
        new PusherChannelCore().subscribe({ ...empty, [name]: undefined, channel: "other" } as never);
        await flush();
        expect(FakePusher.instances).toEqual([first]);

        // And the same options for pusher-js as a request that leaves it out.
        new PusherChannelCore().subscribe({ ...empty, [name]: undefined, appKey: uniqueKey() } as never);
        await flush();
        expect(sent(first)).toEqual(sent(FakePusher.last));
      },
    );

    it.each([undefined, null, "orders"])("rejects %j as options without throwing", (value) => {
      core.subscribe(value as never);
      expect(core.error).toEqual({
        code: "PUSHER_CHANNEL_INVALID_OPTIONS", message: "`options` must be an object.",
      });
    });

    // subscribe() must not throw (SPEC 6.1), whatever the caller's object does
    // when it is read, and the exception may quote a value (SPEC 4.14).
    it.each<[string, (request: object) => object]>([
      ["an accessor that throws", (request) =>
        Object.defineProperty(request, "identity", { get() { throw new Error("s3cr3t"); } })],
      ["a header accessor that throws", (request) =>
        ({ ...request, authHeaders: { get A(): string { throw new Error("s3cr3t"); } } })],
      ["an `events` whose iterator throws", (request) => {
        const events = ["B"];
        (events as { [Symbol.iterator]: unknown })[Symbol.iterator] = () => { throw new Error("s3cr3t"); };
        return { ...request, events };
      }],
      ["a `toJSON` that throws", (request) =>
        ({ ...request, identity: { toJSON() { throw new Error("s3cr3t"); } } })],
      // JSON.stringify(), which names the request, throws on these.
      ["a BigInt as `identity`", (request) => ({ ...request, identity: 1n })],
      ["a BigInt as `appKey`", (request) => ({ ...request, appKey: 1n })],
      ["a BigInt as `host`", (request) => ({ ...request, host: 1n })],
      ["a BigInt as `path`", (request) => ({ ...request, path: 1n })],
      ["a BigInt as `authEndpoint`", (request) => ({ ...request, authEndpoint: 1n })],
      ["a BigInt in `authHeaders`", (request) => ({ ...request, authHeaders: { A: 1n } })],
    ])("reports %s as invalid options, without throwing and without quoting", async (_name, make) => {
      const { channel } = await open({ events: ["A"] });
      channel.succeed();
      const request = make({ ...options, events: ["B"] });
      expect(() => core.subscribe(request as never)).not.toThrow();
      expect(core.error).toEqual({
        code: "PUSHER_CHANNEL_INVALID_OPTIONS", message: "The options could not be read.",
      });
      // Like any invalid options, they end the subscription (SPEC 4.3). They
      // used to leave it, with the filter of the call that threw.
      expect(core.subscribed).toBe(false);
      channel.emit("B", 1);
      expect(core.message).toBeNull();
    });

    it("replaces an error without passing through null, and repeats none for the same input", async () => {
      const { channel } = await open();
      channel.emit("pusher:subscription_error", { error: "nope" });
      const errors: unknown[] = [];
      core.addEventListener("pusher-channel:error", (e) => errors.push((e as CustomEvent).detail?.message));
      core.subscribe({ ...options, port: 0 });
      core.subscribe({ ...options, port: 0, events: ["A"] });
      core.subscribe({ ...options, scheme: "ws" as never });
      expect(errors).toEqual([expect.stringContaining("`port`"), expect.stringContaining("`scheme`")]);
    });

    it("reads options that are not own properties", async () => {
      core.subscribe(Object.create(options));
      await flush();
      expect(FakePusher.last.appKey).toBe(options.appKey);
      expect(FakePusher.last.options.wsHost).toBe("ws.test");
      expect(FakePusher.last.channels.has("orders")).toBe(true);
    });

    it("reads each option once, so that it uses the values it checked", async () => {
      const reads: Record<string, number> = {};
      // From the second read on, these would be refused (SPEC 4.11) or make
      // subscribe() throw (SPEC 6.1).
      const later: Record<string, unknown> = { channel: "private-encrypted-x", events: 5 };
      const changing = new Proxy({ ...options, events: [], authHeaders: { A: "1" } }, {
        get: (target, name: string) => {
          reads[name] = (reads[name] ?? 0) + 1;
          return reads[name] > 1 && name in later ? later[name] : target[name as keyof typeof target];
        },
      });
      core.subscribe(changing);
      await flush();
      expect(Math.max(...Object.values(reads))).toBe(1);
      expect(reads).toMatchObject({ channel: 1, events: 1, authHeaders: 1 });
      expect(core.error).toBeNull();
      expect([...FakePusher.last.channels.keys()]).toEqual(["orders"]);
    });

    it("maps a self-hosted server onto pusher-js options", async () => {
      const { client } = await open({ port: 8080, scheme: "http", path: "/ws" });
      expect(client.appKey).toBe(options.appKey);
      expect(client.options).toMatchObject({
        cluster: "", wsHost: "ws.test", wsPort: 8080, wssPort: 8080, wsPath: "/ws",
        forceTLS: false, enabledTransports: ["ws", "wss"],
      });
    });

    it("maps a hosted cluster and defaults to TLS", async () => {
      const { client } = await open({ host: undefined, cluster: "ap3" });
      expect(client.options).toMatchObject({ cluster: "ap3", forceTLS: true });
      for (const key of ["wsHost", "wsPort", "wssPort", "wsPath"]) expect(client.options).not.toHaveProperty(key);
    });

    it("identifies connections by endpoint and credentials, not by CSRF source", () => {
      const a = async () => ({ auth: "" });
      const b = async () => ({ auth: "" });
      const key = (extra: Partial<PusherSubscriptionOptions>) => connectionKey({ ...options, ...extra });
      expect(key({ authHeaders: { A: "1", B: "2" } })).toBe(key({ authHeaders: { B: "2", A: "1" } }));
      expect(key({ csrfHeader: () => ["X-CSRF-TOKEN", "x"] })).toBe(key({}));
      expect(key({ authorizer: a })).toBe(key({ authorizer: a }));
      expect(key({ scheme: "https" })).toBe(key({}));
      // Compared after the defaults (SPEC 5.1): these two used to open two sockets.
      expect(key({ authEndpoint: "/broadcasting/auth" })).toBe(key({}));
      const distinct = [
        {}, { authorizer: a }, { authorizer: b }, { authHeaders: { A: "1" } }, { port: 1 },
        { scheme: "http" as const }, { path: "/x" }, { cluster: "eu" }, { authEndpoint: "/x" },
        { identity: "1" }, { identity: "2" },
      ].map(key);
      expect(new Set(distinct).size).toBe(distinct.length);
    });
  });

  describe("events", () => {
    it("filters by exact name and hides protocol events", async () => {
      const { channel } = await open({ events: ["A"] });
      const messages: unknown[] = [];
      core.addEventListener("pusher-channel:message", (e) => messages.push((e as CustomEvent).detail));
      for (const name of ["A", "B", "pusher:x", "pusher_internal:x"]) channel.emit(name, 1);
      expect(messages).toEqual([{ event: "A", data: 1 }]);
    });

    // The cache-miss notification of a cache channel is out of scope (SPEC 1).
    it("subscribes to a cache channel like any other, and hides its cache miss", async () => {
      const { channel } = await open({ channel: "cache-prices" });
      channel.succeed();
      channel.emit("pusher:cache_miss", {});
      expect(core).toMatchObject({ subscribed: true, message: null, error: null });
      channel.emit("price", 1);
      expect(core.message).toEqual({ event: "price", data: 1 });
    });

    it("delivers identical messages twice", async () => {
      const { channel } = await open();
      const listener = vi.fn();
      core.addEventListener("pusher-channel:message", listener);
      channel.emit("A", 1);
      channel.emit("A", 1);
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it("updates the filter without resubscribing", async () => {
      const { channel } = await open({ events: ["A"] });
      core.subscribe({ ...options, events: ["B"] });
      await flush();
      channel.emit("A", 1);
      expect(core.message).toBeNull();
      channel.emit("B", 2);
      expect(core.message).toEqual({ event: "B", data: 2 });
      expect(FakePusher.instances).toHaveLength(1);
    });

    it("delivers an event to every holder, even when one leaves inside its listener", async () => {
      const { channel } = await open();
      const other = new PusherChannelCore();
      other.subscribe(options);
      await flush();
      core.addEventListener("pusher-channel:message", () => core.unsubscribe(), { once: true });
      channel.emit("E", 1);
      expect(other.message).toEqual({ event: "E", data: 1 });
    });

    it("does not deliver an event to a holder that left while it was being delivered", async () => {
      const { channel } = await open();
      const other = new PusherChannelCore();
      other.subscribe(options);
      await flush();
      core.addEventListener("pusher-channel:message", () => other.unsubscribe(), { once: true });
      channel.emit("E", 1);
      expect(other.message).toBeNull();
    });
  });

  // A listener may call subscribe() or unsubscribe() while an update is being
  // dispatched; nothing of the request it replaced may follow (SPEC 4.10).
  describe("a listener that makes another request", () => {
    const presence = (...ids: string[]) => ({
      me: { id: ids[0], info: {} },
      each: (callback: (member: { id: string; info: unknown }) => void) => {
        for (const id of ids) callback({ id, info: {} });
      },
    });

    it("leaves the Core idle when it unsubscribes as the subscription succeeds", async () => {
      const { channel } = await open({ channel: "presence-x" });
      core.addEventListener("pusher-channel:members-changed", () => core.unsubscribe(), { once: true });
      channel.succeed(presence("1", "2"));
      expect(core).toMatchObject({
        connectionState: "initialized", subscribed: false, members: [], me: null, error: null,
      });
    });

    it("leaves no member of the old channel when it moves to another one", async () => {
      const { client, channel } = await open({ channel: "presence-x" });
      core.addEventListener("pusher-channel:members-changed", () => {
        core.subscribe({ ...options, channel: "presence-y" });
      }, { once: true });
      channel.succeed(presence("1", "2"));
      await flush();
      client.channels.get("presence-y")!.emit("pusher:subscription_error", { error: "refused" });
      expect(core).toMatchObject({ subscribed: false, members: [], me: null });
    });

    it("leaves the Core idle when it unsubscribes as the connection drops", async () => {
      const { client, channel } = await open();
      client.connection.go("connected");
      channel.succeed();
      core.addEventListener("pusher-channel:subscribed-changed", () => core.unsubscribe(), { once: true });
      client.connection.go("connecting");
      expect(core.connectionState).toBe("initialized");
    });

    it("leaves the Core idle when it unsubscribes while the Core joins a held channel", async () => {
      const { channel } = await open();
      channel.succeed();
      const late = new PusherChannelCore();
      late.addEventListener("pusher-channel:connection-state-changed", () => late.unsubscribe(), { once: true });
      late.subscribe(options);
      await flush();
      expect(late).toMatchObject({ connectionState: "initialized", subscribed: false });
    });

    it("stops another holder whose handler pusher-js still calls in the same event", async () => {
      const { channel } = await open();
      const other = new PusherChannelCore();
      other.subscribe(options);
      await flush();
      core.addEventListener("pusher-channel:subscribed-changed", () => other.unsubscribe(), { once: true });
      channel.succeed();
      expect(other).toMatchObject({ connectionState: "initialized", subscribed: false });
    });

    it("wins over the subscribe() that dropped the previous request", async () => {
      const { client, channel } = await open();
      channel.succeed();
      core.addEventListener("pusher-channel:subscribed-changed", () => {
        core.subscribe({ ...options, channel: "fallback" });
      }, { once: true });
      core.subscribe({ ...options, channel: "invoices" });
      await flush();
      expect([...client.channels.keys()]).toEqual(["fallback"]);
    });

    it("is obeyed when it drops a request while that request connects", async () => {
      const { client } = await open();
      client.connection.go("disconnected");
      const late = new PusherChannelCore();
      core.addEventListener("pusher-channel:connection-state-changed", () => late.unsubscribe(), { once: true });
      late.subscribe({ ...options, channel: "invoices" });
      await flush();
      expect(client.channels.has("invoices")).toBe(false);
      expect(late.connectionState).toBe("initialized");
    });
  });

  describe("lifecycle", () => {
    it("joins a channel another holder already subscribed", async () => {
      const { channel } = await open({ channel: "presence-x" });
      const me = { id: "1", info: {} };
      channel.succeed({ me, each: (callback) => callback(me) });

      const late = new PusherChannelCore();
      late.subscribe(options);
      await flush();
      expect(late.subscribed).toBe(true);
      expect(late.me).toEqual(me);
      expect(late.members).toEqual([me]);
    });

    // pusher-js keeps `user_id` as the authorization response typed it, but
    // the ids it lists are object keys.
    it("gives `me` the string id that `members` uses", async () => {
      const { channel } = await open({ channel: "presence-x" });
      channel.succeed({ me: { id: 1, info: {} }, each: (callback) => callback({ id: "1", info: {} }) });
      expect(core.me).toEqual({ id: "1", info: {} });
      expect(core.members).toEqual([core.me]);
    });

    it("only updates the filter of a failed request that another holder restored", async () => {
      const { client, channel } = await open({ channel: "private-x", events: ["A"] });
      channel.emit("pusher:subscription_error", { error: "nope" });
      // Joining makes pusher-js authorize the channel again, for every holder.
      const other = new PusherChannelCore();
      other.subscribe(options);
      await flush();
      channel.succeed();
      other.unsubscribe();
      expect(core).toMatchObject({ subscribed: true, error: null });

      const acquire = vi.spyOn(client, "subscribe");
      const events = vi.fn();
      for (const name of ["connection-state-changed", "subscribed-changed", "message", "error"]) {
        core.addEventListener(`pusher-channel:${name}`, events);
      }
      core.subscribe({ ...options, events: ["A", "B"] });
      await flush();
      expect(events).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      channel.emit("B", 1);
      expect(core.message).toEqual({ event: "B", data: 1 });
    });

    it("clears everything and unbinds every listener on unsubscribe", async () => {
      const { client, channel } = await open({ channel: "presence-x" });
      const idle = client.connection.size;
      const me = { id: "1", info: {} };
      channel.succeed({ me, each: (callback) => callback(me) });
      channel.emit("A", 1);

      client.connection.go("connected");
      core.unsubscribe();
      expect(core).toMatchObject({
        connectionState: "initialized", socketId: null, subscribed: false, message: null, members: [], me: null,
        error: null,
      });
      expect(channel.size).toBe(0);
      expect(client.connection.size).toBe(idle - 2);
    });

    it("closes an idle socket after the linger, and only then", async () => {
      const { client } = await open();
      core.unsubscribe();
      vi.advanceTimersByTime(LINGER_MS - 1);
      expect(client.disconnects).toBe(0);
      vi.advanceTimersByTime(1);
      expect(client.disconnects).toBe(1);
    });

    it("reuses the socket within the linger and reconnects the client after it", async () => {
      const { client } = await open();
      core.unsubscribe();
      vi.advanceTimersByTime(LINGER_MS - 1);
      core.subscribe(options);
      await flush();
      vi.advanceTimersByTime(LINGER_MS * 2);
      expect(client.disconnects).toBe(0);

      core.unsubscribe();
      vi.advanceTimersByTime(LINGER_MS);
      core.subscribe(options);
      await flush();
      expect(client.connects).toBe(1);
      expect(FakePusher.instances).toHaveLength(1);
    });

    it("keeps the socket while another channel is held", async () => {
      const { client } = await open();
      const other = new PusherChannelCore();
      other.subscribe({ ...options, channel: "other" });
      await flush();
      core.unsubscribe();
      vi.advanceTimersByTime(LINGER_MS * 2);
      expect(client.disconnects).toBe(0);
    });

    it("keeps a shared channel until its last holder leaves", async () => {
      const { client } = await open();
      const other = new PusherChannelCore();
      other.subscribe(options);
      await flush();
      core.unsubscribe();
      expect(client.channel("orders")).toBeDefined();
      other.unsubscribe();
      expect(client.channel("orders")).toBeUndefined();
    });

    it("drops an abandoned pending channel before the client resubscribes", async () => {
      const { client, channel } = await open();
      channel.subscriptionPending = true;
      core.unsubscribe();
      expect(client.channel("orders")).toBe(channel);
      channel.subscriptionPending = false;
      client.connection.go("connected");
      expect(client.channel("orders")).toBeUndefined();
    });

    it("ends a pending subscription that the server rejects, even an abandoned one", async () => {
      const { client, channel } = await open();
      const receive = (event: string, name?: string) =>
        client.connection.emit("message", { event, channel: name });
      channel.subscriptionPending = true;
      core.unsubscribe();

      receive("pusher:subscription_error", "unknown");
      receive("pusher:pong");
      receive("E", "orders");
      expect(channel.subscriptionPending).toBe(true);
      receive("pusher:subscription_error", "orders");
      expect(channel.subscriptionPending).toBe(false);
    });

    it("drops a request superseded while the SDK was loading", async () => {
      core.subscribe(options);
      core.unsubscribe();
      await flush();
      expect(FakePusher.instances).toHaveLength(0);
    });

    it("drops subscription state when the connection is lost", async () => {
      const { client, channel } = await open({ channel: "presence-x" });
      const me = { id: "1", info: {} };
      client.connection.go("connected");
      channel.succeed({ me, each: (callback) => callback(me) });
      client.connection.go("connecting");
      expect(core).toMatchObject({
        connectionState: "connecting", socketId: null, subscribed: false, members: [], me: null,
      });
    });

    // The channel is still the same one, and `error` holds the reason (SPEC 4.4).
    it("keeps `message` and `error` when the connection is lost", async () => {
      const { client, channel } = await open();
      client.connection.go("connected");
      channel.succeed();
      channel.emit("E", 1);
      const messages = vi.fn();
      core.addEventListener("pusher-channel:message", messages);
      client.connection.emit("error", { type: "WebSocketError", error: { data: { code: 1006, message: "" } } });
      for (const state of ["connecting", "unavailable"]) {
        client.connection.go(state);
        expect(core.message).toEqual({ event: "E", data: 1 });
        expect(core.error).toMatchObject({ code: "PUSHER_CHANNEL_CONNECTION_ERROR", pusherCode: 1006 });
      }
      expect(messages).not.toHaveBeenCalled();
    });

    // The state of the socket that holds the subscription (SPEC 4.3).
    it("is `initialized` once dropped, also while another holder keeps the socket connected", async () => {
      const { client } = await open();
      client.connection.go("connected");
      const other = new PusherChannelCore();
      other.subscribe({ ...options, channel: "other" });
      await flush();
      core.unsubscribe();
      expect(core.connectionState).toBe("initialized");
      expect(other.connectionState).toBe("connected");
    });
  });

  describe("socketId", () => {
    function changes(target: EventTarget): unknown[] {
      const seen: unknown[] = [];
      target.addEventListener("pusher-channel:socket-id-changed", (e) => seen.push((e as CustomEvent).detail));
      return seen;
    }

    it("is the id of the connected socket, and null before and after", async () => {
      const seen = changes(core);
      const { client } = await open();
      expect(core.socketId).toBeNull();

      client.connection.go("connected");
      expect(core.socketId).toBe("1.1");
      client.connection.go("unavailable");
      expect(core.socketId).toBeNull();
      expect(seen).toEqual(["1.1", null]);
    });

    // pusher-js keeps the id of the closed socket until the next one connects.
    it("does not report the id that pusher-js keeps after the socket closed", async () => {
      const { client } = await open();
      client.connection.go("connected");
      for (const state of ["connecting", "unavailable", "failed", "disconnected"]) {
        client.connection.go(state);
        expect(client.connection.socket_id).toBe("1.1");
        expect(core.socketId).toBeNull();
      }
    });

    it("takes the id of the new socket after a reconnect", async () => {
      const seen = changes(core);
      const { client } = await open();
      client.connection.go("connected");
      client.connection.go("connecting");
      client.connection.socket_id = "1.2";
      client.connection.go("connected");
      expect(core.socketId).toBe("1.2");
      expect(seen).toEqual(["1.1", null, "1.2"]);
    });

    it("holds the new id when `connectionState` reports `connected`", async () => {
      const { client } = await open();
      let read: string | null | undefined;
      core.addEventListener("pusher-channel:connection-state-changed", () => { read = core.socketId; });
      client.connection.go("connected");
      expect(read).toBe("1.1");
    });

    it("is the same for every holder of the socket, also one that joins it connected", async () => {
      const { client } = await open();
      client.connection.go("connected");
      const other = new PusherChannelCore();
      const seen = changes(other);
      other.subscribe({ ...options, channel: "other" });
      await flush();
      expect(other.socketId).toBe("1.1");
      expect(seen).toEqual(["1.1"]);
    });

    it("is null while idle, also when the socket stays open for another holder", async () => {
      const { client } = await open();
      client.connection.go("connected");
      const other = new PusherChannelCore();
      other.subscribe({ ...options, channel: "other" });
      await flush();
      const seen = changes(core);
      core.unsubscribe();
      expect(core.socketId).toBeNull();
      expect(other.socketId).toBe("1.1");
      expect(seen).toEqual([null]);
    });

    // The structural type leaves the field optional; never `undefined` on the surface.
    it("is null for a client that reports `connected` without an id", async () => {
      const { client } = await open();
      delete (client.connection as { socket_id?: string }).socket_id;
      client.connection.go("connected");
      expect(core.socketId).toBeNull();
    });

    it("stays while a refused subscription keeps its socket", async () => {
      const { client, channel } = await open({ channel: "private-x" });
      client.connection.go("connected");
      channel.emit("pusher:subscription_error", { error: "nope" });
      expect(core.error).not.toBeNull();
      expect(core.socketId).toBe("1.1");
    });

    it("is not reported for the socket of a superseded request", async () => {
      const { client } = await open();
      core.subscribe({ ...options, appKey: uniqueKey() });
      const seen = changes(core);
      client.connection.go("connected");
      expect(core.socketId).toBeNull();
      expect(seen).toEqual([]);
    });
  });

  describe("errors", () => {
    it("reports an SDK that cannot be loaded, and retries on request", async () => {
      setConfig({ loadPusher: () => Promise.reject(new Error("blocked")) });
      core.subscribe(options);
      await flush();
      expect(core.error).toEqual({
        code: "PUSHER_CHANNEL_CLIENT_UNAVAILABLE", message: "Could not load pusher-js: blocked",
      });
      setConfig({ loadPusher: async () => FakePusher });
      core.subscribe(options);
      await flush();
      expect(FakePusher.instances).toHaveLength(1);
      expect(core.error).toBeNull();
    });

    it("reports a loader that yields no constructor as unavailable", async () => {
      setConfig({ loadPusher: async () => ({}) as never });
      core.subscribe(options);
      await flush();
      expect(core.error?.code).toBe("PUSHER_CHANNEL_CLIENT_UNAVAILABLE");
    });

    // pusher-js emits `error` twice for a close that carries an action.
    it("reports one close once", async () => {
      const { client } = await open();
      const errors = vi.fn();
      core.addEventListener("pusher-channel:error", errors);
      const data = { code: 4200, message: "bye" };
      client.connection.emit("error", { type: "PusherError", data });
      client.connection.emit("error", { type: "WebSocketError", error: { type: "PusherError", data } });
      expect(errors).toHaveBeenCalledOnce();
    });

    it("ignores a load failure of a superseded request", async () => {
      setConfig({ loadPusher: () => Promise.reject(new Error("blocked")) });
      core.subscribe(options);
      core.unsubscribe();
      await flush();
      expect(core.error).toBeNull();
    });

    it.each([["#bad", "bad channel name"], ["throws-string", "plain string"]])(
      "reports a channel the client refuses (%s) and releases the socket",
      async (channel, message) => {
        const { client } = await open({ channel });
        expect(core.error).toEqual({ code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message });
        vi.advanceTimersByTime(LINGER_MS);
        expect(client.disconnects).toBe(1);
      },
    );

    it.each([[{ error: "nope" }, "nope"], [undefined, "The subscription was rejected."]])(
      "reports a subscription error without a typed cause",
      async (raw, message) => {
        const { channel } = await open();
        channel.emit("pusher:subscription_error", raw);
        expect(core.error).toEqual({ code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message });
        channel.succeed();
        expect(core.error).toBeNull();
      },
    );

    it("retries a refused connection on request", async () => {
      const { client } = await open();
      client.connection.emit("error", { type: "PusherError", data: { code: 4001, message: "no app" } });
      client.connection.go("disconnected");
      expect(core.error).toEqual({
        code: "PUSHER_CHANNEL_CONNECTION_ERROR", message: "no app", pusherCode: 4001,
      });
      core.subscribe(options);
      await flush();
      expect(client.connects).toBe(1);
      expect(core.error).toBeNull();
    });

    it("does not restart a healthy request", async () => {
      const { channel } = await open();
      channel.succeed();
      core.subscribe(options);
      await flush();
      expect(FakePusher.last.channels.get("orders")).toBe(channel);
      expect(core.subscribed).toBe(true);
    });

    // Such as Reverb's refusal of a client event, which any holder can cause (SPEC 6.4).
    it("keeps an error that leaves the socket open until the subscription succeeds again or is dropped", async () => {
      const refusal = { type: "PusherError", data: { code: 4200, message: "Invalid message format" } };
      const { client, channel } = await open();
      client.connection.go("connected");
      channel.succeed();
      client.connection.emit("error", refusal);
      expect(core.error?.pusherCode).toBe(4200);

      core.subscribe(options); // not failed, so not a retry (SPEC 4.1)
      await flush();
      expect(core).toMatchObject({ subscribed: true, error: { pusherCode: 4200 } });
      channel.succeed(); // as after a reconnect
      expect(core.error).toBeNull();

      client.connection.emit("error", refusal);
      core.unsubscribe();
      expect(core.error).toBeNull();
    });

    // pusher-js keeps trying by itself; `connectionState` reports it (SPEC 6.10).
    it("sets no error for `unavailable` alone, and does not count it as a failure", async () => {
      const { client, channel } = await open();
      client.connection.go("unavailable");
      expect(core).toMatchObject({ connectionState: "unavailable", error: null });
      core.subscribe(options);
      await flush();
      expect(client.channels.get("orders")).toBe(channel);
      expect(client.connects).toBe(0);
    });

    // The loader bounds the load, which is the browser or `loadPusher` (SPEC 6.11).
    it("sets no time limit on a load, and asks the loader again after unsubscribe()", async () => {
      const loader = vi.fn(() => new Promise<never>(() => {}));
      setConfig({ loadPusher: loader });
      core.subscribe(options);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(core).toMatchObject({ connectionState: "initialized", error: null });

      core.subscribe(options); // nothing has failed, so nothing is retried
      await flush();
      expect(loader).toHaveBeenCalledOnce();
      core.unsubscribe();
      core.subscribe(options);
      await flush();
      expect(loader).toHaveBeenCalledTimes(2);
    });

    it("normalises the shapes pusher-js uses", () => {
      const code = "PUSHER_CHANNEL_CONNECTION_ERROR";
      const generic = "The connection reported an error.";
      expect(fromConnectionError({ error: { data: { code: 4100, message: "busy" } } }))
        .toEqual({ code, message: "busy", pusherCode: 4100 });
      expect(fromConnectionError({ error: { data: { code: 1006, message: "" } } }))
        .toEqual({ code, message: generic, pusherCode: 1006 });
      expect(fromConnectionError({ type: "WebSocketError" })).toEqual({ code, message: generic });
      expect(fromConnectionError(undefined)).toEqual({ code, message: generic });
    });
  });

  describe("send()", () => {
    it("sends on a subscribed private channel", async () => {
      const { channel } = await open({ channel: "private-x" });
      channel.succeed();
      expect(core.send("client-a", { n: 1 })).toBe(true);
      expect(channel.triggered).toEqual([["client-a", { n: 1 }]]);
    });

    it("throws on misuse", async () => {
      expect(() => core.send("client-a", 1)).toThrow(/not subscribed/);
      const { channel } = await open();
      expect(() => core.send("client-a", 1)).toThrow(/not subscribed/);
      channel.succeed();
      expect(() => core.send("a", 1)).toThrow(/client-/);
      expect(() => core.send(1 as never, 1)).toThrow(/client-/);
      expect(() => core.send("client-a", 1)).toThrow(/private or presence/);
    });

    // After its checks, the answer is the client's (SPEC 6.2).
    it("returns what the client returns, and passes on what it throws", async () => {
      const { channel } = await open({ channel: "private-x" });
      channel.succeed();
      const trigger = vi.spyOn(channel, "trigger").mockReturnValue(false);
      expect(core.send("client-a", 1)).toBe(false); // no socket took the frame; not an error
      trigger.mockImplementation(() => { throw new TypeError("Converting circular structure to JSON"); });
      expect(() => core.send("client-a", 1)).toThrow(TypeError);
    });
  });
});
