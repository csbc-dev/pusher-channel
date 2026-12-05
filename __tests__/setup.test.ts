import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPusher, pickConstructor } from "../src/core/loadPusher.js";
import { getConfig, setConfig } from "../src/config.js";
import { FakePusher } from "./fakePusher.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("config", () => {
  it("returns a frozen snapshot", () => {
    const snapshot = getConfig();
    expect(snapshot).toEqual({ tagNames: { pusherChannel: "pusher-channel" }, loadPusher: null });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.tagNames)).toBe(true);
  });

  it.each(["", "nohyphen", "Upper-Case", 1, null])("rejects the tag name %j", (name) => {
    expect(() => setConfig({ tagNames: { pusherChannel: name as never } })).toThrow(/tagNames/);
  });

  it("rejects a loader that is not a function", () => {
    expect(() => setConfig({ loadPusher: {} as never })).toThrow(/loadPusher/);
  });

  it("writes nothing when any field is invalid", () => {
    expect(() => setConfig({ tagNames: { pusherChannel: "x-y" }, loadPusher: 1 as never })).toThrow();
    expect(getConfig().tagNames.pusherChannel).toBe("pusher-channel");
  });

  it("keeps omitted fields", () => {
    setConfig({ tagNames: {} });
    setConfig({});
    expect(getConfig().tagNames.pusherChannel).toBe("pusher-channel");
  });
});

describe("loadPusher", () => {
  it("prefers a global constructor over the import", async () => {
    vi.stubGlobal("Pusher", FakePusher);
    expect(await loadPusher()).toBe(FakePusher);
  });

  it("falls back to the optional peer", async () => {
    vi.stubGlobal("Pusher", undefined);
    expect(typeof (await loadPusher())).toBe("function");
  });

  it("prefers a configured loader over everything", async () => {
    const { setConfig: set } = await import("../src/config.js");
    const { loadPusher: load } = await import("../src/core/loadPusher.js");
    class Own {}
    set({ loadPusher: async () => Own as never });
    vi.stubGlobal("Pusher", FakePusher);
    expect(await load()).toBe(Own);
  });

  // Also a check on the public type: `npm run typecheck` compiles this as written.
  it("accepts a loader that returns the module, as import() does", async () => {
    const { setConfig: set } = await import("../src/config.js");
    const { loadPusher: load } = await import("../src/core/loadPusher.js");
    set({ loadPusher: () => import("pusher-js") });
    expect(typeof (await load())).toBe("function");
  });

  it("unwraps a module that a configured loader returns", async () => {
    const { setConfig: set } = await import("../src/config.js");
    const { loadPusher: load } = await import("../src/core/loadPusher.js");
    class Own {}
    set({ loadPusher: async () => ({ default: Own }) as never });
    expect(await load()).toBe(Own);
  });

  it("unwraps every interop shape and rejects the rest", () => {
    for (const shape of [FakePusher, { default: FakePusher }, { default: { default: FakePusher } }, { Pusher: FakePusher }]) {
      expect(pickConstructor(shape)).toBe(FakePusher);
    }
    for (const shape of [undefined, {}, { default: { default: { default: FakePusher } } }]) {
      expect(() => pickConstructor(shape)).toThrow(/constructor/);
    }
  });
});

describe("bootstrapPusherChannel", () => {
  // Each test loads its own copy of the modules, while the registry keeps the
  // classes of earlier tests, so no two tests use the same tag.
  async function load() {
    const { bootstrapPusherChannel } = await import("../src/bootstrapPusherChannel.js");
    const { PusherChannel } = await import("../src/components/PusherChannel.js");
    const { getConfig: snapshot } = await import("../src/config.js");
    return { bootstrapPusherChannel, PusherChannel, snapshot };
  }
  const loader = async () => FakePusher;

  it("registers once under the configured tag", async () => {
    const { bootstrapPusherChannel, PusherChannel, snapshot } = await load();
    bootstrapPusherChannel({ tagNames: { pusherChannel: "x-channel" } });
    bootstrapPusherChannel();
    bootstrapPusherChannel({ tagNames: { pusherChannel: "x-channel" }, loadPusher: loader });
    expect(customElements.get("x-channel")).toBe(PusherChannel);
    expect(snapshot()).toEqual({ tagNames: { pusherChannel: "x-channel" }, loadPusher: loader });
  });

  // A call that throws changes nothing (SPEC 2.5).
  it("refuses a tag that holds another constructor, and keeps the config", async () => {
    const { bootstrapPusherChannel, snapshot } = await load();
    customElements.define("x-taken", class extends HTMLElement {});
    expect(() => bootstrapPusherChannel({ tagNames: { pusherChannel: "x-taken" }, loadPusher: loader })).toThrow(
      /^\[@csbc-dev\/pusher-channel\] registerComponents\(\): tag "x-taken" is already registered with a different constructor\./,
    );
    expect(snapshot()).toEqual({ tagNames: { pusherChannel: "pusher-channel" }, loadPusher: null });
  });

  it("refuses to rename a registered tag, and keeps the config", async () => {
    const { bootstrapPusherChannel, PusherChannel, snapshot } = await load();
    bootstrapPusherChannel({ tagNames: { pusherChannel: "x-first" } });
    expect(() => bootstrapPusherChannel({ tagNames: { pusherChannel: "x-second" }, loadPusher: loader })).toThrow(
      /^\[@csbc-dev\/pusher-channel\] registerComponents\(\): the element is already registered as "x-first" and cannot be renamed to "x-second"\./,
    );
    expect(snapshot()).toEqual({ tagNames: { pusherChannel: "x-first" }, loadPusher: null });
    expect(customElements.get("x-first")).toBe(PusherChannel);
    expect(customElements.get("x-second")).toBeUndefined();
  });
});
