import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeChannel } from "../src/core/authorizeChannel.js";
import { PusherChannelCore } from "../src/core/PusherChannelCore.js";
import { FakePusher, flush, uniqueKey } from "./fakePusher.js";

const PARAMS = { socketId: "1.1", channelName: "private-x" };

describe("authorizeChannel", () => {
  const base = { appKey: "k", host: "h" };
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ auth: "k:sig" })));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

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

  it.each([
    ["a rejection", async () => new Response("", { status: 403 }), { status: 403 }],
    ["a malformed body", async () => new Response("<html>"), { status: 200 }],
    ["a body without auth", async () => new Response("{}"), { status: 200 }],
    ["a null body", async () => new Response("null"), { status: 200 }],
    ["a network error", async () => { throw new TypeError("offline"); }, {}],
  ])("turns %s into an error value", async (_name, respond, extra) => {
    fetchMock.mockImplementation(respond);
    const outcome = await authorizeChannel(PARAMS, base);
    expect(outcome).toEqual({
      ok: false,
      error: { code: "PUSHER_CHANNEL_AUTH_FAILED", message: expect.any(String), ...extra },
    });
  });
});

describe("authorization inside a shared connection", () => {
  beforeEach(() => {
    FakePusher.instances = [];
    vi.stubGlobal("Pusher", FakePusher);
  });
  afterEach(() => vi.unstubAllGlobals());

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
    const callback = vi.fn();
    client.options.channelAuthorization.customHandler(PARAMS, callback);
    return { core, client, callback, answer: (v: { auth: string }) => answer(v), refuse: (e: unknown) => refuse(e) };
  }

  it("passes the signature on", async () => {
    const { callback, answer } = await setup();
    answer({ auth: "sig" });
    await flush();
    expect(callback).toHaveBeenCalledWith(null, { auth: "sig" });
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

  it("does not remember a failure for a channel nobody holds any more", async () => {
    const { core, client, callback, refuse } = await setup();
    core.unsubscribe();
    refuse("denied");
    await flush();
    expect(callback).toHaveBeenCalledWith(expect.any(Error), null);
    expect(client.channel("private-x")).toBeUndefined();
  });
});
