// Runs one status command of an agent CLI for a caller that waits for it synchronously (the plan of a review, see
// cliLoginForPlan in cli-status.ts). The caller writes { file, args, env, timeoutMs } on stdin; the command runs with
// the same runner as the provider status (no shell, constant arguments, killed with its process tree at the timeout)
// and its result is printed as one JSON object. Nothing else is read or written.
import fs from "node:fs";
import { defaultRunner } from "./cli-status.js";

const input = JSON.parse(fs.readFileSync(0, "utf8")) as { file: string; args: string[]; env: NodeJS.ProcessEnv; timeoutMs: number };
const result = await defaultRunner(input.file, input.args, { env: input.env, timeoutMs: input.timeoutMs, platform: process.platform });
process.stdout.write(JSON.stringify(result), () => process.exit(0));
