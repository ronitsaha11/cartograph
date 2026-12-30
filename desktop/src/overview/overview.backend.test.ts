/**
 * Test G (R-7.1): backend selection and fallback, and the shaders' interface.
 *
 * What runs here needs no GPU: the choice of backend for each layer
 * (`selectBackends`, a pure function), how `attachGL` turns each failure of
 * a fake context into a staged failure and releases the context, and a
 * static check of the production GLSL (every attribute the drawing binds is
 * declared, every varying is passed between the stages, no name is declared
 * twice in one scope). A mocked context proves nothing about a real GPU: the
 * shaders are compiled, linked and drawn in the browser (R-7.1 report).
 */

import { describe, expect, it } from "vitest";

import { attachGL, selectBackends, webglLayers, type Attached, type GLLayer, type OverlayBackend } from "./backend";
import { ARROW_ATTRIBUTES, BADGE_ATTRIBUTES, CURVE_ATTRIBUTES, DISC_ATTRIBUTES, SHADERS } from "./overlayGL";

const ALL: OverlayBackend[] = ["webgl", "webgl-relationships", "canvas", "canvas-cpu"];

describe("G. R-7.1 backend selection and the shaders' interface", () => {
  it("each request names the layers it draws with WebGL", () => {
    expect(webglLayers("webgl")).toEqual({ discs: true, relationships: true, badges: true });
    expect(webglLayers("webgl-relationships")).toEqual({ discs: false, relationships: true, badges: false });
    expect(webglLayers("canvas")).toEqual({ discs: false, relationships: false, badges: false });
    expect(webglLayers("canvas-cpu")).toEqual({ discs: false, relationships: false, badges: false });
  });

  it("only the requested layers are attached, relationships first; a 2D request attaches nothing", () => {
    for (const requested of ALL) {
      const asked: GLLayer[] = [];
      const result = selectBackends(requested, (layer): Attached<string> => {
        asked.push(layer);
        return { ok: `gl:${layer}` };
      });
      const wanted = webglLayers(requested);
      expect(asked).toEqual((["relationships", "discs", "badges"] as const).filter((l) => wanted[l]));
      expect(result.gl).toEqual({
        discs: wanted.discs ? "gl:discs" : null,
        relationships: wanted.relationships ? "gl:relationships" : null,
        badges: wanted.badges ? "gl:badges" : null,
      });
      expect(result.failures).toEqual([]);
    }
    // A layer left out (badges, without an atlas to stamp from) is never attached.
    const asked: GLLayer[] = [];
    const without = selectBackends("webgl", (layer): Attached<string> => (asked.push(layer), { ok: layer }), ["badges"]);
    expect(asked).toEqual(["relationships", "discs"]);
    expect(without.gl.badges).toBeNull();
  });

  it("a layer that fails falls back alone, and its failure keeps the layer, stage and log", () => {
    const relationshipsFail = selectBackends("webgl", (layer): Attached<string> =>
      layer === "relationships" ? { failure: { stage: "compile", message: "curve vertex shader did not compile: 'n' : redefinition" } } : { ok: layer },
    );
    expect(relationshipsFail.gl).toEqual({ discs: "discs", relationships: null, badges: "badges" });
    expect(relationshipsFail.failures).toEqual([
      { layer: "relationships", stage: "compile", message: "curve vertex shader did not compile: 'n' : redefinition" },
    ]);
    const allFail = selectBackends("webgl", (): Attached<string> => ({ failure: { stage: "context", message: "WebGL2 is unavailable" } }));
    expect(allFail.gl).toEqual({ discs: null, relationships: null, badges: null });
    expect(allFail.failures.map((f) => [f.layer, f.stage])).toEqual([
      ["relationships", "context"],
      ["discs", "context"],
      ["badges", "context"],
    ]);
  });

  /** A canvas whose `getContext` is `get`. */
  const canvas = (get: () => unknown) => ({ getContext: get }) as unknown as HTMLCanvasElement;

  /**
   * A fake WebGL2 context: every method is a no-op returning an object,
   * except those `overrides` replaces. Records `loseContext`.
   */
  const fakeGL = (overrides: Record<string, (...args: unknown[]) => unknown>) => {
    const record = { lost: 0 };
    const target: Record<string, unknown> = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      NO_ERROR: 0,
      isContextLost: () => false,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getAttribLocation: () => 0,
      getUniformLocation: () => ({}),
      getError: () => 0,
      getExtension: () => ({ loseContext: () => (record.lost += 1) }),
      ...overrides,
    };
    const gl = new Proxy(target, { get: (t, key: string) => (key in t ? t[key] : () => ({})) });
    return { gl, record };
  };

  it("set-up failures are reported by stage, and a context that cannot draw is released", () => {
    expect(attachGL(canvas(() => null), "relationships")).toEqual({ failure: { stage: "context", message: "WebGL2 is unavailable" } });
    const threw = attachGL(
      canvas(() => {
        throw new Error("blocked");
      }),
      "relationships",
    );
    expect("failure" in threw && threw.failure.stage).toBe("context");

    const compile = fakeGL({ getShaderParameter: () => false, getShaderInfoLog: () => "ERROR: 0:29: 'n' : redefinition\n" });
    const failed = attachGL(canvas(() => compile.gl), "relationships");
    expect(failed).toEqual({
      failure: { stage: "compile", message: "curve vertex shader did not compile: ERROR: 0:29: 'n' : redefinition" },
    });
    expect(compile.record.lost).toBe(1);

    const link = fakeGL({ getProgramParameter: () => false, getProgramInfoLog: () => "varying mismatch" });
    expect(attachGL(canvas(() => link.gl), "relationships")).toEqual({ failure: { stage: "link", message: "curve program did not link: varying mismatch" } });
    expect(link.record.lost).toBe(1);

    const inactive = fakeGL({ getAttribLocation: (_p, name) => (name === "a_corner" ? -1 : 0) });
    expect(attachGL(canvas(() => inactive.gl), "relationships")).toEqual({
      failure: { stage: "validate", message: "arrow program has no active attribute a_corner" },
    });

    const error = fakeGL({ getError: () => 0x502 });
    expect(attachGL(canvas(() => error.gl), "relationships")).toEqual({ failure: { stage: "resources", message: "WebGL error 0x502 during set-up" } });

    const lost = fakeGL({ isContextLost: () => true });
    expect(attachGL(canvas(() => lost.gl), "relationships")).toEqual({ failure: { stage: "context", message: "the WebGL context is lost" } });

    const good = fakeGL({});
    expect("ok" in attachGL(canvas(() => good.gl), "relationships")).toBe(true);
    expect(good.record.lost).toBe(0);
  });

  it("each layer compiles only its own programs, so a shader fault stops only the layer that uses it", () => {
    // Shaders remember their source; the badge shader (the only one sampling u_atlas) fails to compile.
    const compiled: string[] = [];
    const badgeFault = () =>
      fakeGL({
        createShader: () => ({ source: "" }),
        shaderSource: (shader, source) => {
          (shader as { source: string }).source = source as string;
          const program = Object.entries(SHADERS).find(([, p]) => p.vertex === source || p.fragment === source);
          compiled.push(program?.[0] ?? "unknown");
        },
        getShaderParameter: (shader) => !/u_atlas/.test((shader as { source: string }).source),
        getShaderInfoLog: () => "ERROR: 0:7: 'texelFetch' : no matching overloaded function found",
      });
    const results = (["relationships", "discs", "badges"] as const).map((layer) => {
      compiled.length = 0;
      const attached = attachGL(canvas(() => badgeFault().gl), layer);
      return [layer, "ok" in attached ? "ok" : attached.failure.stage, [...new Set(compiled)]];
    });
    expect(results).toEqual([
      ["relationships", "ok", ["curve", "arrow"]],
      ["discs", "ok", ["disc"]],
      ["badges", "compile", ["badge"]],
    ]);
  });

  /** `in`/`out`/`uniform` declarations at file scope: name to type. */
  const declared = (source: string, qualifier: "in" | "out" | "uniform") =>
    new Map([...source.matchAll(new RegExp(`^${qualifier}\\s+(\\w+)\\s+(\\w+)\\s*;`, "gm"))].map((m) => [m[2], m[1]]));

  /** Names declared twice within one function body (GLSL forbids it in one scope). */
  const redeclared = (source: string): string[] => {
    const found: string[] = [];
    for (const body of source.matchAll(/void main\(\)\s*\{([\s\S]*)\}\s*$/g)) {
      const names = [...(body[1] as string).matchAll(/(?:^|[;{(\s])(?:float|vec2|vec3|vec4|int|bool)\s+(\w+)\s*[=;]/g)].map((m) => m[1] as string);
      const fileScope = [...source.matchAll(/^(?:in|out|uniform|const\s+\w+)\s+\w+\s+(\w+)/gm)].map((m) => m[1] as string);
      for (const name of new Set(names)) {
        if (names.filter((n) => n === name).length > 1 || fileScope.includes(name)) found.push(name);
      }
    }
    return found;
  };

  it("the production shaders: attributes declared, varyings passed, uniforms declared, no name declared twice", () => {
    const bound = { curve: CURVE_ATTRIBUTES, arrow: ARROW_ATTRIBUTES, disc: DISC_ATTRIBUTES, badge: BADGE_ATTRIBUTES };
    for (const [name, program] of Object.entries(SHADERS) as [keyof typeof SHADERS, (typeof SHADERS)[keyof typeof SHADERS]][]) {
      const attributes = declared(program.vertex, "in");
      for (const a of bound[name]) expect(attributes.has(a), `${name}: ${a}`).toBe(true);
      expect([...attributes.keys()].sort(), name).toEqual([...bound[name]].sort());
      // Every fragment input is a vertex output of the same type.
      const outs = declared(program.vertex, "out");
      for (const [v, type] of declared(program.fragment, "in")) expect(outs.get(v), `${name}: varying ${v}`).toBe(type);
      for (const stage of [program.vertex, program.fragment]) {
        expect(stage.startsWith("#version 300 es"), name).toBe(true);
        expect(redeclared(stage), name).toEqual([]);
        const uniforms = declared(stage, "uniform");
        for (const used of stage.matchAll(/\bu_\w+/g)) expect(uniforms.has(used[0]), `${name}: ${used[0]}`).toBe(true);
      }
    }
  });

  it("the redeclaration check finds the R-7.1 compile failure", () => {
    const broken = `#version 300 es
in vec2 a;
void main() {
  float n = 1.0;
  vec2 n = a;
  gl_Position = vec4(n, 0.0, 1.0);
}`;
    expect(redeclared(broken)).toEqual(["n"]);
  });
});
