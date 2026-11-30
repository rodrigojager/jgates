"use strict";

const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const messages = require("./messages.en.json");
const path = require("node:path");

const projections = new Set();
const signalExitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const handlers = new Map();
const LEGACY_AGE_MS = 24 * 60 * 60 * 1000;
const PROJECTION_NAME = /^quality-\d+-[a-f0-9]+$/;

function scopeRoot(targetPath) {
  return path.join(targetPath, ".quality", "scopes");
}

function directoryExists(directory) {
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function removeEmptyRoot(root) {
  try {
    fs.rmdirSync(root);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function processIsDead(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === "ESRCH";
  }
  return false;
}

function stale(directory) {
  const ownership = path.join(directory, "owner.json");
  const stat = fs.lstatSync(ownership, { throwIfNoEntry: false });
  if (!stat) return Date.now() - fs.statSync(directory).mtimeMs > LEGACY_AGE_MS;
  if (!stat.isFile()) return false;
  try {
    const owner = JSON.parse(fs.readFileSync(ownership, "utf8"));
    return Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
      Number.isFinite(Date.parse(owner.startedAt)) && !owner.kept && processIsDead(owner.pid);
  } catch {
    return false;
  }
}

function sweepStaleProjections(targetPath) {
  const root = scopeRoot(targetPath);
  if (!directoryExists(path.dirname(root)) || !directoryExists(root)) return;
  let children;
  try {
    children = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const child of children) {
    if (!child.isDirectory() || !PROJECTION_NAME.test(child.name)) continue;
    const directory = path.join(root, child.name);
    try {
      if (stale(directory)) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function finalizeProjections() {
  for (const projection of projections) projection.dispose();
}

function register(projection) {
  if (!projections.size) {
    for (const [signal, status] of Object.entries(signalExitCodes)) {
      const handler = () => {
        const active = [...projections].at(-1);
        try {
          finalizeProjections();
        } finally {
          active.exit(status);
        }
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
    process.on("exit", finalizeProjections);
  }
  projections.add(projection);
}

function unregister(projection) {
  projections.delete(projection);
  if (!projections.size) {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    handlers.clear();
    process.removeListener("exit", finalizeProjections);
  }
}

function createProjection(targetPath, {
  keep, exit = process.exit,
  invalidDirectory = (directory) => messages.SCOPE_PROJECTION_INVALID_DIRECTORY.replace("{path}", directory)
} = {}) {
  const root = scopeRoot(targetPath);
  const quality = path.dirname(root);
  fs.mkdirSync(quality, { recursive: true });
  if (!directoryExists(quality)) throw new Error(invalidDirectory(quality));
  fs.mkdirSync(root, { recursive: true });
  if (!directoryExists(root)) throw new Error(invalidDirectory(root));
  const directory = path.join(root, `quality-${Date.now()}-${randomBytes(8).toString("hex")}`);
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // Another run can remove the shared root after it disposes of the last projection.
    fs.mkdirSync(root, { recursive: true });
    if (!directoryExists(root)) throw new Error(invalidDirectory(root));
    fs.mkdirSync(directory, { mode: 0o700 });
  }
  let disposed = false;
  const projection = {
    directory,
    exit,
    dispose({ force = false } = {}) {
      if (disposed) return;
      if (!keep || force) {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
        removeEmptyRoot(root);
      }
      disposed = true;
      unregister(projection);
    }
  };
  try {
    const owner = { pid: process.pid, startedAt: new Date().toISOString(), ...(keep ? { kept: true } : {}) };
    fs.writeFileSync(path.join(directory, "owner.json"), JSON.stringify(owner));
    register(projection);
    return projection;
  } catch (error) {
    projection.dispose({ force: true });
    throw error;
  }
}

module.exports = { createProjection, signalExitCodes, sweepStaleProjections };
