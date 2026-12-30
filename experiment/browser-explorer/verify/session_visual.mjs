// Opens `cartograph-serve`'s link in a real browser and checks that it works
// once, that the session outlives a reload, and that neither the address, the
// browser's history nor the server's output holds the session token.
//
//   node session_visual.mjs --serve EXE --repo FOLDER --browser EXE

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cdp, portFree, sleep } from "./overview_bench.mjs";
import { links } from "./session.mjs";

const a = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].slice(2)] = process.argv[i + 1];
const PORT = 9345;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok    " : "FAIL  "}${name}${detail === "" ? "" : `: ${detail}`}`);
};

const server = spawn(a.serve, [a.repo], { stdio: ["pipe", "pipe", "inherit"] });
let printed = "";
server.stdout.on("data", (chunk) => (printed += chunk));
const given = links(server);
if (!(await portFree(PORT))) throw new Error(`a browser still holds DevTools port ${PORT}`);
const profile = mkdtempSync(join(tmpdir(), "cartograph-session-"));
let browser = null;
const target = async (url) => {
  const all = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  return all.find((t) => t.type === "page" && t.url.startsWith(url)) ?? null;
};
const attach = async (url) => {
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    const found = await target(url).catch(() => null);
    if (found !== null) return cdp(found.webSocketDebuggerUrl);
  }
  throw new Error(`no page at ${url}`);
};
const evaluate = async (page, expression) =>
  (await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
const TOKEN = 'sessionStorage.getItem("cartograph-session-token")';
/** What the page came to: the Explorer, or its notice. */
const settled = async (page) => {
  for (let i = 0; i < 150; i++) {
    const state = await evaluate(page, `document.querySelector(".bx-nav") ? "open" : (document.querySelector("main.bx-empty")?.innerText ?? null)`).catch(() => null);
    if (state !== null && state !== undefined) return state;
    await sleep(200);
  }
  return null;
};

try {
  const first = await given.first();
  const base = `http://127.0.0.1:${first.port}/`;
  const link = `${base}#link=${first.code}`;
  // As `--open` does: the link is an argument of the browser.
  browser = spawn(
    a.browser,
    [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--new-window", link],
    { stdio: "ignore" },
  );
  const page = await attach(base);
  check("the link opens the Explorer", (await settled(page)) === "open");
  const token = await evaluate(page, TOKEN);
  check("the page holds a token that is not the link's code", /^[0-9a-f]{64}$/.test(token) && token !== first.code);
  check("the address holds neither", (await evaluate(page, "location.href")) === base);
  await page.send("Page.reload");
  await sleep(500);
  check("a reload keeps the session", (await settled(page)) === "open");

  await page.send("Target.createTarget", { url: link });
  let other = null;
  for (let i = 0; i < 50 && other === null; i++) {
    await sleep(200);
    const all = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const pages = all.filter((t) => t.type === "page" && t.url.startsWith(base));
    if (pages.length === 2) other = pages;
  }
  if (other === null) throw new Error("no second tab");
  let second = null;
  for (const t of other) {
    const s = await cdp(t.webSocketDebuggerUrl);
    await settled(s);
    if ((await evaluate(s, TOKEN)) === null) second = s;
    else s.close();
  }
  check("the same link in another tab opens nothing", second !== null);
  if (second !== null) {
    const notice = await settled(second);
    check("and says how to get another", /each link works once/.test(notice ?? "") && /Press Enter/.test(notice ?? ""));
    const next = await given.next();
    await evaluate(second, `void (location.href = ${JSON.stringify(`${base}#link=${next.code}`)})`);
    let state = null;
    for (let i = 0; i < 50 && state !== "open"; i++) {
      await sleep(200);
      state = await settled(second).catch(() => null);
    }
    check("a new link pasted into that tab opens it", state === "open");
  }
  check("the server's output holds no token", !printed.includes(token));

  await page.send("Browser.close").catch(() => undefined);
  await Promise.race([new Promise((resolve) => browser.once("exit", resolve)), sleep(10000)]);
  // Every file but the tabs' own storage, which is where the page keeps it.
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "Session Storage") walk(path);
      } else {
        try {
          const text = readFileSync(path);
          if (text.includes(token) || text.includes(Buffer.from(token, "utf16le"))) found.push(path.slice(profile.length));
        } catch {
          found.push(`${name} could not be read`);
        }
      }
    }
  };
  walk(profile);
  const history = readFileSync(join(profile, "Default", "History"));
  check("the browser's history was written, and holds the used link", history.includes(first.code));
  check("no file of the browser's but its session storage holds the token", found.length === 0, found.slice(0, 5).join(", "));
} finally {
  browser?.kill();
  server.kill();
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
console.log(`${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
