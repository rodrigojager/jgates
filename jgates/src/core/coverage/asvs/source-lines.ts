/** Lines as shown in source evidence. A final terminator does not start another line. */
export function splitSourceLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function countSourceLines(text: string): number {
  return splitSourceLines(text).length;
}
