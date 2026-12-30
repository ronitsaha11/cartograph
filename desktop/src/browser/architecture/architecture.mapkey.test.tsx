/**
 * R-10.2: the map key, rendered to static markup (what the reader is told)
 * and driven through its handlers (what each entry does): every numbered
 * group is named against its number, groups too crowded to mark are listed,
 * an entry locates its group by index, points at it on the map while
 * pointed at or focused, and the selected group is marked as current.
 */

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { groupName } from "../../overview/presentation";
import type { GroupIdentity, MapIdentification } from "../../overview/renderer";
import { MapKey } from "./ArchitecturePanels";
import { TreeModel } from "./model";
import { TREE } from "./testFixtures";

const MODEL = new TreeModel(TREE);
const files = TREE.groups.filter((g) => g.kind === "file").slice(0, 6);
const id = (i: number, how: GroupIdentity["how"]): GroupIdentity => ({ id: files[i]!.id, how, number: 10 + i, role: "collapsed" });

function identification(groups: GroupIdentity[]): MapIdentification {
  return { groups, numbered: groups.filter((g) => g.how === "marker"), unmarked: groups.filter((g) => g.how === "unmarked") };
}

type Props = Record<string, unknown> & { children?: ReactNode };

/** Every element in a React tree, with `ShowMore` lists expanded through their `render`. */
function elements(node: ReactNode): ReactElement<Props>[] {
  const out: ReactElement<Props>[] = [];
  const walk = (n: ReactNode): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement<Props>(n)) return;
    out.push(n);
    const p = n.props;
    if (typeof p.render === "function" && Array.isArray(p.items)) for (const item of p.items as unknown[]) walk((p.render as (x: unknown) => ReactNode)(item));
    walk(p.children);
  };
  walk(node);
  return out;
}

const buttons = (node: ReactNode) => elements(node).filter((e) => e.type === "button" && String(e.props.className ?? "").includes("bx-arch-key-entry"));

describe("R-10.2: the map key", () => {
  it("is not shown before the map has laid out", () => {
    expect(MapKey({ identity: null, model: MODEL, selected: null, onLocate: () => undefined, onPreview: () => undefined })).toBeNull();
  });

  it("says when every group is named on the map", () => {
    const html = renderToStaticMarkup(<MapKey identity={identification([id(0, "title")])} model={MODEL} selected={null} onLocate={() => undefined} onPreview={() => undefined} />);
    expect(html).toContain("Every group on the map is named on it.");
    expect(html).not.toContain("bx-arch-key-entry");
  });

  it("names each numbered group against its number, in number order, and lists those too crowded to mark", () => {
    const identity = identification([id(2, "marker"), id(0, "marker"), id(1, "title"), id(3, "unmarked"), id(4, "leader")]);
    identity.numbered = [...identity.numbered].sort((a, b) => a.number - b.number);
    const html = renderToStaticMarkup(<MapKey identity={identity} model={MODEL} selected={null} onLocate={() => undefined} onPreview={() => undefined} />);
    expect(html).toContain('aria-label="Map key"');
    expect(html).toContain("A number on the map stands for the group of that number below.");
    const numbers = [...html.matchAll(/class="bx-arch-key-number">(\d+)</g)].map((m) => Number(m[1]));
    expect(numbers).toEqual([10, 12]);
    for (const i of [0, 2]) {
      expect(html).toContain(`${10 + i}: ${groupName(files[i]!)}`);
      expect(html).toContain(`data-group="${files[i]!.id}"`);
    }
    expect(html).toContain("Too crowded to mark at this zoom");
    expect(html).toContain("1 group is on the map with no room even for a number here.");
    expect(html).toContain(`data-group="${files[3]!.id}"`);
    // Groups named on the map (a title, a leader) are not repeated in the key.
    expect(html).not.toContain(`data-group="${files[1]!.id}"`);
    expect(html).not.toContain(`data-group="${files[4]!.id}"`);
  });

  it("an entry selects and frames its group by index, and rings it on the map while pointed at or focused", () => {
    const located: number[] = [];
    const previews: (string | null)[] = [];
    const tree = MapKey({ identity: identification([id(0, "marker"), id(3, "unmarked")]), model: MODEL, selected: null, onLocate: (i) => located.push(i), onPreview: (g) => previews.push(g) });
    const [numbered, crowded] = buttons(tree);
    expect(numbered).toBeDefined();
    expect(crowded).toBeDefined();
    (numbered!.props.onClick as () => void)();
    (crowded!.props.onClick as () => void)();
    expect(located).toEqual([MODEL.indexOf(files[0]!.id), MODEL.indexOf(files[3]!.id)]);
    for (const handler of ["onMouseEnter", "onMouseLeave", "onFocus", "onBlur"]) (numbered!.props[handler] as () => void)();
    expect(previews).toEqual([files[0]!.id, null, files[0]!.id, null]);
  });

  it("marks the selected group as current, and lists a selected group the map names only by its selection", () => {
    const html = renderToStaticMarkup(
      <MapKey identity={identification([id(0, "marker"), id(5, "selected")])} model={MODEL} selected={files[5]!.id} onLocate={() => undefined} onPreview={() => undefined} />,
    );
    const current = [...html.matchAll(/<li data-group="([^"]+)"[^>]*><button[^>]*aria-current="true"/g)].map((m) => m[1]);
    expect(current).toEqual([files[5]!.id]);
    expect(html).toContain(`data-group="${files[0]!.id}"`);
  });

  it("an entry for a group no longer in the tree is left out, never shown nameless", () => {
    const ghost: GroupIdentity = { id: "/no/such/group", how: "marker", number: 99, role: "collapsed" };
    const html = renderToStaticMarkup(<MapKey identity={identification([ghost, id(0, "marker")])} model={MODEL} selected={null} onLocate={() => undefined} onPreview={() => undefined} />);
    expect(html).not.toContain("/no/such/group");
    expect(html).toContain(`data-group="${files[0]!.id}"`);
  });
});
