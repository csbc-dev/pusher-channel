import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PusherChannelCore } from "../../src/core/PusherChannelCore.js";
import type { PusherSubscriptionOptions } from "../../src/types.js";
import { APP_KEY, FakePusherServer } from "./fakePusherServer.js";

const WAIT = { timeout: 8_000, interval: 10 };

describe("PusherChannelCore with the real pusher-js", () => {
  let server: FakePusherServer;
  let cores: PusherChannelCore[];

  beforeEach(async () => {
    server = new FakePusherServer();
    await server.start();
    cores = [];
  });

  afterEach(async () => {
    for (const core of cores) core.unsubscribe();
    // Wait out the linger so no client keeps retrying against a dead server.
    await vi.waitFor(() => expect(server.connections.size).toBe(0), WAIT);
    await server.stop();
  });

  function create(): PusherChannelCore {
    const core = new PusherChannelCore();
    cores.push(core);
    return core;
  }

  function options(channel: string, extra: Partial<PusherSubscriptionOptions> = {}): PusherSubscriptionOptions {
    return {
      appKey: APP_KEY,
      host: "127.0.0.1",
      port: server.port,
      scheme: "http",
      authEndpoint: server.authEndpoint,
      channel,
      ...extra,
    };
  }

  async function subscribed(channel: string, extra: Partial<PusherSubscriptionOptions> = {}) {
    const core = create();
    core.subscribe(options(channel, extra));
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    return core;
  }

  it("receives events on a public channel without asking for authorization", async () => {
    const core = await subscribed("orders");
    expect(core.connectionState).toBe("connected");

    server.broadcast("orders", "App\\Events\\OrderShipped", { id: 7 });
    await vi.waitFor(() => expect(core.message).not.toBeNull(), WAIT);

    expect(core.message).toEqual({ event: "App\\Events\\OrderShipped", data: { id: 7 } });
    expect(server.authRequests).toHaveLength(0);
  });

  it("authorizes a private channel with headers and a CSRF header", async () => {
    await subscribed("private-orders.1", {
      authHeaders: { Authorization: "Bearer t" },
      csrfHeader: () => ["X-XSRF-TOKEN", "csrf"],
    });
    const [request] = server.authRequests;
    expect(request.body.get("channel_name")).toBe("private-orders.1");
    expect(request.body.get("socket_id")).toMatch(/^1\.\d+$/);
    expect(request.headers.authorization).toBe("Bearer t");
    expect(request.headers["x-xsrf-token"]).toBe("csrf");
    expect(request.headers).not.toHaveProperty("x-csrf-token");
  });

  it("reports the HTTP status of a rejected authorization, without the body", async () => {
    server.onAuth = async () => ({ status: 403, body: "secret detail" });
    const core = create();
    core.subscribe(options("private-orders.1"));
    await vi.waitFor(() => expect(core.error).not.toBeNull(), WAIT);

    expect(core.subscribed).toBe(false);
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_AUTH_FAILED",
      message: "Channel authorization was rejected (HTTP 403).",
      status: 403,
    });
  });

  it.each([302, 307])("does not carry its headers along a %i redirect", async (status) => {
    const elsewhere = new FakePusherServer();
    await elsewhere.start();
    elsewhere.onAuth = async () => ({ status: 200, body: "{}" });
    server.onAuth = async () => ({ status, body: "", location: elsewhere.authEndpoint });

    const core = create();
    core.subscribe(options("private-orders.1", { csrfHeader: () => ["X-XSRF-TOKEN", "secret"] }));
    await vi.waitFor(() => expect(core.error).not.toBeNull(), WAIT);
    await elsewhere.stop();

    expect(elsewhere.authRequests).toEqual([]);
    expect(core.error?.code).toBe("PUSHER_CHANNEL_AUTH_FAILED");
    expect(core.error).not.toHaveProperty("status");
  });

  it("treats a login page as an authorization failure, without quoting it", async () => {
    server.onAuth = async () => ({ status: 200, body: "<html>" });
    const core = create();
    core.subscribe(options("private-orders.1"));
    await vi.waitFor(() => expect(core.error?.code).toBe("PUSHER_CHANNEL_AUTH_FAILED"), WAIT);
    expect(core.error?.status).toBe(200);
    expect(core.error?.message).not.toContain("<html>");
  });

  it("does not quote a header value that fetch rejects", async () => {
    const core = create();
    core.subscribe(options("private-orders.1", { authHeaders: { Authorization: "Bearer s3cr3t\nx" } }));
    await vi.waitFor(() => expect(core.error?.code).toBe("PUSHER_CHANNEL_AUTH_FAILED"), WAIT);
    expect(JSON.stringify(core.error)).not.toContain("s3cr3t");
    expect(server.authRequests).toEqual([]);
  });

  it("exposes presence members and tracks joins and leaves", async () => {
    const core = await subscribed("presence-room.1");
    expect(core.me).toEqual({ id: "u1", info: { name: "Me" } });
    expect(core.members).toEqual([{ id: "u1", info: { name: "Me" } }]);

    server.broadcast("presence-room.1", "pusher_internal:member_added", {
      user_id: "u2",
      user_info: { name: "You" },
    });
    await vi.waitFor(() => expect(core.members).toHaveLength(2), WAIT);

    server.broadcast("presence-room.1", "pusher_internal:member_removed", { user_id: "u2" });
    await vi.waitFor(() => expect(core.members).toHaveLength(1), WAIT);
    expect(core.message).toBeNull();
  });

  it("delivers client events to the other socket only", async () => {
    const sender = await subscribed("private-chat", { authHeaders: { "X-User": "a" } });
    const receiver = await subscribed("private-chat", { authHeaders: { "X-User": "b" } });

    expect(sender.send("client-typing", { on: true })).toBe(true);
    await vi.waitFor(() => expect(receiver.message).not.toBeNull(), WAIT);

    expect(receiver.message).toEqual({ event: "client-typing", data: { on: true } });
    expect(sender.message).toBeNull();
  });

  it("shares one socket and one subscription between equal requests", async () => {
    const first = await subscribed("orders");
    const second = await subscribed("orders");
    expect(server.totalConnections).toBe(1);
    expect(server.frames.filter((f) => f === "pusher:subscribe orders")).toHaveLength(1);

    first.unsubscribe();
    server.broadcast("orders", "E", 1);
    await vi.waitFor(() => expect(second.message).toEqual({ event: "E", data: 1 }), WAIT);
    expect(first.message).toBeNull();
    expect(server.subscribers("orders")).toBe(1);
  });

  it("keeps different credentials on different sockets", async () => {
    await subscribed("private-a", { authHeaders: { Authorization: "Bearer 1" } });
    await subscribed("private-a", { authHeaders: { Authorization: "Bearer 2" } });
    expect(server.totalConnections).toBe(2);
  });

  it("closes the socket after the last subscription and reopens on demand", async () => {
    const core = await subscribed("orders");
    core.unsubscribe();
    expect(core.connectionState).toBe("initialized");
    await vi.waitFor(() => expect(server.connections.size).toBe(0), WAIT);

    core.subscribe(options("orders"));
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    expect(server.totalConnections).toBe(2);
  });

  it("switches channels without reconnecting and clears the old data", async () => {
    const core = await subscribed("orders");
    server.broadcast("orders", "E", 1);
    await vi.waitFor(() => expect(core.message).not.toBeNull(), WAIT);

    core.subscribe(options("invoices"));
    expect(core.message).toBeNull();
    expect(core.subscribed).toBe(false);
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);

    expect(server.totalConnections).toBe(1);
    expect(server.subscribers("orders")).toBe(0);
  });

  it("drops `subscribed` when the socket dies and resubscribes with a fresh signature", async () => {
    const core = await subscribed("private-orders.1");
    const states: boolean[] = [];
    core.addEventListener("pusher-channel:subscribed-changed", (e) => states.push((e as CustomEvent).detail));

    server.dropAll();
    await vi.waitFor(() => expect(states).toEqual([false, true]), WAIT);

    expect(server.authRequests).toHaveLength(2);
    expect(core.error).toBeNull();
  });

  it("does not resubscribe a channel that was abandoned while authorization was pending", async () => {
    const keeper = await subscribed("orders");
    let answer!: (value: { status: number; body: string }) => void;
    server.onAuth = () => new Promise((resolve) => { answer = resolve; });
    const leaver = create();
    leaver.subscribe(options("private-gone"));
    await vi.waitFor(() => expect(server.authRequests).toHaveLength(1), WAIT);

    leaver.unsubscribe();
    server.onAuth = null;
    answer({ status: 500, body: "" });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const reconnected: boolean[] = [];
    keeper.addEventListener("pusher-channel:subscribed-changed", (e) => reconnected.push((e as CustomEvent).detail));
    server.dropAll();
    await vi.waitFor(() => expect(reconnected).toEqual([false, true]), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(server.frames).not.toContain("pusher:subscribe private-gone");
    expect(server.authRequests).toHaveLength(1);
  });

  it("does not resubscribe a channel abandoned when the socket drops before the answer", async () => {
    const keeper = await subscribed("orders");
    server.onAuth = () => new Promise(() => {});
    const leaver = create();
    leaver.subscribe(options("private-gone"));
    await vi.waitFor(() => expect(server.authRequests).toHaveLength(1), WAIT);
    leaver.unsubscribe();
    server.onAuth = null;

    const reconnected: boolean[] = [];
    keeper.addEventListener("pusher-channel:subscribed-changed", (e) => reconnected.push((e as CustomEvent).detail));
    server.dropAll();
    await vi.waitFor(() => expect(reconnected).toEqual([false, true]), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(server.frames).not.toContain("pusher:subscribe private-gone");
    expect(server.authRequests).toHaveLength(1);
  });

  it("discards a signature that arrives after its socket is gone", async () => {
    const core = create();
    const errors: unknown[] = [];
    core.addEventListener("pusher-channel:error", (e) => errors.push((e as CustomEvent).detail));
    let answer!: (value: null) => void;
    server.onAuth = () => new Promise((resolve) => { answer = resolve; });
    core.subscribe(options("private-orders.1"));
    await vi.waitFor(() => expect(server.authRequests).toHaveLength(1), WAIT);

    server.onAuth = null;
    server.dropAll();
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    answer(null);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(server.frames.filter((f) => f === "pusher:subscribe private-orders.1")).toHaveLength(1);
    // The drop itself is reported (1006) and cleared by the new subscription;
    // the stale signature must not add a 4009.
    expect(errors).toEqual([expect.objectContaining({ pusherCode: 1006 }), null]);
  });

  it("retries a rejected authorization when subscribe() is called again", async () => {
    server.onAuth = async () => ({ status: 403, body: "" });
    const core = create();
    core.subscribe(options("private-orders.1"));
    await vi.waitFor(() => expect(core.error?.status).toBe(403), WAIT);

    server.onAuth = null;
    core.subscribe(options("private-orders.1"));
    expect(core.error).toBeNull();
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    expect(server.totalConnections).toBe(1);
  });

  it("retries a subscription that the server itself rejected", async () => {
    server.subscriptionError = { type: "LimitReached", error: "Connection is over channel quota", status: 4300 };
    const core = create();
    core.subscribe(options("orders"));
    await vi.waitFor(() => expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Connection is over channel quota",
    }), WAIT);

    server.subscriptionError = null;
    core.subscribe(options("orders"));
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    expect(server.totalConnections).toBe(1);
  });

  // The next two record what Case A gives up (ADR 0001).
  it("applies a withdrawn permission at the next connection, not before", async () => {
    const core = await subscribed("private-orders.1");
    server.onAuth = async () => ({ status: 403, body: "" });

    server.broadcast("private-orders.1", "E", 1);
    await vi.waitFor(() => expect(core.message).toEqual({ event: "E", data: 1 }), WAIT);

    server.dropAll();
    await vi.waitFor(() => expect(core.error?.status).toBe(403), WAIT);
    expect(core.subscribed).toBe(false);
    expect(server.subscribers("private-orders.1")).toBe(0);
  });

  it("authorizes a later holder of a held channel only under another identity, which is never sent", async () => {
    await subscribed("private-orders.1", { identity: "first-user" });
    await subscribed("private-orders.1", { identity: "first-user" });
    expect(server.authRequests).toHaveLength(1);

    await subscribed("private-orders.1", { identity: "second-user" });
    expect(server.authRequests).toHaveLength(2);
    expect(server.raw.join()).toContain("private-orders.1");
    expect(server.raw.join()).not.toMatch(/(first|second)-user/);
  });

  it("surfaces a refused connection with its protocol code and stops", async () => {
    const core = create();
    core.subscribe(options("orders", { appKey: "unknown" }));
    await vi.waitFor(() => expect(core.connectionState).toBe("disconnected"), WAIT);
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_CONNECTION_ERROR",
      message: "Application does not exist",
      pusherCode: 4001,
    });
  });

  it("reports an encrypted channel as unsupported by the plain client", async () => {
    const core = create();
    core.subscribe(options("private-encrypted-x"));
    await vi.waitFor(() => expect(core.error?.code).toBe("PUSHER_CHANNEL_SUBSCRIBE_FAILED"), WAIT);
  });
});
