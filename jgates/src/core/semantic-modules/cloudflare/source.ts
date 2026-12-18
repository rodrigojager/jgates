// The vendored Cloudflare security-audit material (jgates/vendor/cloudflare-security-audit): the pinned upstream
// revision, the adapted phase prompts and the attack-class files whose blocks are given verbatim to the hunting and
// validation contexts. Nothing here is fetched at run time; the folder travels with the package and passes the
// distribution check (jgates-pack.json, LICENSE, NOTICE.md).
//
// Two identities are kept apart:
// - the material hash (`VendoredMaterial.sha256`, recorded as `module.provenance.vendoredSha256` of a review): the
//   hash of the texts a review receives (prompts and attack-class files). A baseline planned with another material
//   hash is not carried into a run (prior.ts).
// - the pack identity (`packIdentity`, the `artifact.sha256` of jgates-pack.json): the hash of every file of the
//   folder, which the distribution check computes and compares with the record.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkPack } from "../../distribution/pack.js";

/** The pinned upstream revision this module adapts. */
export const UPSTREAM = {
  url: "https://github.com/cloudflare/security-audit-skill",
  revision: "0f8d276b99c3d6ad50bd37c919d8ee76f92c5ba9",
  path: "skills/security-audit",
  spdx: "MIT",
  copyright: "Copyright (c) 2025-2026 Cloudflare, Inc.",
} as const;

export const ORDINARY_FILE = "ATTACK-CLASSES.md";
export const COMPANION_SECTIONS = ["Core discipline", "Universal moves", "Validation rules"] as const;
/** The ordinary blocks whose every bullet carries its own Signals: line. */
const MORE_TO_CHECK = "More to check: ";
/** The companion section whose every class carries its own Signals: line. */
const MORE_CLASSES = "More attack classes";

export interface AttackBlock {
  /**
   * FILE.md#Name: the exact name in the file. An ordinary block or a class keeps its whole bold name ("More to check:
   * <topic>", or a parenthetical inside the bold); a section keeps its heading text before any parenthetical qualifier.
   */
  ref: string;
  file: string;
  name: string;
  /** ordinary: a block of ATTACK-CLASSES.md; section: a "## " section of a companion; class: a bold class in it. */
  kind: "ordinary" | "section" | "class";
  /** The companion section a class belongs to. */
  section?: string;
  /** The block as the file has it, its routing lines included. */
  text: string;
  /** The terms of the Signals: lines directly under the block's title, heading or class name, or under its bullets. */
  signals: string[];
  /** The terms of the Path signals: lines found at the same places. */
  pathSignals: string[];
}

export interface Companion {
  file: string;
  title: string;
  whenToUse: string;
  /** The terms of the Signals: line under the file's title: the code that selects the file. */
  signals: string[];
  /** The terms of the Path signals: line under the file's title: the paths that select the file. */
  pathSignals: string[];
}

/** A "## " section of FRAMEWORK-DEFAULTS.md: the configuration files of one framework or server and its defaults. */
export interface FrameworkSection {
  /** The section's title in lowercase words joined by "-" ("spring-boot"). */
  id: string;
  title: string;
  /** The patterns of its Files: line (upstream glob: no "/" matches the file name, "*" stops at "/"). */
  files: string[];
  /** The texts of its Imports: line, one of which a matching file must hold; empty when the section has none. */
  imports: string[];
  /** The section as the file has it, its heading included. */
  text: string;
}

export interface VendoredMaterial {
  dir: string;
  prompts: Record<"objective" | "reconnaissance" | "coverage-planning" | "hunting" | "coverage-critic" | "refutation" | "verification", string>;
  blocks: Map<string, AttackBlock>;
  companions: Companion[];
  /** The sections of framework-defaults/FRAMEWORK-DEFAULTS.md, in file order. */
  frameworks: FrameworkSection[];
  /**
   * The material hash: sha256 of every vendored text the contexts receive (prompts, attack classes and the framework
   * defaults), in name order. Recorded as `module.provenance.vendoredSha256`; not the pack identity.
   */
  sha256: string;
}

export const FRAMEWORK_DEFAULTS_FILE = "FRAMEWORK-DEFAULTS.md";

/** The vendored folder: next to the package (dist/core/semantic-modules/cloudflare -> ../../../../vendor/...). */
export function vendorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..", "..", "vendor", "cloudflare-security-audit");
}

/** The pack identity of the vendored folder, as the distribution check computes it (null when it cannot be read). */
export function packIdentity(dir: string = vendorDir()): string | null {
  return checkPack(dir).identity;
}

const read = (file: string): string => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

/** The text between <!-- block:name --> and <!-- /block --> of an adapted prompt file. */
function promptBlock(text: string, name: string, file: string): string {
  const start = text.indexOf(`<!-- block:${name} -->`);
  const end = start >= 0 ? text.indexOf("<!-- /block -->", start) : -1;
  if (start < 0 || end < 0) throw new Error(`${file} has no ${name} block`);
  return text.slice(start + `<!-- block:${name} -->`.length, end).trim();
}

const SIGNAL_LINE = /^\s*(Signals|Path signals):[ \t]*(.*)$/;
const BULLET = /^\s*[-*]\s+/;
/** Upstream separates the terms of a routing line with ", " (a term may be a regular expression). */
const terms = (value: string): string[] =>
  value
    .split(", ")
    .map((t) => t.trim())
    .filter(Boolean);

interface Routing {
  signals: string[];
  pathSignals: string[];
}

/** The routing lines directly under lines[at]: added to `into`; returns whether a Signals: line with terms was read. */
function readRouting(lines: readonly string[], at: number, to: number, into: Routing): boolean {
  let found = false;
  for (let i = at + 1; i < to; i++) {
    const m = SIGNAL_LINE.exec(lines[i] ?? "");
    if (!m) break;
    const list = terms(m[2] ?? "");
    const target = m[1] === "Signals" ? into.signals : into.pathSignals;
    for (const t of list) if (!target.includes(t)) target.push(t);
    if (m[1] === "Signals" && list.length > 0) found = true;
  }
  return found;
}

/**
 * The routing data of a block spanning lines[from..to): the lines under its title (lines[from]) and under each of its
 * bullets. With `bulletsNeedSignals`, a bullet without a Signals: line fails the load with the block's reference.
 */
function blockRouting(lines: readonly string[], from: number, to: number, ref: string, bulletsNeedSignals: boolean): Routing {
  const routing: Routing = { signals: [], pathSignals: [] };
  readRouting(lines, from, to, routing);
  for (let i = from + 1; i < to; i++) {
    if (!BULLET.test(lines[i] ?? "")) continue;
    if (!readRouting(lines, i, to, routing) && bulletsNeedSignals) throw new Error(`${ref}: a bullet has no Signals: line under it (line ${i + 1})`);
  }
  return routing;
}

/** The blocks of ATTACK-CLASSES.md: each "**Name** (subagent_type: ...)" paragraph up to the next one. */
function ordinaryBlocks(text: string): AttackBlock[] {
  const lines = text.split("\n");
  const out: AttackBlock[] = [];
  let current: { name: string; from: number } | null = null;
  const close = (to: number): void => {
    if (!current) return;
    const ref = `${ORDINARY_FILE}#${current.name}`;
    const routing = blockRouting(lines, current.from, to, ref, current.name.startsWith(MORE_TO_CHECK));
    out.push({ ref, file: ORDINARY_FILE, name: current.name, kind: "ordinary", text: lines.slice(current.from, to).join("\n").trim(), ...routing });
  };
  lines.forEach((line, i) => {
    const m = /^\*\*([^*]+)\*\*\s*\(subagent_type/.exec(line);
    if (m) {
      close(i);
      current = { name: (m[1] ?? "").trim(), from: i };
    }
  });
  close(lines.length);
  return out;
}

/** The blocks of a companion file: its "## " sections and the bold classes inside them, plus its "When to use". */
function companionBlocks(file: string, text: string): { blocks: AttackBlock[]; companion: Companion } {
  const lines = text.split("\n");
  const blocks: AttackBlock[] = [];
  const titleAt = lines.findIndex((l) => l.startsWith("# "));
  if (titleAt < 0) throw new Error(`${file}: the companion has no "# " title`);
  const title = (lines[titleAt] ?? "").replace(/^#\s+/, "").trim();
  // The two title lines: Signals: and Path signals:, directly under the title.
  const fileRouting: Routing = { signals: [], pathSignals: [] };
  readRouting(lines, titleAt, lines.length, fileRouting);
  if (fileRouting.signals.length === 0 || fileRouting.pathSignals.length === 0) {
    throw new Error(`${file}: the companion has no Signals: and Path signals: lines under its title`);
  }
  let whenToUse = "";
  const headings: Array<{ name: string; from: number; level: number; classSection: boolean }> = [];
  lines.forEach((line, i) => {
    const m = /^(#{2,4})\s+(.*)$/.exec(line);
    if (m) {
      const raw = m[2] ?? "";
      headings.push({ name: raw.replace(/\s*\(.*$/, "").trim(), from: i, level: (m[1] ?? "").length, classSection: /\(subagent_type/.test(raw) });
    }
  });
  headings.forEach((h, k) => {
    const to = headings[k + 1]?.from ?? lines.length;
    const body = lines.slice(h.from, to).join("\n").trim();
    if (h.name === "When to use this file") {
      whenToUse = lines.slice(h.from + 1, to).join("\n").trim();
      return;
    }
    if (h.level !== 2) return;
    const sectionRef = `${file}#${h.name}`;
    // A section's own routing is the lines under its heading; the classes inside it carry theirs.
    const sectionRouting: Routing = { signals: [], pathSignals: [] };
    const hasSignals = readRouting(lines, h.from, to, sectionRouting);
    if (h.classSection && h.name !== MORE_CLASSES && !hasSignals) throw new Error(`${sectionRef}: the attack-class section has no Signals: line under its heading`);
    blocks.push({ ref: sectionRef, file, name: h.name, kind: "section", text: body, ...sectionRouting });
    for (let i = h.from + 1; i < to; i++) {
      const m = /^\*\*([^*]+)\*\*\s*$/.exec(lines[i] ?? "");
      if (!m) continue;
      let j = i + 1;
      while (j < to && (lines[j] ?? "").trim() !== "" && !/^\*\*[^*]+\*\*\s*$/.test(lines[j] ?? "")) j++;
      const name = (m[1] ?? "").trim();
      const ref = `${file}#${name}`;
      const routing = blockRouting(lines, i, j, ref, false);
      if (h.name === MORE_CLASSES && routing.signals.length === 0) throw new Error(`${ref}: the class has no Signals: line under its name`);
      blocks.push({ ref, file, name, kind: "class", section: h.name, text: lines.slice(i, j).join("\n").trim(), ...routing });
    }
  });
  return { blocks, companion: { file, title, whenToUse, ...fileRouting } };
}

/** Upstream separates the patterns and texts of a Files: or Imports: line with "," (framework-defaults.cjs). */
const items = (value: string): string[] =>
  value
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

/** The sections of FRAMEWORK-DEFAULTS.md; a section without a Files: line fails the load, as upstream's parser does. */
export function parseFrameworkDefaults(text: string): FrameworkSection[] {
  const [, ...rest] = text.split(/\n(?=## )/);
  return rest.map((raw) => {
    const block = raw.trim();
    const lines = block.split("\n");
    const title = (lines[0] ?? "").replace(/^##\s+/, "").trim();
    const files = items(lines.find((l) => l.startsWith("Files:"))?.slice("Files:".length) ?? "");
    const imports = items(lines.find((l) => l.startsWith("Imports:"))?.slice("Imports:".length) ?? "");
    if (files.length === 0) throw new Error(`${FRAMEWORK_DEFAULTS_FILE}: ${title} has no Files: line`);
    const id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return { id, title, files, imports, text: block };
  });
}

/** The framework-defaults file of the pack: its sections and the sha256 of its text (LF line endings). */
export function loadFrameworkDefaults(dir: string = vendorDir()): { frameworks: FrameworkSection[]; text: string; sha256: string } {
  const text = read(path.join(dir, "framework-defaults", FRAMEWORK_DEFAULTS_FILE));
  return { frameworks: parseFrameworkDefaults(text), text, sha256: crypto.createHash("sha256").update(text).digest("hex") };
}

let cached: VendoredMaterial | null = null;

/** Loads (once) the vendored material; throws when the folder is missing or incomplete. */
export function loadVendored(dir: string = vendorDir()): VendoredMaterial {
  if (cached && cached.dir === dir) return cached;
  const prompt = (file: string, name = "instructions"): string => promptBlock(read(path.join(dir, "prompts", file)), name, file);
  const prompts: VendoredMaterial["prompts"] = {
    objective: prompt("core.md", "objective"),
    reconnaissance: prompt("reconnaissance.md"),
    "coverage-planning": prompt("coverage-planning.md"),
    hunting: prompt("hunting.md"),
    "coverage-critic": prompt("coverage-critic.md"),
    refutation: prompt("refutation.md"),
    verification: prompt("verification.md"),
  };
  const classesDir = path.join(dir, "attack-classes");
  const files = fs.readdirSync(classesDir).filter((f) => f.endsWith(".md")).sort();
  if (!files.includes(ORDINARY_FILE)) throw new Error(`${ORDINARY_FILE} is missing from ${classesDir}`);
  const blocks = new Map<string, AttackBlock>();
  const companions: Companion[] = [];
  const hash = crypto.createHash("sha256");
  for (const name of Object.keys(prompts).sort()) hash.update(`${name}\0${prompts[name as keyof typeof prompts]}\0`);
  for (const file of files) {
    const text = read(path.join(classesDir, file));
    hash.update(`${file}\0${text}\0`);
    if (file === ORDINARY_FILE) {
      for (const b of ordinaryBlocks(text)) blocks.set(b.ref, b);
      continue;
    }
    const parsed = companionBlocks(file, text);
    for (const b of parsed.blocks) if (!blocks.has(b.ref)) blocks.set(b.ref, b);
    companions.push(parsed.companion);
  }
  if (![...blocks.values()].some((b) => b.kind === "ordinary")) throw new Error(`${ORDINARY_FILE} has no attack-class block`);
  const defaults = loadFrameworkDefaults(dir);
  hash.update(`framework-defaults/${FRAMEWORK_DEFAULTS_FILE}\0${defaults.text}\0`);
  cached = { dir, prompts, blocks, companions, frameworks: defaults.frameworks, sha256: hash.digest("hex") };
  return cached;
}

/** The companion section blocks that travel with every selected class of a companion file. */
export function companionCompanions(material: VendoredMaterial, file: string): string[] {
  return COMPANION_SECTIONS.map((s) => `${file}#${s}`).filter((ref) => material.blocks.has(ref));
}
