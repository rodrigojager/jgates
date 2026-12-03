// Every rule of env-files.
import type { TextRule } from "../../../core/text-checks/index.js";
import { RULES as ENV_RULES } from "./env.js";

export const RULES: readonly TextRule[] = [...ENV_RULES];
