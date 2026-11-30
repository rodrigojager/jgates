const code = (value) => `\`${value}\``;

export function fileMatcherText(entry, t) {
  if (typeof entry === "string") return code(entry);
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) || typeof entry.path !== "string"
    || (entry.contains !== undefined && typeof entry.contains !== "string")) {
    throw new TypeError("Expected a file matcher path or an object with a string path and optional string contains");
  }
  const pathname = code(entry.path);
  return entry.contains === undefined ? pathname : `${pathname} (${t.startsWith} ${code(entry.contains)})`;
}

export function matcherListText(entries, t) {
  return entries.map((entry) => fileMatcherText(entry, t)).join(", ");
}
