/** The link that opens the page works once, and its code never stays in the address. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CODE = "c".repeat(64);
const TOKEN = "a".repeat(64);

/** A fresh copy of the module: it holds the token between calls. */
async function load() {
  vi.resetModules();
  return import("./api");
}

function answer(status: number, body: unknown) {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/** The parts of a browser tab the module touches. */
let address: URL;
let stored: Map<string, string>;
let refused: boolean;

beforeEach(() => {
  address = new URL("http://127.0.0.1:4173/?view=map");
  stored = new Map();
  refused = false;
  vi.stubGlobal("window", { location: address });
  vi.stubGlobal("history", {
    replaceState: (_state: unknown, _title: string, to: string) => {
      address.href = new URL(to, address).href;
    },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (refused) throw new Error("refused");
      stored.set(key, value);
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("opening a session", () => {
  it("swaps the link's code for the token and clears the address", async () => {
    address.hash = `#link=${CODE}`;
    const fetch = answer(200, { token: TOKEN });
    const api = await load();
    const opening = api.openSession();
    // Before the answer: a slow server must not leave the code in view.
    expect(address.href).not.toContain(CODE);
    await opening;
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/session");
    expect(options).toMatchObject({ method: "POST", headers: { "X-Cartograph-Link": CODE } });
    expect(api.sessionToken()).toBe(TOKEN);
    expect(address.search).toBe("?view=map");
    expect(address.href).not.toContain(TOKEN);
    // A reload of the tab has no link and needs none.
    expect((await load()).sessionToken()).toBe(TOKEN);
  });

  it("keeps this tab's session when the link was used before", async () => {
    stored.set("cartograph-session-token", TOKEN);
    address.hash = `#link=${CODE}`;
    answer(401, { kind: "used-link" });
    const api = await load();
    await api.openSession();
    expect(api.sessionToken()).toBe(TOKEN);
  });

  it("has no session when the link was used, the server is gone or there is none", async () => {
    for (const [hash, stub] of [
      [`#link=${CODE}`, () => answer(401, { kind: "used-link" })],
      [`#link=${CODE}`, () => answer(200, { other: 1 })],
      [`#link=${CODE}`, () => vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("gone"))))],
      ["", () => answer(200, { token: TOKEN })],
      // The address is not a way in for a token.
      [`#token=${TOKEN}`, () => answer(200, { token: TOKEN })],
    ] as const) {
      address.hash = hash;
      stub();
      const api = await load();
      await api.openSession();
      expect(api.sessionToken(), hash).toBeNull();
    }
  });

  it("works for the page when storage is refused", async () => {
    address.hash = `#link=${CODE}`;
    answer(200, { token: TOKEN });
    refused = true;
    const api = await load();
    await api.openSession();
    expect(api.sessionToken()).toBe(TOKEN);
  });
});
