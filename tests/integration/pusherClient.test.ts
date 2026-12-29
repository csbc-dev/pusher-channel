import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_TIMEOUT_MS } from "../../src/core/authorizeChannel.js";
import { ANSWER_TIMEOUT_MS } from "../../src/core/connectionPool.js";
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

  /**
   * For a test that fakes `setTimeout` to reach a time limit. Waits until `done`,
   * for at most `ms` of real time, in turns of the event loop. The faked clock
   * stands still, but what is due at once runs: pusher-js sends every frame
   * from a `setTimeout` of 0.
   */
  async function turns(done: () => boolean, ms = WAIT.timeout): Promise<void> {
    const end = performance.now() + ms;
    while (!done() && performance.now() < end) {
      vi.advanceTimersByTime(0);
      await new Promise((resolve) => setImmediate(resolve));
    }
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

  it("gives `me` the string id that `members` uses, also for a numeric user_id", async () => {
    server.presenceMember = { user_id: 1, user_info: { name: "Me" } };
    const core = await subscribed("presence-room.1");
    expect(core.me).toEqual({ id: "1", info: { name: "Me" } });
    expect(core.members).toEqual([core.me]);
  });

  // The protocol does not send a client event back to its socket, so a holder
  // that shares the sender's socket misses it too (SPEC 5.2).
  it("delivers client events to the other socket only", async () => {
    const sender = await subscribed("private-chat", { authHeaders: { "X-User": "a" } });
    const neighbour = await subscribed("private-chat", { authHeaders: { "X-User": "a" } });
    const receiver = await subscribed("private-chat", { authHeaders: { "X-User": "b" } });
    expect(server.totalConnections).toBe(2);

    expect(sender.send("client-typing", { on: true })).toBe(true);
    await vi.waitFor(() => expect(receiver.message).not.toBeNull(), WAIT);

    expect(receiver.message).toEqual({ event: "client-typing", data: { on: true } });
    expect(sender.message).toBeNull();
    expect(neighbour.message).toBeNull();
  });

  // After its own checks, send() answers as pusher-js does (SPEC 6.2).
  it("hands a client event to pusher-js, and passes on what it throws for data that JSON cannot hold", async () => {
    const core = await subscribed("private-chat");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => core.send("client-typing", circular)).toThrow(TypeError);
    expect(() => core.send("client-typing", 1n)).toThrow(TypeError);
    expect(core.send("client-typing", undefined)).toBe(true);

    await vi.waitFor(() => expect(server.frames).toContain("client-typing private-chat"), WAIT);
    expect(server.frames.filter((frame) => frame.startsWith("client-typing"))).toHaveLength(1);
    expect(core.error).toBeNull();
  });

  // The component leaves `user_id` to the server (SPEC 3.6, 6.5).
  it("accepts a presence channel_data without `user_id`, and then has no `me`", async () => {
    server.presenceMember = {} as never;
    const core = await subscribed("presence-room.1");
    expect(core).toMatchObject({ me: null, members: [], error: null });
  });

  // The cache-miss notification is out of scope; the channel is not (SPEC 1).
  it("subscribes to a cache channel like any other, without its cache miss", async () => {
    const core = await subscribed("cache-prices");
    const seen: unknown[] = [];
    core.addEventListener("pusher-channel:message", (e) => seen.push((e as CustomEvent).detail?.event));
    server.broadcast("cache-prices", "pusher:cache_miss", {});
    server.broadcast("cache-prices", "price", { v: 1 });
    await vi.waitFor(() => expect(core.message).toEqual({ event: "price", data: { v: 1 } }), WAIT);
    expect(seen).toEqual(["price"]);
    expect(core.error).toBeNull();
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

  it("delivers an event to every holder, even when one leaves inside its listener", async () => {
    const leaver = await subscribed("orders");
    const stayer = await subscribed("orders");
    const seen: unknown[] = [];
    stayer.addEventListener("pusher-channel:message", (e) => seen.push((e as CustomEvent).detail?.event));
    leaver.addEventListener("pusher-channel:message", () => leaver.unsubscribe(), { once: true });

    server.broadcast("orders", "E", 1);
    server.broadcast("orders", "F", 2);
    await vi.waitFor(() => expect(seen).toContain("F"), WAIT);
    expect(seen).toEqual(["E", "F"]);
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

  it("exposes the socket id that the server assigned and signs for, and the new one after a reconnect", async () => {
    const core = await subscribed("private-orders.1");
    const holder = await subscribed("orders");
    const [first] = server.connections;
    expect(core.socketId).toBe(first.socketId);
    expect(holder.socketId).toBe(first.socketId);
    expect(server.authRequests[0].body.get("socket_id")).toBe(first.socketId);

    const seen: unknown[] = [];
    core.addEventListener("pusher-channel:socket-id-changed", (e) => seen.push((e as CustomEvent).detail));
    server.dropAll();
    await vi.waitFor(() => expect(seen).toHaveLength(2), WAIT);
    const [second] = server.connections;
    expect(second.socketId).not.toBe(first.socketId);
    expect(seen).toEqual([null, second.socketId]);
    expect(holder.socketId).toBe(second.socketId);
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    expect(server.authRequests[1].body.get("socket_id")).toBe(second.socketId);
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

  it("only updates the filter of a failed request that another holder restored", async () => {
    let calls = 0;
    server.onAuth = async () => (++calls === 1 ? { status: 500, body: "" } : null);
    const restored = create();
    restored.subscribe(options("private-orders.1", { events: ["A"] }));
    await vi.waitFor(() => expect(restored.error?.status).toBe(500), WAIT);

    // Joining makes pusher-js authorize the channel again, for both holders.
    const other = await subscribed("private-orders.1");
    expect(restored).toMatchObject({ subscribed: true, error: null });
    other.unsubscribe();

    const seen: string[] = [];
    for (const name of ["connection-state-changed", "subscribed-changed", "message", "error"]) {
      restored.addEventListener(`pusher-channel:${name}`, () => seen.push(name));
    }
    restored.subscribe(options("private-orders.1", { events: ["A", "B"] }));
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(seen).toEqual([]);
    expect(server.authRequests).toHaveLength(2);
    expect(server.frames.filter((f) => f.endsWith(" private-orders.1"))).toEqual(["pusher:subscribe private-orders.1"]);
    server.broadcast("private-orders.1", "B", 1);
    await vi.waitFor(() => expect(restored.message).toEqual({ event: "B", data: 1 }), WAIT);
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

  // pusher-js keeps a channel pending while its authorization has no answer,
  // and for a pending channel it asks nobody again. Only the time limit ends
  // that (SPEC 6.9).
  it("gives up on an authorizer that does not answer, so that an equal subscribe() can ask again", async () => {
    let calls = 0;
    const authorizer = async ({ socketId, channelName }: { socketId: string; channelName: string }) => {
      if (++calls === 1) return new Promise<never>(() => {});
      const response = await fetch(server.authEndpoint, {
        method: "POST",
        body: new URLSearchParams({ socket_id: socketId, channel_name: channelName }),
      });
      return response.json();
    };
    await subscribed("orders", { authorizer }); // keeps the socket open throughout
    const core = create();
    const request = options("private-orders.1", { authorizer });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      core.subscribe(request);
      await turns(() => calls === 1);
      expect(calls).toBe(1);

      // Neither of these makes pusher-js ask again.
      core.subscribe(request);
      core.unsubscribe();
      core.subscribe(request);
      await turns(() => false, 200);
      expect(calls).toBe(1);
      expect(core).toMatchObject({ connectionState: "connected", subscribed: false, error: null });

      vi.advanceTimersByTime(AUTH_TIMEOUT_MS);
      await turns(() => core.error !== null);
    } finally {
      vi.useRealTimers();
    }
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_AUTH_FAILED",
      message: "Channel authorization failed: The authorizer did not answer in time.",
    });

    core.subscribe(request);
    await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
    expect(calls).toBe(2);
    expect(core.error).toBeNull();
    expect(server.totalConnections).toBe(1);
  });

  // pusher-js keeps a channel pending until the server answers by name, and
  // sends nothing for a pending channel. Only the time limit ends that
  // (SPEC 6.12).
  describe("a subscription the server does not answer", () => {
    const UNANSWERED = {
      code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED",
      message: "The server did not answer the subscription in time.",
    };
    const sent = (frame: string) => server.frames.filter((each) => each === frame).length;

    it.each(["orders", "private-orders.1"])(
      "ends `%s` when a `pusher:error` that names no channel is all it gets, so that an equal subscribe() sends it again",
      async (channel) => {
        await subscribed("news"); // keeps the socket open throughout
        const core = create();
        const request = options(channel);
        server.namelessError = { code: 4200, message: "Invalid message format" };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          core.subscribe(request);
          await turns(() => core.error !== null);
          expect(core.error).toEqual({
            code: "PUSHER_CHANNEL_CONNECTION_ERROR", message: "Invalid message format", pusherCode: 4200,
          });

          // Neither of these makes pusher-js send it again.
          core.subscribe(request);
          core.unsubscribe();
          core.subscribe(request);
          await turns(() => false, 200);
          expect(sent(`pusher:subscribe ${channel}`)).toBe(1);
          expect(core).toMatchObject({ connectionState: "connected", subscribed: false, error: null });

          vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
        } finally {
          vi.useRealTimers();
        }
        expect(core.error).toEqual(UNANSWERED);

        server.namelessError = null;
        core.subscribe(request);
        await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
        expect(sent(`pusher:subscribe ${channel}`)).toBe(2);
        expect(core.error).toBeNull();
        expect(server.totalConnections).toBe(1);
      },
    );

    /** A presence subscription that the server holds, and whose success it sends only after the limit. */
    async function expired() {
      server.holdPresence = true;
      const keeper = await subscribed("news"); // keeps the socket open throughout
      const core = create();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        core.subscribe(options("presence-team.1"));
        await turns(() => server.subscribers("presence-team.1") === 1);
        expect(server.subscribers("presence-team.1")).toBe(1);
        vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
      } finally {
        vi.useRealTimers();
      }
      expect(core).toMatchObject({ subscribed: false, error: UNANSWERED });
      return { core, keeper };
    }

    it("becomes subscribed when the server accepts it after the limit", async () => {
      const { core, keeper } = await expired();
      server.releasePresence();
      await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
      expect(core).toMatchObject({ error: null, me: { id: "u1", info: { name: "Me" } } });
      expect(keeper).toMatchObject({ subscribed: true, error: null });
      expect(sent("pusher:subscribe presence-team.1")).toBe(1);
    });

    it("is unsubscribed when the server accepts it after its holders left", async () => {
      const { core } = await expired();
      core.unsubscribe();
      server.releasePresence();
      await vi.waitFor(() => expect(server.subscribers("presence-team.1")).toBe(0), WAIT);
      expect(sent("pusher:unsubscribe presence-team.1")).toBe(1);
    });

    it("is sent again by an equal subscribe(), and the two answers leave it subscribed once", async () => {
      const { core } = await expired();
      core.subscribe(options("presence-team.1"));
      await vi.waitFor(() => expect(sent("pusher:subscribe presence-team.1")).toBe(2), WAIT);
      server.releasePresence();
      await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
      expect(core.error).toBeNull();

      core.unsubscribe();
      await vi.waitFor(() => expect(server.subscribers("presence-team.1")).toBe(0), WAIT);
    });
  });

  describe("a signature the server refuses", () => {
    // The server answers with a `pusher:error` 4009 that names no channel, as
    // Reverb does, and keeps the socket open.
    type Params = { socketId: string; channelName: string };
    const signed = async ({ socketId, channelName }: Params) => {
      const response = await fetch(server.authEndpoint, {
        method: "POST",
        body: new URLSearchParams({ socket_id: socketId, channel_name: channelName }),
      });
      return response.json();
    };
    let good: boolean;
    const authorizer = async (params: Params) => (good ? signed(params) : { auth: `${APP_KEY}:bad` });
    beforeEach(() => { good = false; });
    const REFUSED = { code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Connection is unauthorized", pusherCode: 4009 };

    it("is reported to its holders only, and an equal subscribe() retries it", async () => {
      const keeper = await subscribed("orders", { authorizer });
      const core = create();
      core.subscribe(options("private-x", { authorizer }));
      await vi.waitFor(() => expect(core.error).toEqual({
        code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Connection is unauthorized", pusherCode: 4009,
      }), WAIT);
      expect(core.connectionState).toBe("connected");
      expect(keeper).toMatchObject({ subscribed: true, error: null });

      good = true; // the signing is fixed, as after a deploy
      core.subscribe(options("private-x", { authorizer }));
      await vi.waitFor(() => expect(core.subscribed).toBe(true), WAIT);
      expect(core.error).toBeNull();
      expect(server.totalConnections).toBe(1);
    });

    it("does not leave the channel pending for the next holder", async () => {
      const first = create();
      first.subscribe(options("private-x", { authorizer }));
      await vi.waitFor(() => expect(first.error?.pusherCode).toBe(4009), WAIT);

      good = true;
      first.unsubscribe();
      const next = await subscribed("private-x", { authorizer }); // within the linger, like a view swap
      expect(next.error).toBeNull();
      expect(server.totalConnections).toBe(1);
    });

    // A signature without `shared_secret`, which a build of pusher-js that
    // supports encrypted channels would take without sending anything.
    it("is taken for its own subscription, not for an encrypted channel, which is never sent", async () => {
      const signer = async (params: Params) =>
        (params.channelName === "private-y" ? { auth: `${APP_KEY}:bad` } : signed(params));
      const encrypted = create();
      encrypted.subscribe(options("private-encrypted-x", { authorizer: signer }));
      await vi.waitFor(() => expect(encrypted.error).not.toBeNull(), WAIT);
      const refused = create();
      refused.subscribe(options("private-y", { authorizer: signer }));
      await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
      expect(encrypted.error?.code).toBe("PUSHER_CHANNEL_INVALID_OPTIONS");
      expect(server.authRequests).toHaveLength(0);
    });

    // pusher-js reports a close with code 4009 as it reports a `pusher:error`
    // 4009, and then reports the close (SPEC 6.6). Neither Reverb closes with it.
    it("is also taken from a close with code 4009, and the connection error then replaces it", async () => {
      server.holdPresence = true; // so that the subscription waits for its answer
      const presence = create();
      const errors: unknown[] = [];
      presence.addEventListener("pusher-channel:error", (event) => errors.push((event as CustomEvent).detail));
      presence.subscribe(options("presence-team.1"));
      await vi.waitFor(() => expect(server.subscribers("presence-team.1")).toBe(1), WAIT);
      for (const { socket } of server.connections) socket.close(4009, "Connection is unauthorized");
      await vi.waitFor(() => expect(presence.connectionState).toBe("disconnected"), WAIT);
      expect(errors).toEqual([REFUSED, { ...REFUSED, code: "PUSHER_CHANNEL_CONNECTION_ERROR" }]);
    });

    describe("while a presence success is held back, as Reverb can with horizontal scaling", () => {
      // One authorizer, so one socket. It signs every channel but private-x.
      const signer = async (params: Params) =>
        (params.channelName === "private-x" ? { auth: `${APP_KEY}:bad` } : signed(params));
      const sent = (frame: string) => server.frames.filter((each) => each === frame).length;

      /** The refusal of private-x arrives while the presence channel waits, and is taken for it. */
      async function misattributed() {
        server.holdPresence = true;
        await subscribed("orders", { authorizer: signer });
        const presence = create();
        presence.subscribe(options("presence-team.1", { authorizer: signer }));
        await vi.waitFor(() => expect(server.subscribers("presence-team.1")).toBe(1), WAIT);
        const refused = create();
        refused.subscribe(options("private-x", { authorizer: signer }));
        await vi.waitFor(() => expect(presence.error).toEqual(REFUSED), WAIT);
        expect(refused.error).toBeNull();
        return { presence, refused };
      }

      /** An equal subscribe() of the presence element, authorized only when the returned function is called. */
      async function retryLate(presence: PusherChannelCore, answer: { status: number; body: string } | null = null) {
        let open!: () => void;
        const opened = new Promise<void>((resolve) => { open = resolve; });
        server.onAuth = async () => {
          await opened;
          return answer;
        };
        presence.subscribe(options("presence-team.1", { authorizer: signer }));
        await vi.waitFor(() => expect(server.authRequests).toHaveLength(2), WAIT);
        return open;
      }

      it("passes the refusal on when the success arrives", async () => {
        const { presence, refused } = await misattributed();
        server.releasePresence();
        await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
        expect(presence).toMatchObject({ subscribed: true, error: null });
      });

      it("passes it on after the answers to an equal subscribe() of the presence element", async () => {
        const { presence, refused } = await misattributed();
        presence.subscribe(options("presence-team.1", { authorizer: signer }));
        await vi.waitFor(() => expect(sent("pusher:subscribe presence-team.1")).toBe(2), WAIT);
        server.releasePresence();
        await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
        expect(presence).toMatchObject({ subscribed: true, error: null });

        refused.subscribe(options("private-x", { authorizer: signer })); // and it is retried
        await vi.waitFor(() => expect(sent("pusher:subscribe private-x")).toBe(2), WAIT);
      });

      it("passes it on after the answers to another holder of the presence channel", async () => {
        const { presence, refused } = await misattributed();
        const joiner = create();
        joiner.subscribe(options("presence-team.1", { authorizer: signer }));
        await vi.waitFor(() => expect(sent("pusher:subscribe presence-team.1")).toBe(2), WAIT);
        server.releasePresence();
        await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
        expect(presence).toMatchObject({ subscribed: true, error: null });
        expect(joiner).toMatchObject({ subscribed: true, error: null });
      });

      it("unsubscribes the presence channel when its success comes after its holders left", async () => {
        const { presence, refused } = await misattributed();
        presence.unsubscribe();
        server.releasePresence();
        await vi.waitFor(() => expect(server.subscribers("presence-team.1")).toBe(0), WAIT);
        expect(sent("pusher:unsubscribe presence-team.1")).toBe(1);
        await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
      });

      it("drops the signature of an equal subscribe() that the success overtakes", async () => {
        const { presence, refused } = await misattributed();
        const sign = await retryLate(presence);
        server.releasePresence();
        await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
        sign();
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(sent("pusher:subscribe presence-team.1")).toBe(1);
        expect(presence).toMatchObject({ subscribed: true, error: null });

        // No answer is left waiting for the presence channel, so the next
        // refusal is taken for its own subscription.
        presence.unsubscribe();
        refused.subscribe(options("private-x", { authorizer: signer }));
        await vi.waitFor(() => expect(refused.error).toEqual(REFUSED), WAIT);
      });

      it("drops it when the presence element has left meanwhile, so the server keeps no subscription", async () => {
        const { presence } = await misattributed();
        const sign = await retryLate(presence);
        server.releasePresence();
        await vi.waitFor(() => expect(presence.subscribed).toBe(true), WAIT);
        presence.unsubscribe(); // subscribed, so pusher-js unsubscribes it at once
        await vi.waitFor(() => expect(server.subscribers("presence-team.1")).toBe(0), WAIT);
        sign();
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(sent("pusher:subscribe presence-team.1")).toBe(1);
        expect(server.subscribers("presence-team.1")).toBe(0);
      });

      it("ignores a failed authorization of an equal subscribe() that the success overtakes", async () => {
        const { presence } = await misattributed();
        const refuse = await retryLate(presence, { status: 403, body: "" });
        server.releasePresence();
        await vi.waitFor(() => expect(presence.subscribed).toBe(true), WAIT);
        refuse();
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(presence).toMatchObject({ subscribed: true, error: null });
      });
    });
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

  // In Node, `import("pusher-js")` loads a build that supports encrypted
  // channels. The browser build does not.
  it("refuses an encrypted channel before anything is sent, although this build of pusher-js supports them", async () => {
    const core = create();
    core.subscribe(options("private-encrypted-x"));
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_INVALID_OPTIONS",
      message: "Encrypted channels (`private-encrypted-`) are not supported.",
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.totalConnections).toBe(0);
    expect(server.authRequests).toHaveLength(0);
  });
});
