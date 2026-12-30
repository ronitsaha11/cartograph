/**
 * The Explorer's views and its navigation list.
 *
 * Moved out of `BrowserApp.tsx` in R-8 so the list can be tested: the
 * Architecture view is listed and selectable, and the view the Explorer opens
 * on is unchanged (`DEFAULT_VIEW`, the report).
 */

export type View =
  | "overview"
  | "map"
  | "architecture"
  | "frontend"
  | "api"
  | "backend"
  | "database"
  | "dependencies"
  | "trace"
  | "blast"
  | "unresolved"
  | "diagnostics";

/** The view the Explorer opens on. R-8 does not change it. */
export const DEFAULT_VIEW: View = "overview";

export interface NavItem {
  id: View;
  label: string;
  group: string;
  count?: number;
  empty?: boolean;
}

/** The figures the navigation counts; each is what that view shows. */
export interface NavCounts {
  nodes?: number;
  frontend: number;
  api: number;
  backend: number;
  database: number;
  directCalls: number;
  gaps: number;
  diagnostics: number;
}

/** Views whose count is not a count of what they show, so they are never "none". */
const UNCOUNTED: ReadonlySet<View> = new Set<View>(["overview", "architecture", "trace", "blast"]);

export function navItems(counts: NavCounts): NavItem[] {
  const items: NavItem[] = [
    { id: "overview", label: "Report", group: "Start here" },
    { id: "map", label: "Whole system", group: "Explore", count: counts.nodes },
    // R-8: the R-6 overview. No count: what it shows depends on what is expanded.
    { id: "architecture", label: "Architecture", group: "Explore" },
    { id: "frontend", label: "Screens and UI", group: "Explore", count: counts.frontend },
    { id: "api", label: "API endpoints", group: "Explore", count: counts.api },
    { id: "backend", label: "Server code", group: "Explore", count: counts.backend },
    { id: "database", label: "Database", group: "Explore", count: counts.database },
    { id: "dependencies", label: "Direct calls", group: "Explore", count: counts.directCalls },
    { id: "trace", label: "Follow a request", group: "Ask" },
    { id: "blast", label: "Impact of a change", group: "Ask" },
    { id: "unresolved", label: "Gaps in the map", group: "Check", count: counts.gaps },
    { id: "diagnostics", label: "Unreadable code", group: "Check", count: counts.diagnostics },
  ];
  for (const item of items) {
    item.empty = item.count === 0 && !UNCOUNTED.has(item.id);
  }
  return items;
}

/** Views drawn on the flat graph canvas (`GraphView`). Architecture has its own renderer. */
export function showsFlatCanvas(view: View): boolean {
  return view !== "overview" && view !== "unresolved" && view !== "diagnostics" && view !== "architecture";
}
