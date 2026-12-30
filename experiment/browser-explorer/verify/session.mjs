// Opens a session with a `cartograph-serve` started by a check.

const LINK = /http:\/\/127\.0\.0\.1:(\d+)\/#link=([0-9a-f]+)/;

/**
 * Reads links from `child`, a server spawned with its input and output piped.
 * Each is good for one page; asking for another ends the one before it.
 */
export function links(child) {
  let text = "";
  let waiting = null;
  const look = () => {
    const m = LINK.exec(text);
    if (m === null || waiting === null) return;
    text = text.slice(m.index + m[0].length);
    waiting({ port: Number(m[1]), code: m[2] });
    waiting = null;
  };
  child.stdout.on("data", (chunk) => {
    text += chunk;
    look();
  });
  const read = () =>
    new Promise((resolve, reject) => {
      waiting = resolve;
      child.once("exit", (code) => reject(new Error(`cartograph-serve exited with ${code}`)));
      look();
    });
  return {
    first: read,
    next: () => {
      const link = read();
      child.stdin.write("\n");
      return link;
    },
  };
}

/** The session token for a link's code, as the page gets it. */
export async function redeem({ port, code }) {
  const response = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: "POST",
    headers: { "X-Cartograph-Link": code },
  });
  if (!response.ok) throw new Error(`the link was refused: ${response.status}`);
  return (await response.json()).token;
}

/**
 * Gives every page this DevTools session loads from one of `servers` (each
 * `{ port, token }`) that server's token, where the page itself keeps it.
 */
export function signIn(session, servers) {
  const tokens = Object.fromEntries(servers.map((s) => [`http://127.0.0.1:${s.port}`, s.token]));
  return session.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `{ const t = ${JSON.stringify(tokens)}[location.origin]; if (t) sessionStorage.setItem("cartograph-session-token", t); }`,
  });
}
