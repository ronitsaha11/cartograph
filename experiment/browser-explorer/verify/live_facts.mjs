// What a running server says about its repository, for the browser harnesses.
//
// A NodeId belongs to one analysis by one engine (ADR-0011), and a repository's
// totals move whenever the resolver improves. A harness that writes either down
// tests the engine it was written on. These helpers name a symbol by its label
// and file, and count what the page should show from the API's own answers,
// without the page's code.

export async function liveFacts(server) {
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { "X-Cartograph-Session": server.token };
  const get = async (path) => {
    const response = await fetch(`${base}${path}`, { headers });
    if (!response.ok) throw new Error(`${path.split("?")[0]} answered ${response.status}`);
    return response.json();
  };
  const [analysis, report] = [await get("/api/analysis"), await get("/api/report")];
  const fileOf = new Map(report.nodes.map((n) => [n.id, n.file]));
  const under = (group, file) => typeof file === "string" && (`/${file}` === group || `/${file}`.startsWith(`${group}/`));
  const refused = report.decisions.filter((d) => d.status !== "exact" && d.status !== "strong");

  return {
    /** The one node with this label in this file; anything else is an error, never a guess. */
    symbol(label, file) {
      const found = analysis.scene.nodes.filter((n) => n.label === label && (file === null ? !fileOf.get(n.id) : fileOf.get(n.id) === file));
      if (found.length !== 1) throw new Error(`${found.length} nodes named ${label} in ${file ?? "no file"}, expected 1`);
      return found[0].id;
    },
    /** Unique nodes a TRACE from `node` reaches, the start not counted. */
    async traceTotal(node) {
      const trace = await get(`/api/trace?analysis=${analysis.analysis}&node=${node}`);
      const seen = new Set();
      const walk = (steps) => { for (const s of steps) { seen.add(s.to); walk(s.next); } };
      walk(trace.steps);
      seen.delete(node);
      return seen.size;
    },
    /** Unique nodes that depend on `node`. */
    async blastTotal(node) {
      const blast = await get(`/api/blast?analysis=${analysis.analysis}&node=${node}`);
      return new Set(blast.reached.map((r) => r.node)).size;
    },
    /** "31 of 239": requests not connected in the group, of those in the repository. */
    gaps: (group) => `${refused.filter((d) => under(group, d.clientFile)).length.toLocaleString("en-US")} of ${refused.length.toLocaleString("en-US")}`,
    /** The diagnostics in the group, and "1 of 2". */
    diagnostics(group) {
      const rows = report.diagnostics.filter((d) => under(group, d.file)).length;
      return { rows, text: `${rows.toLocaleString("en-US")} of ${report.diagnostics.length.toLocaleString("en-US")}` };
    },
  };
}

/** A symbol to be resolved on the live server: `{ label, file }`, with `file` null for a table. */
export const sym = (label, file) => ({ label, file });

/** Replaces every `sym(…)` inside `value` with that server's NodeId. */
export function resolveSymbols(value, facts) {
  if (Array.isArray(value)) return value.map((v) => resolveSymbols(v, facts));
  if (value === null || typeof value !== "object") return value;
  if ("label" in value && "file" in value && Object.keys(value).length === 2) return facts.symbol(value.label, value.file);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveSymbols(v, facts)]));
}
