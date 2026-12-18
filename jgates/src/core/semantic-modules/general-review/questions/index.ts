// Every behavioral question of the general review. A question is added with one import and one entry; the module
// (../index.ts) asks them in this order and checks each answer in it, so a question that reads another's answer of the
// same stage comes after it.
import { CLASSES_QUESTION } from "./classes.js";
import { GUARANTEE_QUESTION } from "./guarantee.js";
import type { ReviewQuestion } from "./types.js";
import { ROUTES_QUESTION } from "./routes.js";
import { COMPLETION_QUESTION } from "./completion.js";
import { LIFETIME_QUESTION } from "./lifetime.js";
import { TRACES_QUESTION } from "./traces.js";
import { REVISIT_QUESTION } from "./revisit.js";
import { VARIANTS_QUESTION } from "./variants.js";
import { CONTROLS_QUESTION } from "./controls.js";
import { ATTRIBUTION_QUESTION } from "./attribution.js";

export const REVIEW_QUESTIONS: readonly ReviewQuestion[] = [
  GUARANTEE_QUESTION,
  CLASSES_QUESTION,
  ROUTES_QUESTION,
  COMPLETION_QUESTION,
  LIFETIME_QUESTION,
  TRACES_QUESTION,
  REVISIT_QUESTION,
  VARIANTS_QUESTION,
  CONTROLS_QUESTION,
  ATTRIBUTION_QUESTION,
];

export * from "./types.js";
