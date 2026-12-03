// Every rule of agent-config: the pattern rules, then the structured rules.
import type { TextRule } from "../../../core/text-checks/index.js";
import { RULES as PATTERN_RULES } from "./pattern.js";
import { RULES as STRUCTURED_RULES } from "./structured.js";

export const RULES: readonly TextRule[] = [...PATTERN_RULES, ...STRUCTURED_RULES];
