import type { IconName } from "../components/icons";

/**
 * The areas of the navigation. They are fixed by the product, so they are listed
 * here once; what changes from screen to screen is which screens belong to an area, and a screen says that itself with
 * `area` in its own `screen` export (see registry.ts). A new screen never edits this file.
 */
export interface Area {
  id: "overview" | "workspace" | "config" | "validations" | "semantic" | "help" | "preferences";
  /** Hash route the link points to. */
  path: string;
  /** Catalog key of the label. */
  label: string;
  icon: IconName;
  /**
   * Where the link sits: the "workspace" block, the "quality" block, the separate "semantic" (AI) block or the foot of the
   * sidebar. Quality and Semantic are separate gates with separate runs, so each has its own block.
   */
  block: "workspace" | "quality" | "semantic" | "foot";
}

export const AREAS: Area[] = [
  { id: "overview", path: "/overview", label: "nav_overview", icon: "home", block: "workspace" },
  { id: "workspace", path: "/workspace", label: "nav_workspace", icon: "folder", block: "workspace" },
  { id: "config", path: "/config", label: "nav_config", icon: "settings", block: "workspace" },
  { id: "validations", path: "/validations", label: "nav_validations", icon: "check-circle", block: "quality" },
  { id: "semantic", path: "/semantic", label: "nav_semantic", icon: "plan", block: "semantic" },
  { id: "help", path: "/help", label: "nav_help", icon: "terminal", block: "foot" },
  { id: "preferences", path: "/preferences", label: "nav_preferences", icon: "sliders", block: "foot" },
];

export const areaById = (id: string | undefined): Area | undefined => AREAS.find((a) => a.id === id);

/**
 * The navigation as the person sees it: grouped by what they are doing (validate, review with AI, the project), each
 * group opening with the action that starts its task. The areas above still say which part of the product a screen
 * belongs to (breadcrumb, unavailable areas); the navigation says where to go. An item is current while one of its
 * `screens` is open, or a path under one of its `paths`; the steps of a task are never items of their own (the task's
 * FlowSteps show them).
 */
export interface NavItem {
  id: string;
  path: string;
  label: string;
  icon: IconName;
  screens: string[];
  paths?: string[];
  /** Shows the number of validations of the workspace. */
  count?: "runs";
}

export interface NavGroup {
  id: "start" | "validate" | "ai" | "project" | "foot";
  /** Catalog key of the group's heading; the start and foot groups have none. */
  label?: string;
  items: NavItem[];
}

export const NAV: NavGroup[] = [
  { id: "start", items: [{ id: "home", path: "/overview", label: "nav_home", icon: "home", screens: ["overview", "wizard"] }] },
  {
    id: "validate",
    label: "nav_group_validate",
    items: [
      { id: "new-validation", path: "/validations/choose", label: "nav_new_validation", icon: "play", screens: ["validations-choose", "validations-review", "validations-run", "plan"] },
      { id: "validation-history", path: "/validations", label: "nav_validation_history", icon: "history", screens: ["history", "validations-result", "sequence"], count: "runs" },
      { id: "asvs", path: "/validations/coverage/asvs", label: "nav_asvs", icon: "shield", screens: ["coverage-asvs"] },
    ],
  },
  {
    id: "ai",
    label: "nav_group_ai",
    items: [
      { id: "new-review", path: "/semantic/setup", label: "nav_new_review", icon: "spark", screens: ["semantic-setup"] },
      { id: "review-history", path: "/semantic", label: "nav_review_history", icon: "history", screens: ["semantic-history", "semantic-run", "semantic-results", "semantic-selection"] },
      { id: "instructions", path: "/semantic/instructions", label: "nav_instructions", icon: "edit", screens: ["semantic-instructions"] },
      { id: "providers", path: "/semantic/providers", label: "nav_providers", icon: "key", screens: ["providers"] },
    ],
  },
  {
    id: "project",
    label: "nav_group_project",
    items: [
      { id: "workspace", path: "/workspace", label: "nav_workspace", icon: "folder", screens: ["workspace", "environment"] },
      { id: "rules", path: "/config", label: "nav_rules", icon: "settings", screens: ["config-profiles", "config-templates", "config-architecture", "config-execution", "config-yaml", "config-form", "policy", "services", "pii", "dependencies", "extension-image", "semantic-config"] },
      { id: "tools", path: "/tools", label: "nav_tools_item", icon: "tools", screens: ["tools", "tool"] },
    ],
  },
  {
    id: "foot",
    items: [
      { id: "help", path: "/help", label: "nav_help", icon: "help", screens: ["help"] },
      { id: "preferences", path: "/preferences", label: "nav_preferences", icon: "sliders", screens: ["preferences", "storage", "about"] },
    ],
  },
];

/**
 * The screens that need a project, unavailable while the interface edits a CI policy (`jgates ui --policy`): every screen
 * whose actions the server refuses in that mode. Validations and their plan (POLICY_MODE_UNAVAILABLE), the first-run
 * wizard (setup: POLICY_MODE), the environment's jobs and preparation (POLICY_MODE), a Quality-then-AI sequence
 * (POLICY_MODE) and the AI reviews: starting, resuming or scoping one (SEMANTIC_POLICY_MODE). The policy folder has no
 * runs or reviews of its own, so their history and result screens go with them. The configuration screens, the tools,
 * the providers, ASVS coverage and the workspace scope edit the policy itself and stay.
 */
export const POLICY_UNAVAILABLE_SCREENS: ReadonlySet<string> = new Set([
  "overview",
  "wizard",
  "environment",
  "history",
  "validations-choose",
  "validations-review",
  "validations-run",
  "validations-result",
  "plan",
  "sequence",
  "semantic-setup",
  "semantic-selection",
  "semantic-run",
  "semantic-results",
  "semantic-history",
]);

/**
 * The navigation for the current mode. In policy mode an item whose screens are all unavailable is left out (and a group
 * left empty with it), so the menu never opens a screen the server refuses; elsewhere it is NAV as it is.
 */
export function navForMode(mode: { policyMode: boolean }): NavGroup[] {
  if (!mode.policyMode) return NAV;
  return NAV.map((group) => ({ ...group, items: group.items.filter((item) => !item.screens.every((s) => POLICY_UNAVAILABLE_SCREENS.has(s))) })).filter((group) => group.items.length > 0);
}

/** The navigation item of a route: by the screen it opens, else by the longest path it starts with. */
export function navItemOf(screenId: string | undefined, path: string): NavItem | undefined {
  const items = NAV.flatMap((g) => g.items);
  const byScreen = screenId ? items.find((i) => i.screens.includes(screenId)) : undefined;
  if (byScreen) return byScreen;
  const matches = (p: string) => path === p || path.startsWith(`${p}/`);
  return items.filter((i) => [i.path, ...(i.paths ?? [])].some(matches)).sort((a, b) => b.path.length - a.path.length)[0];
}

/** The area a route belongs to: the one its path starts with. */
export function areaOfPath(path: string): Area | undefined {
  return AREAS.find((a) => path === a.path || path.startsWith(`${a.path}/`));
}
