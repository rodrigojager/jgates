interface SelectableService {
  name: string;
  dependsOn: readonly string[];
  profiles: readonly string[];
}

export type ServiceRole = "dependency" | "application" | "unused";

interface ComposeSelection {
  /** An explicit start list takes precedence, including an empty list. */
  start?: readonly string[] | null;
  /** A form's dependency roles are candidates for active profiles. */
  candidates?: readonly string[];
  /** An application or check target explicitly names a service. */
  named?: readonly string[];
  profiles: readonly string[];
}

/** Expands service dependencies in stable order. Also retains missing dependency names for callers that report them. */
export function expandDependencies(services: readonly Pick<SelectableService, "name" | "dependsOn">[], roots: readonly string[]): string[] {
  const byName = new Map(services.map((s) => [s.name, s]));
  const selected = new Set<string>();
  const visit = (name: string): void => {
    if (selected.has(name)) return;
    selected.add(name);
    for (const dependency of byName.get(name)?.dependsOn ?? []) visit(dependency);
  };
  roots.forEach(visit);
  return [...selected].sort();
}

/** One selection rule for the form, start-up test, and validation. */
export function selectComposeServices(services: readonly SelectableService[], selection: ComposeSelection) {
  const { start, candidates, named = [], profiles } = selection;
  const known = new Set(services.map((s) => s.name));
  const eligible = () => services.filter((s) => s.profiles.length === 0 || s.profiles.some((p) => profiles.includes(p)));
  const requested = start ?? (candidates
    ? [...named, ...eligible().filter((s) => candidates.includes(s.name)).map((s) => s.name)]
    : named.length > 0 ? named : eligible().map((s) => s.name));
  const roots = [...new Set(requested.filter((name) => known.has(name)))].sort();
  return {
    roots,
    started: expandDependencies(services, roots).filter((name) => known.has(name)),
    unknown: [...new Set(requested.filter((name) => !known.has(name)))].sort(),
  };
}

export function selectServiceRoles(services: readonly SelectableService[], roles: Readonly<Record<string, ServiceRole>>, profiles: readonly string[], start?: readonly string[] | null) {
  const entries = Object.entries(roles);
  return selectComposeServices(services, {
    ...(start === undefined ? { candidates: entries.filter(([, role]) => role === "dependency").map(([name]) => name) } : { start }),
    named: entries.filter(([, role]) => role === "application").map(([name]) => name),
    profiles,
  });
}
