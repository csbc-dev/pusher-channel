import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWcBindable } from "@wc-bindable/core";
import { bootstrapPusherChannel } from "../src/bootstrapPusherChannel.js";
import { PusherChannel } from "../src/components/PusherChannel.js";
import { LINGER_MS } from "../src/core/connectionPool.js";
import { FakeChannel, FakePusher, flush, uniqueKey } from "./fakePusher.js";

bootstrapPusherChannel();

describe("<pusher-channel>", () => {
  let appKey: string;

  beforeEach(() => {
    vi.useFakeTimers();
    FakePusher.instances = [];
    vi.stubGlobal("Pusher", FakePusher);
    appKey = uniqueKey();
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    document.head.innerHTML = "";
    await flush();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mount(attributes: Record<string, string> = {}, properties: object = {}): Promise<PusherChannel> {
    const element = document.createElement("pusher-channel") as PusherChannel;
    const all = { "app-key": appKey, host: "ws.test", channel: "orders", ...attributes };
    for (const [name, value] of Object.entries(all)) element.setAttribute(name, value);
    Object.assign(element, properties);
    document.body.append(element);
    await flush();
    return element;
  }

  it("is wc-bindable and keeps credentials out of attributes", () => {
    expect(isWcBindable(document.createElement("pusher-channel"))).toBe(true);
    const inputs = PusherChannel.wcBindable.inputs!;
    for (const name of ["authHeaders", "authorizer"]) {
      expect(inputs.find((input) => input.name === name)).toEqual({ name });
    }
  });

  it("subscribes on connect and reflects Core state", async () => {
    const element = await mount();
    const channel = FakePusher.last.channels.get("orders")!;
    const bubbled = vi.fn();
    document.body.addEventListener("pusher-channel:message", bubbled, { once: true });
    channel.succeed();
    channel.emit("E", 1);
    expect(element).toMatchObject({
      connectionState: "connecting", socketId: null, subscribed: true, message: { event: "E", data: 1 },
      members: [], me: null, error: null,
    });
    expect(bubbled).toHaveBeenCalledOnce();
    FakePusher.last.connection.go("connected");
    expect(element.socketId).toBe("1.1");
  });

  it("passes every input to the client", async () => {
    const element = document.createElement("pusher-channel") as PusherChannel;
    Object.assign(element, {
      appKey, host: "ws.test", port: 8080, scheme: "http", path: "/p", cluster: "eu",
      authEndpoint: "/auth", channel: "orders", events: " A  B ",
      authHeaders: { A: "1" }, authorizer: async () => ({ auth: "" }),
    });
    document.body.append(element);
    await flush();
    expect(FakePusher.last.options).toMatchObject({
      wsHost: "ws.test", wsPort: 8080, forceTLS: false, wsPath: "/p", cluster: "eu",
    });
    const channel = FakePusher.last.channels.get("orders")!;
    channel.emit("C", 1);
    expect(element.message).toBeNull();
    channel.emit("B", 1);
    expect(element.message?.event).toBe("B");
  });

  it("connects to a hosted cluster without a host", async () => {
    await mount({ host: "", cluster: "ap3" });
    expect(FakePusher.last.options.cluster).toBe("ap3");
    expect(FakePusher.last.options).not.toHaveProperty("wsHost");
  });

  it("reflects properties to attributes and removes them on null", () => {
    const element = document.createElement("pusher-channel") as PusherChannel;
    const names = [
      "appKey", "host", "scheme", "path", "cluster", "authEndpoint", "identity", "channel", "events",
    ] as const;
    for (const name of names) {
      expect(element[name]).toBe("");
      element[name] = "v";
      expect(element[name]).toBe("v");
      element[name] = null;
      expect(element[name]).toBe("");
    }
    expect(element.port).toBeNull();
    element.port = "80";
    expect(element.port).toBe(80);
    element.port = undefined as never;
    expect(element.hasAttribute("port")).toBe(false);
    element.manual = true;
    expect(element.manual).toBe(true);
    element.manual = false;
    expect(element.hasAttribute("manual")).toBe(false);
  });

  it("stays idle without an error while the channel is missing", async () => {
    const element = await mount({ channel: "" });
    expect(element.error).toBeNull();
    expect(FakePusher.instances).toHaveLength(0);
    element.channel = "orders";
    await flush();
    expect(FakePusher.instances).toHaveLength(1);
  });

  // The server is as likely to arrive late as the key or the channel (SPEC 4.7).
  it("stays idle without an error while neither host nor cluster is given", async () => {
    const element = await mount({ host: "" });
    expect(element).toMatchObject({ error: null, connectionState: "initialized" });
    expect(FakePusher.instances).toHaveLength(0);
    element.host = "ws.test";
    await flush();
    expect(FakePusher.instances).toHaveLength(1);
    expect(element.error).toBeNull();
  });

  it("reports an unusable port, and only once", async () => {
    const element = await mount({ port: "abc" });
    expect(element.error?.code).toBe("PUSHER_CHANNEL_INVALID_OPTIONS");
    const errors = vi.fn();
    element.addEventListener("pusher-channel:error", errors);
    element.events = "A";
    await flush();
    expect(errors).not.toHaveBeenCalled();
  });

  it("stamps attributes one by one without opening intermediate sockets", async () => {
    const element = await mount();
    element.setAttribute("port", "1");
    element.setAttribute("port", "2");
    await flush();
    expect(FakePusher.instances.map((client) => client.options.wsPort)).toEqual([undefined, 2]);
  });

  it("survives a move without resubscribing", async () => {
    const element = await mount();
    const channel = FakePusher.last.channels.get("orders")!;
    channel.succeed();
    const changed = vi.fn();
    element.addEventListener("pusher-channel:subscribed-changed", changed);
    const parent = document.createElement("div");
    document.body.append(parent);
    parent.append(element);
    await flush();
    expect(changed).not.toHaveBeenCalled();
  });

  it("survives a move after another element restored a failed subscription", async () => {
    const element = await mount();
    const channel = FakePusher.last.channels.get("orders")!;
    channel.emit("pusher:subscription_error", {});
    await mount(); // joining makes pusher-js authorize the channel again
    channel.succeed();
    expect(element).toMatchObject({ subscribed: true, error: null });
    const changed = vi.fn();
    element.addEventListener("pusher-channel:subscribed-changed", changed);
    const parent = document.createElement("div");
    document.body.append(parent);
    parent.append(element);
    await flush();
    expect(changed).not.toHaveBeenCalled();
  });

  it("releases the socket when removed", async () => {
    const element = await mount();
    element.remove();
    await flush();
    vi.advanceTimersByTime(LINGER_MS);
    expect(FakePusher.last.disconnects).toBe(1);
  });

  it("keeps the socket across a view swap", async () => {
    const element = await mount();
    element.remove();
    await mount();
    vi.advanceTimersByTime(LINGER_MS * 2);
    expect(FakePusher.instances).toHaveLength(1);
    expect(FakePusher.last.disconnects).toBe(0);
  });

  it("honours manual, the commands, and resets them on removal", async () => {
    const element = await mount({ manual: "" });
    expect(FakePusher.instances).toHaveLength(0);
    element.subscribe();
    await flush();
    const channel = FakePusher.last.channels.get("orders")!;
    channel.succeed();
    element.unsubscribe();
    await flush();
    expect(element.subscribed).toBe(false);

    element.subscribe();
    await flush();
    element.remove();
    await flush();
    document.body.append(element);
    await flush();
    expect(element.connectionState).toBe("initialized");
  });

  // Unlike the commands of the Core (SPEC 4.10), these wait for the microtask.
  it("applies its commands in the coalesced microtask, where the last one counts", async () => {
    const element = await mount();
    FakePusher.last.channels.get("orders")!.succeed();
    const changed = vi.fn();
    element.addEventListener("pusher-channel:subscribed-changed", changed);
    element.unsubscribe();
    element.subscribe();
    expect(element.subscribed).toBe(true);
    await flush();
    expect(changed).not.toHaveBeenCalled();

    element.subscribe();
    element.unsubscribe();
    expect(element.subscribed).toBe(true);
    await flush();
    expect(element.subscribed).toBe(false);
  });

  it("keeps a command given while the element is out of the document", async () => {
    const early = document.createElement("pusher-channel") as PusherChannel;
    Object.assign(early, { appKey, host: "ws.test", channel: "orders", manual: true });
    early.subscribe();
    await flush(); // the page awaits something before inserting it
    document.body.append(early);
    await flush();
    expect(early.connectionState).toBe("connecting");

    const late = await mount({ channel: "invoices" });
    late.remove();
    late.unsubscribe(); // given after the removal, so the removal does not end it
    await flush();
    document.body.append(late);
    await flush();
    expect(late.connectionState).toBe("initialized");
  });

  it("retries a failed subscription on subscribe()", async () => {
    const element = await mount();
    FakePusher.last.channels.get("orders")!.emit("pusher:subscription_error", {});
    expect(element.error).not.toBeNull();
    element.subscribe();
    await flush();
    expect(element.error).toBeNull();
    FakePusher.last.channels.get("orders")!.succeed();
    expect(element.subscribed).toBe(true);
  });

  // To the Core an equal subscribe() is a retry (SPEC 6.3), so the element
  // hands it one only for a command or a change (SPEC 4.15).
  describe("a failed request", () => {
    const authorizer = async () => ({ auth: "" });

    async function failed(): Promise<{ element: PusherChannel; channel: FakeChannel }> {
      const element = await mount({}, { authHeaders: { A: "1" }, authorizer });
      const channel = FakePusher.last.channels.get("orders")!;
      channel.emit("pusher:subscription_error", { error: "refused" });
      expect(element.error).not.toBeNull();
      return { element, channel };
    }

    it.each<[string, (element: PusherChannel) => void]>([
      ["an attribute is written the value it has", (element) => element.setAttribute("host", "ws.test")],
      ["a property is written the value it has", (element) => { element.channel = "orders"; }],
      ["`authHeaders` is written an equal object", (element) => { element.authHeaders = { A: "1" }; }],
      ["`authorizer` is written the same function", (element) => { element.authorizer = authorizer; }],
      ["a missing attribute is written the empty value it reads as", (element) => { element.cluster = ""; }],
      ["the element moves", (element) => {
        const parent = document.createElement("div");
        document.body.append(parent);
        parent.append(element);
      }],
    ])("is not retried when %s", async (_name, write) => {
      const { element, channel } = await failed();
      const errors = vi.fn();
      element.addEventListener("pusher-channel:error", errors);
      write(element);
      await flush();
      expect(FakePusher.last.channels.get("orders")).toBe(channel);
      expect(element.error).toMatchObject({ message: "refused" });
      expect(errors).not.toHaveBeenCalled();
    });

    it("of headers that are not a plain object is an error, not a request without them", async () => {
      const element = await mount({}, { authHeaders: new Headers({ A: "1" }) });
      expect(element.error?.code).toBe("PUSHER_CHANNEL_INVALID_OPTIONS");
      expect(FakePusher.instances).toHaveLength(0);
      element.authHeaders = {};
      await flush();
      expect(element.error).toBeNull();
      expect(FakePusher.instances).toHaveLength(1);
      element.authHeaders = new Headers({ A: "1" }) as never;
      await flush();
      expect(element.error?.code).toBe("PUSHER_CHANNEL_INVALID_OPTIONS");
      element.authHeaders = null;
      await flush();
      expect(element.error).toBeNull();
    });

    it("is retried when an input changes its value", async () => {
      const { element, channel } = await failed();
      element.events = "A";
      await flush();
      expect(FakePusher.last.channels.get("orders")).not.toBe(channel);
      expect(element.error).toBeNull();
    });

    it("is requested again when the element is inserted after a removal", async () => {
      const { element, channel } = await failed();
      element.remove();
      await flush();
      document.body.append(element);
      await flush();
      expect(FakePusher.last.channels.get("orders")).not.toBe(channel);
      expect(element.error).toBeNull();
    });

    // A render that runs on every change of `error` and assigns its props again
    // used to ask for authorization without end: 1,444 requests a second
    // against a local endpoint that answered 403.
    it("is not repeated by a page that writes its inputs again whenever `error` changes", async () => {
      /** Authorizes as pusher-js does, and fails the channel when it is refused. */
      class AuthorizingPusher extends FakePusher {
        subscribe(name: string): FakeChannel {
          const channel = super.subscribe(name);
          channel.subscriptionPending = true;
          this.options.channelAuthorization.customHandler(
            { socketId: this.connection.socket_id, channelName: name },
            (error: Error | null) => {
              channel.subscriptionPending = false;
              if (error) channel.emit("pusher:subscription_error", { type: "AuthError", error: error.message });
            },
          );
          return channel;
        }
      }
      vi.stubGlobal("Pusher", AuthorizingPusher);
      const refuse = vi.fn(async (): Promise<never> => { throw new Error("403"); });
      const element = document.createElement("pusher-channel") as PusherChannel;
      const render = vi.fn(() => {
        Object.assign(element, {
          appKey, host: "ws.test", channel: "private-orders", authHeaders: { A: "1" }, authorizer: refuse,
        });
      });
      element.addEventListener("pusher-channel:error", render);
      render();
      document.body.append(element);
      for (let i = 0; i < 10; i++) await flush();

      expect(element.error).toMatchObject({ code: "PUSHER_CHANNEL_AUTH_FAILED" });
      expect(refuse).toHaveBeenCalledOnce();
      expect(render).toHaveBeenCalledTimes(2); // the first one, and the one the error caused
    });
  });

  it("tells a change of `authHeaders` by value", async () => {
    const element = await mount();
    const sockets = async (headers: Record<string, string> | null): Promise<number> => {
      element.authHeaders = headers;
      await flush();
      return FakePusher.instances.length;
    };
    expect(await sockets({ A: "1" })).toBe(2);
    expect(await sockets({ A: "1" })).toBe(2);
    expect(await sockets({ A: "2" })).toBe(3);
    expect(await sockets({ B: "2" })).toBe(4);
    expect(await sockets({ B: "2", C: "3" })).toBe(5);
    expect(await sockets({ C: "3", B: "2" })).toBe(5);
    expect(await sockets(null)).toBe(5); // the first socket again
  });

  it("forwards send()", async () => {
    const element = await mount({ channel: "private-x" });
    const channel = FakePusher.last.channels.get("private-x")!;
    channel.succeed();
    element.send("client-a", 1);
    expect(channel.triggered).toEqual([["client-a", 1]]);
  });

  it("adopts properties set before the element was upgraded", async () => {
    const element = document.createElement("pusher-channel") as PusherChannel;
    element.setAttribute("app-key", appKey);
    element.setAttribute("host", "ws.test");
    Object.defineProperty(element, "channel", {
      value: "orders", writable: true, configurable: true, enumerable: true,
    });
    document.body.append(element);
    await flush();
    expect(element.getAttribute("channel")).toBe("orders");
    expect(FakePusher.last.channels.has("orders")).toBe(true);
  });

  it("uses authHeaders and authorizer as part of the connection identity", async () => {
    const element = await mount();
    const headers = { Authorization: "Bearer 1" };
    element.authHeaders = headers;
    headers.Authorization = "mutated";
    expect(element.authHeaders).toEqual({ Authorization: "Bearer 1" });
    await flush();
    expect(FakePusher.instances).toHaveLength(2);

    const authorizer = async () => ({ auth: "" });
    element.authorizer = authorizer;
    expect(element.authorizer).toBe(authorizer);
    await flush();
    expect(FakePusher.instances).toHaveLength(3);

    element.authHeaders = null;
    element.authorizer = null;
    await flush();
    expect(FakePusher.instances).toHaveLength(3);
    expect(element.authHeaders).toBeNull();
  });

  it("leaves the previous user's socket and data when identity changes", async () => {
    const element = await mount({ identity: "1" });
    const channel = FakePusher.last.channels.get("orders")!;
    channel.succeed();
    channel.emit("E", "for user 1");
    expect(element.message).not.toBeNull();

    element.identity = 2;
    await flush();
    expect(element.getAttribute("identity")).toBe("2");
    expect(element).toMatchObject({ subscribed: false, message: null });
    expect(FakePusher.instances).toHaveLength(2);
    expect(FakePusher.instances[0].channels.size).toBe(0);

    element.identity = undefined as never;
    await flush();
    expect(element.hasAttribute("identity")).toBe(false);
    expect(FakePusher.instances).toHaveLength(3);
  });

  describe("CSRF header", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      fetchMock = vi.fn(async () => new Response("{}"));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("origin", location.origin); // Not implemented by happy-dom.
      document.head.innerHTML = '<meta name="csrf-token" content="from-meta">';
    });

    afterEach(() => {
      vi.restoreAllMocks();
      for (const name of ["XSRF-TOKEN", "OTHER-XSRF-TOKEN"]) {
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
      }
    });

    /** The CSRF headers of one authorization request. */
    async function authorize(): Promise<{ csrf: string | null; xsrf: string | null }> {
      FakePusher.last.options.channelAuthorization.customHandler(
        { socketId: "1.1", channelName: "private-x" }, () => {},
      );
      await flush();
      const headers: Headers = fetchMock.mock.lastCall![1].headers;
      return { csrf: headers.get("x-csrf-token"), xsrf: headers.get("x-xsrf-token") };
    }

    async function mountPrivate(attributes: Record<string, string> = {}): Promise<void> {
      await mount({ channel: "private-x", ...attributes });
    }

    it("comes from the cookie, decoded, and never together with the meta tag", async () => {
      document.cookie = "OTHER-XSRF-TOKEN=other";
      document.cookie = `XSRF-TOKEN=${encodeURIComponent("a+b/c==")}`;
      await mountPrivate();
      expect(await authorize()).toEqual({ csrf: null, xsrf: "a+b/c==" });
    });

    it("follows a login that replaces the cookie but not the page", async () => {
      document.cookie = "XSRF-TOKEN=guest";
      await mountPrivate();
      expect(await authorize()).toEqual({ csrf: null, xsrf: "guest" });
      document.cookie = "XSRF-TOKEN=member";
      expect(await authorize()).toEqual({ csrf: null, xsrf: "member" });
    });

    it.each([
      ["there is no cookie", null],
      ["the cookie is empty", "XSRF-TOKEN="],
      ["the cookie cannot be decoded", "XSRF-TOKEN=%E0%A4%A"],
      ["only the end of a cookie name matches", "OTHER-XSRF-TOKEN=other"],
    ])("falls back to the meta tag when %s", async (_name, cookie) => {
      if (cookie !== null) document.cookie = cookie;
      await mountPrivate();
      expect(await authorize()).toEqual({ csrf: "from-meta", xsrf: null });
    });

    it("is optional", async () => {
      document.head.innerHTML = "";
      await mountPrivate();
      expect(await authorize()).toEqual({ csrf: null, xsrf: null });
    });

    it("is never sent to another origin", async () => {
      document.cookie = "XSRF-TOKEN=secret";
      await mountPrivate({ "auth-endpoint": "https://evil.test/auth" });
      expect(await authorize()).toEqual({ csrf: null, xsrf: null });
    });

    it("is not looked up in a sandboxed frame, where reading cookies throws", async () => {
      vi.stubGlobal("origin", "null");
      const cookie = vi.spyOn(document, "cookie", "get").mockImplementation(() => {
        throw new DOMException("sandboxed", "SecurityError");
      });
      await mountPrivate();
      expect(await authorize()).toEqual({ csrf: null, xsrf: null });
      expect(cookie).not.toHaveBeenCalled();
    });
  });
});
