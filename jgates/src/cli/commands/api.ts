import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { buildIdentity } from "../../core/build-identity/index.js";
import { resolveHome, registerWorkspace } from "../../core/home/index.js";
import { workspaceId } from "../../core/ids/index.js";
import { readPolicyBundle } from "../../core/policy/index.js";
import { translator } from "../../i18n/index.js";
import { DEFAULT_LIMITS, startServer } from "../../server/index.js";
import { lockFile, policyContext, processAlive, readLock } from "../../server/lock.js";
import { Router } from "../../server/router.js";
import { CONTROL_HEADER } from "../../server/security.js";
import type { CommandModule } from "../command.js";
import { EXIT_INTERNAL, EXIT_USAGE, reportError, writeJson } from "../output.js";

const t = translator("server");
const base = "http://127.0.0.1";
const methods = new Set(["GET", "POST", "PUT", "DELETE"]);

function request(address: URL, method: string, body: string | undefined, token: string, timeoutMs: number): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const headers = { [CONTROL_HEADER]: token, ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }) };
    const req = http.request(address, { method, headers, agent: false, signal: AbortSignal.timeout(timeoutMs) }, async (response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk as Buffer);
        resolve({ status: response.statusCode ?? 500, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
    req.end(body);
  });
}

export const command: CommandModule = {
  name: "api",
  subcommands: ["routes", ...methods],
  positionals: "<subcommand>",
  subcommandArgs: Object.fromEntries([["routes", "[/api/path-prefix]"], ...[...methods].map((method) => [method, "/api/path"])]),
  get description() { return t("api_description"); },
  options: [
    { name: "cwd", type: "string", get description() { return t("ui_option_cwd"); } },
    { name: "policy", type: "string", get description() { return t("ui_option_policy"); } },
    { name: "body-file", type: "string", get description() { return t("api_option_body_file"); } },
    { name: "stdin", type: "boolean", get description() { return t("api_option_stdin"); } },
    { name: "server", type: "boolean", get description() { return t("api_option_server"); } },
  ],
  async run(ctx) {
    const fail = (code: string, key: string, exitCode = EXIT_USAGE) =>
      reportError(ctx, ctx.json, code, t(key), t(`${key}_fix`), exitCode);
    const [action, resource, extra] = ctx.args;
    const option = (name: string) => typeof ctx.options[name] === "string" ? ctx.options[name] as string : undefined;
    const cwd = option("cwd");
    const policy = option("policy");
    const file = option("body-file");
    const stdin = ctx.options.stdin === true;
    const persistent = ctx.options.server === true;
    if (extra !== undefined || (cwd !== undefined && policy !== undefined) || (file !== undefined && stdin)) {
      return fail("API_USAGE", "api_usage");
    }
    const router = await Router.load();
    if (action === "routes") {
      if (file !== undefined || stdin || persistent || cwd !== undefined || policy !== undefined) return fail("API_USAGE", "api_usage");
      const routes = router.routes
        .filter((route) => route.path.startsWith("/api/") && (route.auth ?? "session") === "session" && route.headless !== "unavailable")
        .filter((route) => resource === undefined || route.path.startsWith(resource))
        .map(({ method, path, params, query, body, headless }) => ({ method, path, params, query, body, requiresServer: headless === "persistent" }));
      if (ctx.json) writeJson(ctx, { schemaVersion: 1, status: "OK", routes });
      else for (const route of routes) ctx.stdout(`${route.method} ${route.path}${route.requiresServer ? " (--server)" : ""}\n`);
      return 0;
    }
    const method = action?.toUpperCase() ?? "";
    if (!methods.has(method) || !resource?.startsWith("/api/") || /[\\#\s]/.test(resource)) return fail("API_USAGE", "api_usage");
    const url = new URL(resource, base);
    if (!url.pathname.startsWith("/api/")) return fail("API_USAGE", "api_usage");
    let match: ReturnType<Router["match"]>;
    try {
      match = router.match(method, url.pathname);
    } catch {
      return fail("INVALID_API_PATH", "api_usage");
    }
    if (!match || "allowed" in match || match.route.def.headless === "unavailable" || (match.route.def.auth ?? "session") !== "session") {
      return fail("UNKNOWN_API_ROUTE", "api_unknown_route");
    }

    const projectDir = path.resolve(policy ?? cwd ?? process.cwd());
    try {
      if (!fs.statSync(projectDir).isDirectory()) return fail("API_BAD_FOLDER", "api_bad_folder");
    } catch {
      return fail("API_BAD_FOLDER", "api_bad_folder");
    }
    if (policy !== undefined) {
      const read = readPolicyBundle(projectDir);
      if (!read.ok && ["POLICY_DIR_MISSING", "POLICY_ROOT_MISSING"].includes(read.error.code)) return fail(read.error.code, "api_bad_folder");
    }

    let body: string | undefined;
    if (file !== undefined || stdin) {
      const maxBody = match.route.def.maxBody ?? DEFAULT_LIMITS.maxBody;
      try {
        const source = file === undefined ? process.stdin : fs.createReadStream(file);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of source) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
          size += bytes.length;
          if (size > maxBody) return fail("API_BODY_TOO_LARGE", "api_body_too_large");
          chunks.push(bytes);
        }
        body = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
      } catch {
        return fail("API_BODY_UNREADABLE", "api_body_unreadable");
      }
    }

    const home = resolveHome();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      let address: string;
      let token: string;
      if (persistent) {
        const state = readLock(lockFile(home, workspaceId(projectDir)));
        if (state.kind !== "lock" || state.lock.build?.hash !== buildIdentity().hash || state.lock.policyContext !== policyContext(policy !== undefined)) {
          return fail("API_SERVER_UNAVAILABLE", "api_server_unavailable");
        }
        const { host, port, controlToken, pid } = state.lock;
        if (!Number.isSafeInteger(pid) || pid <= 0 || !processAlive(pid)) return fail("API_SERVER_UNAVAILABLE", "api_server_unavailable");
        address = `http://${host === "::1" ? "[::1]" : host}:${port}`;
        token = controlToken;
      } else {
        const workspace = registerWorkspace(projectDir, { home });
        server = await startServer({ projectDir: workspace.path, workspace, home, version: ctx.version, policyMode: policy !== undefined, oneShot: true, router });
        address = server.context.baseUrl;
        token = server.context.controlToken;
      }
      const timeout = (match.route.def.timeoutMs ?? DEFAULT_LIMITS.handlerTimeoutMs) + 5000;
      const response = await request(new URL(url.pathname + url.search, address), method, body, token, timeout);
      writeJson(ctx, response.json);
      return response.status >= 200 && response.status < 300 ? 0 : response.status < 500 ? EXIT_USAGE : EXIT_INTERNAL;
    } catch {
      return fail("API_REQUEST_FAILED", "api_request_failed", EXIT_INTERNAL);
    } finally {
      await server?.close();
    }
  },
};
