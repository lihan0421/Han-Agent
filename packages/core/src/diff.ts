/**
 * Pure-TS compact unified diff generator for edit approvals and tool outputs.
 */
export function createUnifiedDiff(
  filePath: string,
  oldText: string,
  newText: string,
  contextLines = 3
): string {
  if (oldText === newText) return "";

  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");

  // Trim common prefix and suffix to keep diffs fast and focused.
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldSuffix = oldLines.length;
  let newSuffix = newLines.length;
  while (
    oldSuffix > prefix &&
    newSuffix > prefix &&
    oldLines[oldSuffix - 1] === newLines[newSuffix - 1]
  ) {
    oldSuffix--;
    newSuffix--;
  }

  const startOld = Math.max(0, prefix - contextLines);
  const startNew = Math.max(0, prefix - contextLines);
  const endOld = Math.min(oldLines.length, oldSuffix + contextLines);
  const endNew = Math.min(newLines.length, newSuffix + contextLines);

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${startOld + 1},${endOld - startOld} +${startNew + 1},${endNew - startNew} @@`,
  ];

  for (let i = startOld; i < prefix; i++) {
    out.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < oldSuffix; i++) {
    out.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < newSuffix; i++) {
    out.push(`+${newLines[i]}`);
  }
  for (let i = oldSuffix; i < endOld; i++) {
    out.push(` ${oldLines[i]}`);
  }

  return out.join("\n");
}
