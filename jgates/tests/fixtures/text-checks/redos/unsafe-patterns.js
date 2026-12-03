// A module of the ReDoS test's negative case: one safe pattern and one that backtracks exponentially.
export const PATTERNS = [
  { id: "safe-literal", regex: /^approval_policy\s*=/ },
  { id: "unsafe-nested", regex: /(a+)+$/ },
];
