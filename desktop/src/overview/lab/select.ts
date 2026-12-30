/**
 * Cut selection for the development harness and the B4 benchmark.
 *
 * Not product behaviour: R-8 owns the expand/collapse workflow. These are the
 * pure rules the harness needs to ask the server for a cut: which groups a
 * click expands or collapses, how many elements a selection will have, and
 * the largest selection that stays within the server's element cap.
 *
 * The element count is predicted from the tree alone, by the rule the server
 * applies (R-4): the root is always open; a group is open when it and every
 * ancestor are expanded; the elements are the closed children of open groups
 * and the symbols that open groups own. `overview.lab.test.ts` checks the
 * prediction against every cut the real server returned for the fixture.
 */

import type { OverviewTree } from "../types";

/** Parent, children and own-symbol counts by group index. */
export interface TreeShape {
  parent: (number | null)[];
  children: number[][];
  symbols: number[];
}

export function shapeOf(tree: OverviewTree): TreeShape {
  const indexOf = new Map(tree.groups.map((g) => [g.id, g.index]));
  const parent = tree.groups.map((g) => (g.parent === null ? null : (indexOf.get(g.parent) ?? null)));
  const children: number[][] = tree.groups.map(() => []);
  parent.forEach((p, i) => {
    if (p !== null) children[p]?.push(i);
  });
  const symbols = tree.groups.map(() => 0);
  for (const node of tree.nodes) {
    const i = indexOf.get(node.group);
    if (i !== undefined) symbols[i] = (symbols[i] ?? 0) + 1;
  }
  return { parent, children, symbols };
}

/** The root, then every expanded group whose ancestors are all expanded. */
function openGroups(shape: TreeShape, expanded: ReadonlySet<number>): Set<number> {
  const open = new Set<number>();
  const root = shape.parent.findIndex((p) => p === null);
  if (root < 0) return open;
  const stack = [root];
  while (stack.length > 0) {
    const g = stack.pop() as number;
    open.add(g);
    for (const child of shape.children[g] ?? []) {
      if (expanded.has(child)) stack.push(child);
    }
  }
  return open;
}

/** How many elements the server will return for `expanded`. */
export function predictElements(shape: TreeShape, expanded: Iterable<number>): number {
  const open = openGroups(shape, new Set(expanded));
  let elements = 0;
  for (const g of open) {
    elements += shape.symbols[g] ?? 0;
    for (const child of shape.children[g] ?? []) {
      if (!open.has(child)) elements += 1;
    }
  }
  return elements;
}

/** The selection after expanding `group`: it and its ancestors (a closed selection). */
export function expand(shape: TreeShape, expanded: readonly number[], group: number): number[] {
  const out = new Set(expanded);
  let current: number | null = group;
  while (current !== null && shape.parent[current] !== null) {
    out.add(current);
    current = shape.parent[current] ?? null;
  }
  return [...out].sort((a, b) => a - b);
}

/** The selection after collapsing `group`: it and every descendant removed. */
export function collapse(shape: TreeShape, expanded: readonly number[], group: number): number[] {
  const remove = new Set<number>();
  const stack = [group];
  while (stack.length > 0) {
    const g = stack.pop() as number;
    remove.add(g);
    stack.push(...(shape.children[g] ?? []));
  }
  return expanded.filter((g) => !remove.has(g));
}

/**
 * The largest selection within `cap` elements, found greedily: groups are
 * considered breadth first (by depth, then tree index), each expanded when it
 * reveals something and the result stays within the cap. Deterministic, so a
 * benchmark run can be repeated.
 */
export function largestWithin(tree: OverviewTree, cap: number): { expanded: number[]; elements: number } {
  const shape = shapeOf(tree);
  const expanded = new Set<number>();
  let elements = predictElements(shape, expanded);
  const order = [...tree.groups].sort((a, b) => a.depth - b.depth || a.index - b.index);
  for (const group of order) {
    if (group.parent === null) continue;
    const parent = shape.parent[group.index];
    const parentOpen = parent === null || parent === undefined || shape.parent[parent] === null || expanded.has(parent);
    const reveals = (shape.children[group.index]?.length ?? 0) + (shape.symbols[group.index] ?? 0) > 0;
    if (!parentOpen || !reveals) continue;
    expanded.add(group.index);
    const next = predictElements(shape, expanded);
    if (next <= cap) {
      elements = next;
    } else {
      expanded.delete(group.index);
    }
  }
  return { expanded: [...expanded].sort((a, b) => a - b), elements };
}

/** Every group that reveals something, expanded: what `expandAll` asks for. */
export function everything(tree: OverviewTree): { expanded: number[]; elements: number } {
  const shape = shapeOf(tree);
  const expanded = tree.groups.filter((g) => g.parent !== null).map((g) => g.index);
  return { expanded, elements: predictElements(shape, expanded) };
}
