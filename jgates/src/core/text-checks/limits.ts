// The limits of ADR-0033: constants, never options. The plan names them so a person sees what a native check reads.
export const TEXT_CHECK_LIMITS: { readonly fileBytes: number; readonly lineBytes: number; readonly depth: number; readonly budgetMs: number } = Object.freeze({
  fileBytes: 2 * 1024 * 1024,
  lineBytes: 64 * 1024,
  depth: 64,
  budgetMs: 10_000,
});
