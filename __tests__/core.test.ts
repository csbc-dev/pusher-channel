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
      connectionState: "initialized", subscribed: false, message: null, members: [], me: null, error: null,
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
      ["`host` or `cluster`", { host: undefined }],
      ["`scheme`", { scheme: "ws" as never }],
      ["`port`", { port: 0 }],
      ["`port`", { port: 65536 }],
      ["`port`", { port: Number.NaN }],
    ])("rejects an invalid %s through `error`", async (text, extra) => {
      core.subscribe({ ...options, ...extra });
      await flush();
      expect(core.error?.code).toBe("PUSHER_CHANNEL_INVALID_OPTIONS");
      expect(core.error?.message).toContain(text);
      expect(FakePusher.instances).toHaveLength(0);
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

    it("clears everything and unbinds every listener on unsubscribe", async () => {
      const { client, channel } = await open({ channel: "presence-x" });
      const idle = client.connection.size;
      const me = { id: "1", info: {} };
      channel.succeed({ me, each: (callback) => callback(me) });
      channel.emit("A", 1);

      core.unsubscribe();
      expect(core).toMatchObject({
        connectionState: "initialized", subscribed: false, message: null, members: [], me: null, error: null,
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
      expect(core).toMatchObject({ connectionState: "connecting", subscribed: false, members: [], me: null });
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
  });
});
