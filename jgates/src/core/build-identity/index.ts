// Which build of JGates this process runs, so an open local server of another build is replaced and never reused, and
// `jgates --version` can be compared with a running server. Two builds of the same version number differ here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildIdentity {
  /** The installation folder (dist/). */
  dir: string;
  hash: string;
}

/** Every file under `dir`, as "path size mtime" lines in a stable order. */
function fileLines(dir: string, rel = ""): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = `${rel}${entry.name}`;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) lines.push(...fileLines(file, `${name}/`));
    else {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      lines.push(`${name} ${st?.size ?? 0} ${st?.mtimeMs ?? 0}`);
    }
  }
  return lines;
}

/**
 * The identity of the build in `dist`: its folder, the commit it says it came from (build-info.json, written by
 * scripts/prepare.mjs) and every file it holds by size and time. A rebuild that changed only server or core code changes
 * it as much as one that changed the screens; npm gives every packed file the same time, and there the commit tells.
 */
export function identityOf(dist: string): BuildIdentity {
  let info = "";
  try {
    info = fs.readFileSync(path.join(dist, "build-info.json"), "utf8");
  } catch {
    // A build made by hand has no build-info.
  }
  const hash = crypto.createHash("sha256").update(dist).update("\0").update(info).update("\0").update(fileLines(dist).join("\n"));
  return { dir: dist, hash: hash.digest("hex").slice(0, 16) };
}

let own: BuildIdentity | null = null;

/** The build this process loaded, read once: an update on disk does not change what a running process serves. */
export function buildIdentity(): BuildIdentity {
  own ??= identityOf(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
  return own;
}