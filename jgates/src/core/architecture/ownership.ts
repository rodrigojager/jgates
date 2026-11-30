import type { PlanBody } from "../plan/types.js";
import type { NormalizedGraph } from "./types.js";

export interface OwnerRoot {
  id: string;
  root: string;
  language: string | null;
}

export interface Ownership {
  owner: string | null;
  candidates: string[];
}

export function normalizeComponentRoot(root: string): string {
  return root.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
}

export function rootDepth(root: string): number {
  const normalized = normalizeComponentRoot(root);
  return normalized === "." ? 0 : normalized.split("/").length;
}

export function ownerOf(file: string, owners: OwnerRoot[], preferredLanguages: string[] = []): Ownership {
  const filePath = normalizeComponentRoot(file);
  let deepest = -1;
  let matches: OwnerRoot[] = [];
  for (const owner of owners) {
    const root = normalizeComponentRoot(owner.root);
    if (root !== "." && filePath !== root && !filePath.startsWith(`${root}/`)) continue;
    const depth = rootDepth(root);
    if (depth > deepest) {
      deepest = depth;
      matches = [owner];
    } else if (depth === deepest) {
      matches.push(owner);
    }
  }

  if (matches.length === 1) return { owner: matches[0]!.id, candidates: [] };
  const preferred = matches.filter(({ language }) => language !== null && preferredLanguages.includes(language));
  if (preferred.length === 1) return { owner: preferred[0]!.id, candidates: [] };
  return { owner: null, candidates: matches.map(({ id }) => id).sort() };
}

export function ownerRootsOf(plan: Pick<PlanBody, "components">): OwnerRoot[] {
  const owners = new Map<string, OwnerRoot>();
  for (const { id, root, language, approvable } of plan.components) {
    if (approvable && !owners.has(id)) owners.set(id, { id, root, language });
  }
  return [...owners.values()];
}

export function assignOwners(graph: NormalizedGraph, owners: OwnerRoot[], preferredLanguages: string[]): void {
  for (const node of graph.nodes) {
    if (!node.path) continue;
    const { owner, candidates } = ownerOf(node.path, owners, preferredLanguages);
    if (owner === null) delete node.component;
    else node.component = owner;
    if (candidates.length > 0) node.ownerCandidates = candidates;
    else delete node.ownerCandidates;
  }
}
