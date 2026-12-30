import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_TIMEOUT_MS, authorizeChannel } from "../src/core/authorizeChannel.js";
import { ANSWER_TIMEOUT_MS } from "../src/core/connectionPool.js";
import { PusherChannelCore } from "../src/core/PusherChannelCore.js";
import type { PusherConnectionOptions } from "../src/types.js";
import { FakePusher, SendingPusher, flush, uniqueKey } from "./fakePusher.js";

const PARAMS = { socketId: "1.1", channelName: "private-x" };
const PRESENCE = { socketId: "1.1", channelName: "presence-x" };

describe("authorizeChannel", () => {
  const base = { appKey: "k", host: "h" };
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ auth: "k:sig" })));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function sentHeaders(): Headers {
    return fetchMock.mock.calls[0][1].headers;
  }

  function sentCsrf(): [string, string | null][] {
    return ["x-csrf-token", "x-xsrf-token"]
      .filter((name) => sentHeaders().has(name))
      .map((name) => [name, sentHeaders().get(name)]);
  }

  it("posts to Laravel's endpoint by default", async () => {
    expect(await authorizeChannel(PARAMS, base)).toEqual({ ok: true, result: { auth: "k:sig" } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/broadcasting/auth");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", redirect: "error" });
    expect(String(init.body)).toBe("socket_id=1.1&channel_name=private-x");
    expect(sentHeaders().get("accept")).toBe("application/json");
    expect(sentCsrf()).toEqual([]);
  });

  // The connection key already treats it as omitted, so the two share a socket.
  it("treats an empty endpoint as omitted", async () => {
    await authorizeChannel(PARAMS, { ...base, authEndpoint: "" });
    expect(fetchMock.mock.calls[0][0]).toBe("/broadcasting/auth");
  });

  // fetch rejects every URL with credentials, and quotes the URL it rejects.
  // Without `//`, `http:` starts a path on an HTTP page but a host on any
  // other, and `https:` the reverse, so both kinds of page count (SPEC 7.8).
  it.each([
    ["a user and a password", "https://user:s3cr3t@example.test/auth"],
    ["a password", "https://:s3cr3t@example.test/auth"],
    ["a user, relative to the scheme", "//s3cr3t@example.test/auth"],
    ["a user, after `http:` alone", "http:user:s3cr3t@example.test/auth"],
    ["a user, after `http:/`", "http:/user:s3cr3t@example.test/auth"],
    ["a user, after `https:` alone", "https:user:s3cr3t@example.test/auth"],
  ])("refuses an endpoint with %s, without quoting it", async (_name, authEndpoint) => {
    const csrfHeader = vi.fn(() => null);
    expect(await authorizeChannel(PARAMS, { ...base, authEndpoint, csrfHeader })).toEqual({
      ok: false,
      error: {
        code: "PUSHER_CHANNEL_AUTH_FAILED",
        message: "Channel authorization failed: The authorization endpoint must not contain credentials.",
      },
    });
    expect(csrfHeader).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The second is a path on an HTTP page, and an invalid host on any other.
  it.each(["http://[s3cr3t", "http:user:s3cr3t@[example.test/auth"])(
    "refuses an endpoint that is not a URL, without quoting it: %s",
    async (authEndpoint) => {
      expect(await authorizeChannel(PARAMS, { ...base, authEndpoint })).toEqual({
        ok: false,
        error: {
          code: "PUSHER_CHANNEL_AUTH_FAILED",
          message: "Channel authorization failed: The authorization endpoint is not a valid URL.",
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("asks for the CSRF header of the actual endpoint", async () => {
    const csrfHeader = vi.fn(() => ["X-XSRF-TOKEN", "auto"] as const);
    await authorizeChannel(PARAMS, {
      ...base, authEndpoint: "/auth", csrfHeader, authHeaders: { accept: "text/plain" },
    });
    expect(csrfHeader).toHaveBeenCalledWith("/auth");
    expect(sentCsrf()).toEqual([["x-xsrf-token", "auto"]]);
    expect(sentHeaders().get("accept")).toBe("text/plain");
  });

  it.each(["X-Csrf-Token", "x-xsrf-token"])("adds nothing next to an explicit %s", async (name) => {
    for (const automatic of ["X-CSRF-TOKEN", "X-XSRF-TOKEN"] as const) {
      fetchMock.mockClear();
      await authorizeChannel(PARAMS, {
        ...base, csrfHeader: () => [automatic, "auto"], authHeaders: { [name]: "mine" },
      });
      expect(sentCsrf()).toEqual([[name.toLowerCase(), "mine"]]);
    }
  });

  it("omits a CSRF header that is not available", async () => {
    await authorizeChannel(PARAMS, { ...base, csrfHeader: () => null });
    expect(sentCsrf()).toEqual([]);
  });

  it("uses a custom authorizer instead of fetch", async () => {
    const authorizer = vi.fn(async () => ({ auth: "k:own" }));
    expect(await authorizeChannel(PARAMS, { ...base, authorizer })).toEqual({ ok: true, result: { auth: "k:own" } });
    expect(authorizer).toHaveBeenCalledWith(PARAMS);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // An authorization has 10 seconds, whichever way it is made (SPEC 6.9).
  describe("the time limit", () => {
    const LATE = {
      ok: false,
      error: {
        code: "PUSHER_CHANNEL_AUTH_FAILED",
        message: "Channel authorization failed: The authorizer did not answer in time.",
      },
    };

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("is 10 seconds for the request", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      await authorizeChannel(PARAMS, base);
      expect(AUTH_TIMEOUT_MS).toBe(10_000);
      expect(timeout).toHaveBeenCalledWith(AUTH_TIMEOUT_MS);
      expect(fetchMock.mock.calls[0][1].signal).toBe(timeout.mock.results[0].value);
    });

    // Without it pusher-js keeps the channel pending for the life of the socket.
    it("is the same for an authorizer that does not answer, and no shorter", async () => {
      const settled = vi.fn();
      void authorizeChannel(PARAMS, { ...base, authorizer: () => new Promise<never>(() => {}) }).then(settled);
      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(LATE);
    });

    it("makes a late answer count for nothing, whatever it is", async () => {
      for (const late of [() => ({ auth: "k:own" }), () => { throw new Error("denied"); }]) {
        const authorizer = () => new Promise<{ auth: string }>((resolve) => setTimeout(resolve, AUTH_TIMEOUT_MS + 1)).then(late);
        const outcome = authorizeChannel(PARAMS, { ...base, authorizer });
        await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 1);
        expect(await outcome).toEqual(LATE);
      }
    });

    it("leaves no timer behind once the authorizer has answered, also without a promise", async () => {
      const answers: [() => unknown, object][] = [
        [async () => ({ auth: "k:own" }), { ok: true }],
        [() => ({ auth: "k:own" }), { ok: true }],
        [async () => { throw new Error("denied"); }, { ok: false }],
        [() => { throw new Error("denied"); }, { ok: false }],
      ];
      for (const [authorizer, outcome] of answers) {
        expect(await authorizeChannel(PARAMS, { ...base, authorizer: authorizer as never })).toMatchObject(outcome);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
  });

  it.each([
    ["a rejection", async () => new Response("", { status: 403 }), { status: 403 }],
    ["a malformed body", async () => new Response("<html>"), { status: 200 }],
    ["a body without auth", async () => new Response("{}"), { status: 200 }],
    ["a null body", async () => new Response("null"), { status: 200 }],
    ["a network error", async () => { throw new TypeError("offline"); }, {}],
    ["a request that ran out of time", async () => { throw new DOMException("timed out", "TimeoutError"); }, {}],
  ])("turns %s into an error value", async (_name, respond, extra) => {
    fetchMock.mockImplementation(respond);
    const outcome = await authorizeChannel(PARAMS, base);
    expect(outcome).toEqual({
      ok: false,
      error: { code: "PUSHER_CHANNEL_AUTH_FAILED", message: expect.any(String), ...extra },
    });
  });

  // On a presence channel pusher-js parses `channel_data` where an error is
  // lost, and the channel then stays pending. V8 would quote it in the message.
  it.each([
    ["an object", { user_id: "secret" }],
    ["not JSON", "secret"],
    ["not an object", "1"],
    ["null", "null"],
    ["an array", "[]"],
  ])("rejects a presence channel_data that is %s, without quoting it", async (_name, channel_data) => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ auth: "k:sig", channel_data })));
    expect(await authorizeChannel(PRESENCE, base)).toEqual({
      ok: false,
      error: {
        code: "PUSHER_CHANNEL_AUTH_FAILED",
        message: "Channel authorization response has an invalid `channel_data`.",
        status: 200,
      },
    });
  });

  // Without one, pusher-js wants a signed-in user, which is out of scope.
  it.each([["null", null], ["missing", undefined]])("rejects a presence channel_data that is %s", async (_name, channel_data) => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ auth: "k:sig", channel_data })));
    expect(await authorizeChannel(PRESENCE, base)).toEqual({
      ok: false,
      error: {
        code: "PUSHER_CHANNEL_AUTH_FAILED",
        message: "Channel authorization response has no `channel_data`.",
        status: 200,
      },
    });
  });

  it("passes on a presence channel_data that is a JSON object", async () => {
    const channel_data = '{"user_id":"1","user_info":{}}';
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ auth: "k:sig", channel_data })));
    expect(await authorizeChannel(PRESENCE, base)).toEqual({ ok: true, result: { auth: "k:sig", channel_data } });
  });

  // pusher-php-server signs custom data for any channel, and pusher-js sends it
  // without parsing it. Whether it is accepted is up to the server: both
  // Reverbs refuse these two values with a 4200.
  it.each([
    ["not JSON", "custom"],
    ["not an object", "1"],
  ])("passes on the channel_data of a private channel that is %s", async (_name, channel_data) => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ auth: "k:sig", channel_data })));
    expect(await authorizeChannel(PARAMS, base)).toEqual({ ok: true, result: { auth: "k:sig", channel_data } });
  });

  // The JSON parser of V8 quotes the input in its message.
  it.each([
    ["is not JSON", "<html>secret"],
    ["is cut short", '{"auth":"k:secret'],
  ])("does not quote a body that %s", async (_name, body) => {
    fetchMock.mockImplementation(async () => new Response(body));
    expect(await authorizeChannel(PARAMS, base)).toEqual({
      ok: false,
      error: {
        code: "PUSHER_CHANNEL_AUTH_FAILED", message: "Channel authorization response is not JSON.", status: 200,
      },
    });
  });

  // Node's fetch quotes the value it rejects.
  it.each<[string, Partial<PusherConnectionOptions>]>([
    ["authHeaders", { authHeaders: { Authorization: "secret" } }],
    ["the CSRF header", { csrfHeader: () => ["X-XSRF-TOKEN", "secret"] }],
  ])("does not quote a value from %s that is rejected", async (_name, extra) => {
    const set = Headers.prototype.set;
    vi.spyOn(Headers.prototype, "set").mockImplementation(function (this: Headers, name, value) {
      if (value === "secret") throw new TypeError(`Headers.set: "${value}" is an invalid header value.`);
      set.call(this, name, value);
    });
    expect(await authorizeChannel(PARAMS, { ...base, ...extra })).toEqual({
      ok: false,
      error: {
        code: "PUSHER_CHANNEL_AUTH_FAILED",
        message: "Channel authorization failed: An authorization header is not valid.",
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("authorization inside a shared connection", () => {
  // A signature that is passed on starts the time limit of its subscription
  // (SPEC 6.12), which must not outlive the test.
  beforeEach(() => {
    vi.useFakeTimers();
    FakePusher.instances = [];
    vi.stubGlobal("Pusher", FakePusher);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function setup() {
    let answer!: (value: { auth: string }) => void;
    let refuse!: (reason: unknown) => void;
    const authorizer = () => new Promise<{ auth: string }>((resolve, reject) => {
      answer = resolve;
      refuse = reject;
    });
    const core = new PusherChannelCore();
    core.subscribe({ appKey: uniqueKey(), host: "h", channel: "private-x", authorizer });
    await flush();
    const client = FakePusher.last;
    // As in pusher-js, the channel is pending while it is authorized, and an
    // error ends the subscription.
    const channel = client.channels.get("private-x")!;
    channel.subscriptionPending = true;
    const callback = vi.fn((error: Error | null) => {
      if (!error) return;
      channel.subscriptionPending = false;
      channel.emit("pusher:subscription_error", { type: "AuthError", error: error.message });
    });
    client.options.channelAuthorization.customHandler(PARAMS, callback);
    return { core, client, callback, answer: (v: { auth: string }) => answer(v), refuse: (e: unknown) => refuse(e) };
  }

  it("passes the signature on", async () => {
    const { callback, answer } = await setup();
    answer({ auth: "sig" });
    await flush();
    expect(callback).toHaveBeenCalledWith(null, { auth: "sig" });
  });

  it("discards an answer once a late success has subscribed the channel", async () => {
    const { core, client, callback, refuse } = await setup();
    client.channels.get("private-x")!.succeed(); // of a subscription taken as rejected (SPEC 6.6)
    refuse(new Error("denied"));
    await flush();
    expect(callback).not.toHaveBeenCalled();
    expect(core).toMatchObject({ subscribed: true, error: null });
  });

  it("discards an answer for a channel that pusher-js has dropped", async () => {
    const { core, client, callback, answer } = await setup();
    client.channels.get("private-x")!.succeed();
    core.unsubscribe(); // subscribed, so pusher-js drops it at once
    answer({ auth: "sig" });
    await flush();
    expect(callback).not.toHaveBeenCalled(); // pusher-js would subscribe it again, for nobody
  });

  it("exposes the typed cause to the subscriber", async () => {
    const { core, client, callback, refuse } = await setup();
    callback.mockImplementation(() =>
      client.channels.get("private-x")!.emit("pusher:subscription_error", { error: "generic" }));
    refuse(new Error("denied"));
    await flush();
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_AUTH_FAILED", message: "Channel authorization failed: denied",
    });
  });

  it("ignores an answer for a socket that is gone", async () => {
    const { client, callback, answer } = await setup();
    client.connection.socket_id = "1.2";
    answer({ auth: "sig" });
    await flush();
    expect(callback).not.toHaveBeenCalled();
  });

  // pusher-js would keep the channel pending for the life of the socket, and
  // ask nobody again for a pending channel (SPEC 6.9).
  it("ends the subscription when the authorizer does not answer in time, and ignores a later answer", async () => {
    const { core, client, callback, answer } = await setup();
    vi.advanceTimersByTime(AUTH_TIMEOUT_MS);
    await flush();
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(expect.any(Error), null);
    expect(client.channels.get("private-x")!.subscriptionPending).toBe(false);
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_AUTH_FAILED",
      message: "Channel authorization failed: The authorizer did not answer in time.",
    });

    answer({ auth: "sig" });
    await flush();
    expect(callback).toHaveBeenCalledOnce();
    expect(core.error?.code).toBe("PUSHER_CHANNEL_AUTH_FAILED");
  });

  it("authorizes with the values it was given, even if the caller changes its object later", async () => {
    const fetchMock: ReturnType<typeof vi.fn> = vi.fn(async () => new Response(JSON.stringify({ auth: "k:sig" })));
    vi.stubGlobal("fetch", fetchMock);
    const authHeaders = { Authorization: "Bearer A" };
    new PusherChannelCore().subscribe({ appKey: uniqueKey(), host: "h", channel: "private-x", authHeaders });
    authHeaders.Authorization = "Bearer B"; // while pusher-js loads
    await flush();
    authHeaders.Authorization = "Bearer C"; // once the socket is open
    FakePusher.last.options.channelAuthorization.customHandler(PARAMS, () => {});
    await flush();
    expect(fetchMock.mock.calls[0][1].headers.get("authorization")).toBe("Bearer A");
  });

  it("does not remember a failure for a channel nobody holds any more", async () => {
    const { core, client, callback, refuse } = await setup();
    core.unsubscribe();
    refuse("denied");
    await flush();
    expect(callback).toHaveBeenCalledWith(expect.any(Error), null);
    expect(client.channel("private-x")).toBeUndefined();
  });
});

// Reverb refuses a signature with a `pusher:error` 4009 that names no channel,
// and answers subscriptions in order, except for a presence success that it
// may send late (SPEC 6.6). These tests send any answer late at will.
describe("a signature the server refuses", () => {
  const REFUSAL = { type: "PusherError", data: { code: 4009, message: "Connection is unauthorized" } };
  const REFUSED = { code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Connection is unauthorized", pusherCode: 4009 };
  const authorizer = async () => ({ auth: "k:sig" });
  let appKey: string;

  // Every subscription that is sent has a time limit (SPEC 6.12).
  beforeEach(() => {
    vi.useFakeTimers();
    FakePusher.instances = [];
    vi.stubGlobal("Pusher", FakePusher);
    appKey = uniqueKey();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function request(channel: string) {
    return { appKey, host: "h", channel, authorizer };
  }

  /** Let pusher-js sign the subscription and send it. */
  async function sign(client: FakePusher, channel: string): Promise<void> {
    client.channels.get(channel)!.subscriptionPending = true;
    client.options.channelAuthorization.customHandler({ socketId: "1.1", channelName: channel }, () => {});
    await flush();
  }

  async function sent(channel: string) {
    const core = new PusherChannelCore();
    core.subscribe(request(channel));
    await flush();
    await sign(FakePusher.last, channel);
    return { core, client: FakePusher.last };
  }

  /** pusher-js hands the answer to the channel before the connection's other listeners. */
  function succeed(client: FakePusher, channel: string): void {
    client.channels.get(channel)!.succeed();
    client.connection.emit("message", { event: "pusher_internal:subscription_succeeded", channel });
  }

  it("takes it as the refusal of the oldest subscription, which an equal subscribe() retries", async () => {
    const keeper = new PusherChannelCore();
    keeper.subscribe(request("orders"));
    const { core, client } = await sent("private-x");
    client.channels.get("orders")!.succeed();

    client.connection.emit("error", REFUSAL);
    expect(core).toMatchObject({ subscribed: false, error: REFUSED });
    expect(client.channels.get("private-x")!.subscriptionPending).toBe(false);
    expect(keeper).toMatchObject({ subscribed: true, error: null });

    core.subscribe(request("private-x"));
    expect(core.error).toBeNull();
  });

  it("passes it on when the subscription it was taken for succeeds after all", async () => {
    const a = await sent("private-a");
    const b = await sent("private-b");
    a.client.connection.emit("error", REFUSAL);
    expect(a.core.error).toEqual(REFUSED);
    expect(b.core.error).toBeNull();

    succeed(a.client, "private-a");
    expect(a.core).toMatchObject({ subscribed: true, error: null });
    expect(b.core).toMatchObject({ subscribed: false, error: REFUSED });
  });

  it("counts a rejection by name as an answer", async () => {
    const x = await sent("private-x");
    const y = await sent("private-y");
    x.client.channels.get("private-x")!.emit("pusher:subscription_error", { error: "Over quota" });
    x.client.connection.emit("message", { event: "pusher:subscription_error", channel: "private-x" });
    x.client.connection.emit("error", REFUSAL);
    expect(x.core.error).toEqual({ code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Over quota" });
    expect(y.core.error).toEqual(REFUSED);
  });

  it("does not pass it on once the refused subscription has been sent again", async () => {
    const x = await sent("private-x");
    x.client.connection.emit("error", REFUSAL);
    x.core.subscribe(request("private-x"));
    await flush();
    await sign(x.client, "private-x");
    const y = await sent("private-y");

    succeed(x.client, "private-x");
    expect(x.core).toMatchObject({ subscribed: true, error: null });
    expect(y.core.error).toBeNull();

    x.core.unsubscribe(); // subscribed now, so pusher-js unsubscribes it at once
    expect(x.client.channel("private-x")).toBeUndefined();
  });

  it("passes it on when the subscription it was taken for, sent again meanwhile, is answered twice", async () => {
    const a = await sent("private-a");
    const b = await sent("private-b");
    a.client.connection.emit("error", REFUSAL); // b's, but taken for a
    a.core.subscribe(request("private-a")); // the retry the README advises
    await flush();
    await sign(a.client, "private-a");

    succeed(a.client, "private-a"); // the late answer to the first one
    expect(a.core).toMatchObject({ subscribed: true, error: null });
    expect(b.core.error).toBeNull();
    succeed(a.client, "private-a");
    expect(b.core).toMatchObject({ subscribed: false, error: REFUSED });
  });

  it("passes it on when another holder sent the subscription again", async () => {
    const a = await sent("private-a");
    const b = await sent("private-b");
    a.client.connection.emit("error", REFUSAL);
    const joiner = new PusherChannelCore();
    joiner.subscribe(request("private-a"));
    await flush();
    await sign(a.client, "private-a"); // pusher-js sends a channel that is neither pending nor subscribed

    succeed(a.client, "private-a");
    succeed(a.client, "private-a");
    expect(a.core).toMatchObject({ subscribed: true, error: null });
    expect(joiner).toMatchObject({ subscribed: true, error: null });
    expect(b.core.error).toEqual(REFUSED);
  });

  it("keeps a channel that nobody holds until its answer, so that pusher-js can unsubscribe it", async () => {
    const a = await sent("private-a");
    const b = await sent("private-b");
    a.client.connection.emit("error", REFUSAL);
    a.core.unsubscribe();
    expect(a.client.channel("private-a")).toBeDefined();

    succeed(a.client, "private-a"); // the server had accepted it
    expect(a.client.channel("private-a")).toBeUndefined();
    expect(b.core.error).toEqual(REFUSED);
  });

  it("lets pusher-js cancel such a channel once it is sent again", async () => {
    const x = await sent("private-x");
    x.client.connection.emit("error", REFUSAL);
    x.core.subscribe(request("private-x"));
    await flush();
    x.client.channels.get("private-x")!.subscriptionPending = true; // pusher-js sends it again
    const unsubscribe = vi.spyOn(x.client, "unsubscribe");
    x.core.unsubscribe();
    expect(unsubscribe).toHaveBeenCalledWith("private-x"); // which only cancels a pending one
  });

  it("does not keep such a channel past its socket", async () => {
    const a = await sent("private-a");
    a.client.connection.emit("error", REFUSAL);
    a.core.unsubscribe();
    a.client.connection.go("connected"); // no answer comes on a new socket
    expect(a.client.channel("private-a")).toBeUndefined();
  });

  it("only records it for a subscription whose channel pusher-js has dropped", async () => {
    const a = await sent("private-a");
    // A second subscription of the channel is sent, as an older channel object
    // can still do.
    await sign(a.client, "private-a");
    succeed(a.client, "private-a"); // the answer to the first
    a.core.unsubscribe(); // subscribed, so pusher-js drops it at once
    const b = await sent("private-b");

    expect(() => a.client.connection.emit("error", REFUSAL)).not.toThrow();
    expect(b.core.error).toBeNull();
    // The second one is answered by name after all.
    a.client.connection.emit("message", { event: "pusher_internal:subscription_succeeded", channel: "private-a" });
    expect(b.core.error).toEqual(REFUSED);
  });

  it("does not keep it for a channel that nobody holds any more", async () => {
    const { core, client } = await sent("private-x");
    core.unsubscribe(); // pending, so pusher-js keeps the channel
    client.connection.emit("error", REFUSAL);
    expect(client.channels.get("private-x")!.subscriptionPending).toBe(false);

    const late = new PusherChannelCore();
    late.subscribe(request("private-x"));
    await flush();
    client.channels.get("private-x")!.emit("pusher:subscription_error", { error: "refused by name" });
    expect(late.error).toEqual({ code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "refused by name" });
  });

  it("reports it as a connection error when no subscription waits for an answer", async () => {
    const { core, client } = await sent("private-x");
    succeed(client, "private-x");
    client.connection.emit("error", REFUSAL);
    expect(core).toMatchObject({
      subscribed: true,
      error: { code: "PUSHER_CHANNEL_CONNECTION_ERROR", message: "Connection is unauthorized", pusherCode: 4009 },
    });
  });

  it("does not take it for a subscription sent on a socket that is gone", async () => {
    const { core, client } = await sent("private-x");
    client.connection.go("connected");
    client.connection.emit("error", REFUSAL);
    expect(core.error?.code).toBe("PUSHER_CHANNEL_CONNECTION_ERROR");
  });
});

// pusher-js sets no limit on the answer to a subscription, and Reverb answers
// some only with a `pusher:error` that names no channel (SPEC 6.12).
describe("a subscription the server does not answer", () => {
  const UNANSWERED = {
    code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED",
    message: "The server did not answer the subscription in time.",
  };
  const REFUSAL = { type: "PusherError", data: { code: 4009, message: "Connection is unauthorized" } };
  const REFUSED = { code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Connection is unauthorized", pusherCode: 4009 };
  // A presence channel is not sent without `channel_data`.
  const authorizer = async () => ({ auth: "k:sig", channel_data: JSON.stringify({ user_id: "1" }) });
  let appKey: string;

  beforeEach(() => {
    vi.useFakeTimers();
    FakePusher.instances = [];
    vi.stubGlobal("Pusher", SendingPusher);
    appKey = uniqueKey();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function request(channel: string) {
    return { appKey, host: "h", channel, authorizer };
  }

  /** Subscribe on an open socket, so that the subscription goes out. */
  async function sent(channel: string) {
    const core = new PusherChannelCore();
    core.subscribe(request(channel));
    await flush();
    const client = FakePusher.last;
    if (client.connection.state !== "connected") client.connection.go("connected");
    await flush(); // the signature of a signed channel
    return { core, client, channel: client.channels.get(channel)! };
  }

  /** pusher-js hands the answer to the channel before the connection's other listeners. */
  function succeed(client: FakePusher, channel: string): void {
    client.channels.get(channel)!.succeed();
    client.connection.emit("message", { event: "pusher_internal:subscription_succeeded", channel });
  }

  it("takes a signed one as rejected after the limit, which an equal subscribe() retries", async () => {
    const { core, client, channel } = await sent("private-x");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    expect(core.error).toBeNull();
    expect(channel.subscriptionPending).toBe(true);
    vi.advanceTimersByTime(1);
    expect(core).toMatchObject({ subscribed: false, error: UNANSWERED });
    expect(channel.subscriptionPending).toBe(false);

    core.subscribe(request("private-x"));
    expect(core.error).toBeNull();
    await flush();
    expect(client.channels.get("private-x")!.subscriptionPending).toBe(true); // sent again

    // The retry has a limit of its own.
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    expect(core.error).toBeNull();
    vi.advanceTimersByTime(1);
    expect(core.error).toEqual(UNANSWERED);
  });

  it("limits an unsigned one from the moment the socket opens and it is sent", async () => {
    const core = new PusherChannelCore();
    core.subscribe(request("orders"));
    await flush();
    const client = FakePusher.last;
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS); // still connecting: nothing was sent
    expect(core.error).toBeNull();

    client.connection.go("connected");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    expect(core.error).toBeNull();
    vi.advanceTimersByTime(1);
    expect(core).toMatchObject({ subscribed: false, error: UNANSWERED });

    core.subscribe(request("orders"));
    await flush();
    expect(client.channels.get("orders")!.subscriptionPending).toBe(true); // sent again
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(core.error).toEqual(UNANSWERED);
  });

  it("limits an unsigned one that is sent on an open socket", async () => {
    await sent("news");
    const { core } = await sent("orders");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(core.error).toEqual(UNANSWERED);
  });

  // Joining a pending channel sends nothing, so the answer is no nearer.
  it("does not extend the limit for a holder that joins", async () => {
    const first = await sent("orders");
    vi.advanceTimersByTime(10_000);
    const second = await sent("orders");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 10_000);
    expect(first.core.error).toEqual(UNANSWERED);
    expect(second.core.error).toEqual(UNANSWERED);
  });

  // For a pending channel pusher-js only cancels and reinstates. Before the
  // limit this sent nothing for the life of the socket.
  it.each(["orders", "private-x"])(
    "does not extend the limit of `%s` for an unsubscribe() and subscribe(), and sends it again after it",
    async (name) => {
      const keeper = await sent("news");
      succeed(keeper.client, "news");
      const { core, client, channel } = await sent(name);
      vi.advanceTimersByTime(10_000);
      core.unsubscribe();
      expect(channel.subscriptionPending).toBe(true);
      core.subscribe(request(name));
      await flush();
      expect(core.error).toBeNull();

      vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 10_000);
      expect(core.error).toEqual(UNANSWERED);
      core.subscribe(request(name));
      await flush();
      expect(client.channels.get(name)!.subscriptionPending).toBe(true);
      succeed(client, name);
      expect(core).toMatchObject({ subscribed: true, error: null });
    },
  );

  it("ends a subscription that was cancelled meanwhile, so that a later holder sends it again", async () => {
    const keeper = await sent("news");
    succeed(keeper.client, "news");
    const { core, client, channel } = await sent("orders");
    core.unsubscribe(); // pending, so pusher-js only cancels it
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(channel.subscriptionPending).toBe(false);

    const late = await sent("orders");
    expect(client.channels.get("orders")!.subscriptionPending).toBe(true);
    succeed(client, "orders");
    expect(late.core).toMatchObject({ subscribed: true, error: null });
  });

  it.each([
    ["a success", (client: FakePusher) => succeed(client, "private-x"), { subscribed: true, error: null }],
    ["a rejection", (client: FakePusher) => {
      client.channels.get("private-x")!.emit("pusher:subscription_error", { error: "Over quota" });
      client.connection.emit("message", { event: "pusher:subscription_error", channel: "private-x" });
    }, { subscribed: false, error: { code: "PUSHER_CHANNEL_SUBSCRIBE_FAILED", message: "Over quota" } }],
    ["a refusal taken for it", (client: FakePusher) => client.connection.emit("error", REFUSAL),
      { subscribed: false, error: REFUSED }],
  ])("ends the limit with %s", async (_, answer, outcome) => {
    const { core, client } = await sent("private-x");
    expect(vi.getTimerCount()).toBe(1);
    answer(client);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(core).toMatchObject(outcome);
  });

  // Reverb sends these for some subscriptions, but also for client events.
  it.each([4200, 4301])("does not take a `pusher:error` %i for an answer", async (code) => {
    const { core, client, channel } = await sent("private-x");
    client.connection.emit("error", { type: "PusherError", data: { code, message: "Invalid message format" } });
    expect(core.error).toEqual({
      code: "PUSHER_CHANNEL_CONNECTION_ERROR", message: "Invalid message format", pusherCode: code,
    });
    expect(channel.subscriptionPending).toBe(true);

    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(core.error).toEqual(UNANSWERED);
    expect(channel.subscriptionPending).toBe(false);
  });

  it("keeps a refusal that was meant for it from passing on to a healthy subscription", async () => {
    const x = await sent("presence-x"); // its success comes late
    const y = await sent("private-y"); // the one the server refuses
    x.client.connection.emit("error", REFUSAL);
    expect(x.core.error).toEqual(REFUSED);
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(y.core.error).toEqual(UNANSWERED);

    const z = await sent("private-z");
    succeed(x.client, "presence-x");
    expect(x.core).toMatchObject({ subscribed: true, error: null });
    expect(z.core.error).toBeNull();
    // It was dropped, not kept for the next answer.
    succeed(x.client, "private-z");
    expect(z.core).toMatchObject({ subscribed: true, error: null });
  });

  it("uses up one refusal each, the oldest first, and leaves its own alone", async () => {
    const x = await sent("presence-x");
    const y = await sent("presence-y");
    x.client.connection.emit("error", { ...REFUSAL });
    x.client.connection.emit("error", { ...REFUSAL });
    // Sent again, x runs out of time while a refusal is still held for it.
    x.core.subscribe(request("presence-x"));
    await flush();
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(x.core.error).toEqual(UNANSWERED);

    const z = await sent("private-z");
    succeed(x.client, "presence-y"); // the refusal held for y is used up
    expect(y.core).toMatchObject({ subscribed: true, error: null });
    expect(z.core.error).toBeNull();
    succeed(x.client, "presence-x"); // the one held for x is not
    expect(z.core.error).toEqual(REFUSED);
  });

  it("uses up a second refusal when another subscription runs out of time", async () => {
    const x = await sent("presence-x");
    const y = await sent("presence-y");
    const a = await sent("private-a");
    await sent("private-b");
    x.client.connection.emit("error", { ...REFUSAL });
    x.client.connection.emit("error", { ...REFUSAL });
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(a.core.error).toEqual(UNANSWERED);

    const z = await sent("private-z");
    succeed(x.client, "presence-x");
    succeed(x.client, "presence-y");
    expect(y.core).toMatchObject({ subscribed: true, error: null });
    expect(z.core.error).toBeNull();
  });

  it("is not taken for a later refusal", async () => {
    const x = await sent("private-x");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    const y = await sent("private-y");
    vi.advanceTimersByTime(1);
    expect(x.core.error).toEqual(UNANSWERED);

    x.client.connection.emit("error", REFUSAL);
    expect(x.core.error).toEqual(UNANSWERED);
    expect(y.core.error).toEqual(REFUSED);
  });

  it("counts the limit from the last time the channel was sent, and then leaves the line with all of them", async () => {
    const { core, client } = await sent("private-x");
    vi.advanceTimersByTime(10_000);
    // A second subscription of the channel is sent, as an older channel object
    // can still do.
    client.options.channelAuthorization.customHandler({ socketId: "1.1", channelName: "private-x" }, () => {});
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    expect(core.error).toBeNull();
    vi.advanceTimersByTime(1);
    expect(core.error).toEqual(UNANSWERED);

    client.connection.emit("error", REFUSAL); // nobody waits for it
    expect(core.error?.code).toBe("PUSHER_CHANNEL_CONNECTION_ERROR");
  });

  // The limit is for the server's answer. The signature has its own (SPEC 6.9).
  it("starts no limit for a signed one before its signature is passed on", async () => {
    const core = new PusherChannelCore();
    core.subscribe({ ...request("private-x"), authorizer: () => new Promise(() => {}) });
    await flush();
    FakePusher.last.connection.go("connected");
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(AUTH_TIMEOUT_MS);
    await flush();
    expect(core.error?.code).toBe("PUSHER_CHANNEL_AUTH_FAILED");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("becomes subscribed when the server accepts it after all, and passes nothing on", async () => {
    const x = await sent("presence-x");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    const y = await sent("private-y");
    vi.advanceTimersByTime(1);
    expect(x.core.error).toEqual(UNANSWERED);

    succeed(x.client, "presence-x");
    expect(x.core).toMatchObject({ subscribed: true, error: null });
    expect(y.core.error).toBeNull();
    // Nor is it failed again by anything left over.
    vi.advanceTimersByTime(1);
    expect(x.core).toMatchObject({ subscribed: true, error: null });
  });

  it("keeps a channel that nobody holds until its answer, so that pusher-js can unsubscribe it", async () => {
    const keeper = await sent("news");
    succeed(keeper.client, "news");
    const { core, client } = await sent("presence-x");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    core.unsubscribe();
    expect(client.channel("presence-x")).toBeDefined();

    succeed(client, "presence-x"); // the server had accepted it
    expect(client.channel("presence-x")).toBeUndefined();
    expect(keeper.core).toMatchObject({ subscribed: true, error: null });
  });

  it("does not keep such a channel past its socket", async () => {
    const keeper = await sent("news");
    succeed(keeper.client, "news");
    const { core, client } = await sent("presence-x");
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    core.unsubscribe();
    client.connection.go("connecting"); // no answer comes on a new socket
    expect(client.channel("presence-x")).toBeUndefined();
  });

  it("ends every limit with the socket, and starts them again on the next", async () => {
    const x = await sent("private-x");
    const orders = await sent("orders");
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
    x.client.connection.go("connecting");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(x.core.error).toBeNull();
    expect(orders.core.error).toBeNull();

    x.client.connection.go("connected"); // pusher-js sends its table again
    await flush();
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(x.core.error).toEqual(UNANSWERED);
    expect(orders.core.error).toEqual(UNANSWERED);
  });

  // Every answer ends the limit. Should one be missed, a subscription that is
  // no longer pending must be left alone.
  it("leaves alone a channel that is no longer pending when the limit ends", async () => {
    const { core, channel } = await sent("orders");
    channel.succeed(); // without the frame the pool listens for
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(core).toMatchObject({ subscribed: true, error: null });
  });

  it("leaves alone a channel that pusher-js has dropped when the limit ends", async () => {
    const keeper = await sent("news");
    succeed(keeper.client, "news");
    const { core, client, channel } = await sent("orders");
    channel.succeed();
    core.unsubscribe(); // subscribed, so pusher-js drops it at once
    expect(client.channel("orders")).toBeUndefined();
    expect(() => vi.advanceTimersByTime(ANSWER_TIMEOUT_MS)).not.toThrow();
    expect(keeper.core).toMatchObject({ subscribed: true, error: null });
  });
});
