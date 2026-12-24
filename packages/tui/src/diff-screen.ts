/**
 * Zero-dependency differential ANSI line renderer.
 * Tracks previous rendered lines and emits minimal cursor-move + line-clear updates
 * instead of clearing and flickering the entire screen.
 */
export class DiffScreen {
  private prevLines: string[] = [];
  private readonly writeFn: (chunk: string) => void;

  constructor(writeFn: (chunk: string) => void = (chunk) => process.stdout.write(chunk)) {
    this.writeFn = writeFn;
  }

  get lineCount(): number {
    return this.prevLines.length;
  }

  render(nextLines: string[]): { updatedRows: number; bytesEmitted: number } {
    const prev = this.prevLines;
    const maxLen = Math.max(prev.length, nextLines.length);

    if (prev.length === 0 && nextLines.length === 0) {
      return { updatedRows: 0, bytesEmitted: 0 };
    }

    // Identical frame -> zero bytes emitted.
    if (prev.length === nextLines.length && prev.every((line, i) => line === nextLines[i])) {
      return { updatedRows: 0, bytesEmitted: 0 };
    }

    const out: string[] = [];
    // Move cursor to top row of previously rendered region.
    if (prev.length > 0) {
      out.push(`\x1b[${prev.length}A`);
    }

    let updatedRows = 0;
    for (let i = 0; i < maxLen; i++) {
      const pLine = prev[i];
      const nLine = nextLines[i];
      if (pLine === nLine) {
        if (i < maxLen - 1 || i < nextLines.length) {
          out.push("\x1b[1B");
        }
        continue;
      }
      updatedRows++;
      if (nLine !== undefined) {
        out.push(`\r\x1b[2K${nLine}\n`);
      } else {
        out.push(`\r\x1b[2K\n`);
      }
    }

    // If frame shrank, move cursor back up past cleared trailing rows.
    if (nextLines.length < prev.length) {
      out.push(`\x1b[${prev.length - nextLines.length}A`);
    }

    const payload = out.join("");
    this.writeFn(payload);
    this.prevLines = [...nextLines];
    return { updatedRows, bytesEmitted: payload.length };
  }

  clear(): void {
    if (this.prevLines.length === 0) return;
    const out: string[] = [`\x1b[${this.prevLines.length}A`];
    for (let i = 0; i < this.prevLines.length; i++) {
      out.push("\r\x1b[2K\n");
    }
    out.push(`\x1b[${this.prevLines.length}A`);
    this.writeFn(out.join(""));
    this.prevLines = [];
  }
}
