import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DiffScreen } from "./diff-screen.js";
import { rankCompletions, type CompletionItem } from "./picker.js";
import { getTheme, type Theme } from "./theme.js";

export interface KeyInput {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface EditorAction {
  type: "none" | "submit" | "interrupt" | "eof";
  text?: string;
}

/**
 * Pure, unit-testable keystroke state machine for multiline editing, cursor navigation,
 * persistent history (Up/Down), and fuzzy Tab completion for `/` commands & `@file` paths.
 */
export class EditorState {
  buffer = "";
  cursor = 0;
  history: string[];
  historyIndex = -1;
  private draft = "";
  suggestions: CompletionItem[] = [];
  private readonly slashCommands: CompletionItem[];
  private readonly getFiles: () => string[];

  constructor(opts?: {
    history?: string[];
    slashCommands?: CompletionItem[];
    getFiles?: () => string[];
  }) {
    this.history = [...(opts?.history ?? [])];
    this.slashCommands = opts?.slashCommands ?? [];
    this.getFiles = opts?.getFiles ?? (() => []);
  }

  private replaceRange(start: number, end: number, text: string): void {
    this.buffer = this.buffer.slice(0, start) + text + this.buffer.slice(end);
    this.cursor = start + text.length;
  }

  private activeToken(): { kind: "slash" | "file" | null; start: number; query: string } {
    const before = this.buffer.slice(0, this.cursor);
    if (before.startsWith("/") && !before.includes(" ") && !before.includes("\n")) {
      return { kind: "slash", start: 0, query: before.slice(1) };
    }
    const atMatch = before.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      const q = atMatch[1] ?? "";
      return { kind: "file", start: this.cursor - q.length - 1, query: q };
    }
    return { kind: null, start: 0, query: "" };
  }

  private complete(): void {
    const token = this.activeToken();
    if (!token.kind) {
      this.suggestions = [];
      return;
    }
    const pool =
      token.kind === "slash"
        ? this.slashCommands
        : this.getFiles().map((f) => ({ value: `@${f}`, label: f }));
    const ranked = rankCompletions(token.query, pool, 6);
    this.suggestions = ranked;
    if (ranked.length > 0) {
      const chosen = ranked[0]!.value;
      const suffix = token.kind === "slash" ? "" : "";
      this.replaceRange(token.start, this.cursor, chosen + suffix);
    }
  }

  private refreshSuggestions(): void {
    const token = this.activeToken();
    if (!token.kind) {
      this.suggestions = [];
      return;
    }
    const pool =
      token.kind === "slash"
        ? this.slashCommands
        : this.getFiles().map((f) => ({ value: `@${f}`, label: f }));
    this.suggestions = rankCompletions(token.query, pool, 6);
  }

  handleKey(key: KeyInput): EditorAction {
    const name = key.name ?? "";
    const seq = key.sequence ?? "";

    // Ctrl+C -> soft interrupt
    if (key.ctrl && name === "c") {
      return { type: "interrupt" };
    }
    // Ctrl+D on empty buffer -> EOF
    if (key.ctrl && name === "d" && this.buffer.length === 0) {
      return { type: "eof" };
    }

    // Multiline newline: Alt/Meta+Enter or trailing backslash on Enter.
    if (name === "return" || name === "enter") {
      if (key.meta) {
        this.replaceRange(this.cursor, this.cursor, "\n");
        this.suggestions = [];
        return { type: "none" };
      }
      if (this.buffer.slice(0, this.cursor).endsWith("\\")) {
        this.replaceRange(this.cursor - 1, this.cursor, "\n");
        this.suggestions = [];
        return { type: "none" };
      }
      const submitted = this.buffer;
      if (submitted.trim()) {
        if (this.history[this.history.length - 1] !== submitted) {
          this.history.push(submitted);
          if (this.history.length > 200) this.history.shift();
        }
      }
      this.buffer = "";
      this.cursor = 0;
      this.historyIndex = -1;
      this.draft = "";
      this.suggestions = [];
      return { type: "submit", text: submitted };
    }

    if (name === "tab") {
      this.complete();
      return { type: "none" };
    }

    if (name === "left" || (key.ctrl && name === "b")) {
      this.cursor = Math.max(0, this.cursor - 1);
      return { type: "none" };
    }
    if (name === "right" || (key.ctrl && name === "f")) {
      this.cursor = Math.min(this.buffer.length, this.cursor + 1);
      return { type: "none" };
    }
    if (name === "home" || (key.ctrl && name === "a")) {
      this.cursor = 0;
      return { type: "none" };
    }
    if (name === "end" || (key.ctrl && name === "e")) {
      this.cursor = this.buffer.length;
      return { type: "none" };
    }
    if (key.ctrl && name === "u") {
      this.replaceRange(0, this.cursor, "");
      this.refreshSuggestions();
      return { type: "none" };
    }
    if (key.ctrl && name === "k") {
      this.buffer = this.buffer.slice(0, this.cursor);
      this.refreshSuggestions();
      return { type: "none" };
    }
    if (key.ctrl && name === "w") {
      const before = this.buffer.slice(0, this.cursor);
      const cut = before.replace(/\s*\S+\s*$/, "");
      this.replaceRange(cut.length, this.cursor, "");
      this.refreshSuggestions();
      return { type: "none" };
    }
    if (name === "backspace") {
      if (this.cursor > 0) this.replaceRange(this.cursor - 1, this.cursor, "");
      this.refreshSuggestions();
      return { type: "none" };
    }
    if (name === "delete") {
      if (this.cursor < this.buffer.length) {
        this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1);
      }
      this.refreshSuggestions();
      return { type: "none" };
    }
    if (name === "up") {
      if (this.history.length === 0) return { type: "none" };
      if (this.historyIndex === -1) {
        this.draft = this.buffer;
        this.historyIndex = this.history.length - 1;
      } else if (this.historyIndex > 0) {
        this.historyIndex--;
      }
      this.buffer = this.history[this.historyIndex] ?? "";
      this.cursor = this.buffer.length;
      return { type: "none" };
    }
    if (name === "down") {
      if (this.historyIndex === -1) return { type: "none" };
      if (this.historyIndex < this.history.length - 1) {
        this.historyIndex++;
        this.buffer = this.history[this.historyIndex] ?? "";
      } else {
        this.historyIndex = -1;
        this.buffer = this.draft;
      }
      this.cursor = this.buffer.length;
      return { type: "none" };
    }

    // Printable character insertion.
    if (seq && !key.ctrl && !key.meta && seq >= " ") {
      this.replaceRange(this.cursor, this.cursor, seq);
      this.refreshSuggestions();
    }
    return { type: "none" };
  }
}

export function loadHistory(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    return fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .slice(-200);
  } catch {
    return [];
  }
}

export function saveHistory(filePath: string, history: string[]): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${history.slice(-200).join("\n")}\n`, "utf8");
  } catch {
    // non-fatal
  }
}

export interface LineEditorOptions {
  prompt?: string;
  historyPath?: string;
  slashCommands?: CompletionItem[];
  getFiles?: () => string[];
  theme?: Theme;
  onLine: (line: string) => void;
  onInterrupt: () => void;
  onClose: () => void;
}

/**
 * Dual-mode interactive editor:
 *  - Raw TTY mode: cursor nav, multiline, persistent history, fuzzy Tab picker via DiffScreen
 *  - Non-TTY fallback: clean readline line loop for piped stdin & automated tests
 */
export class LineEditor {
  readonly state: EditorState;
  private readonly prompt: string;
  private readonly historyPath?: string;
  private theme: Theme;
  private readonly screen = new DiffScreen();
  private readonly onLine: (line: string) => void;
  private readonly onInterrupt: () => void;
  private readonly onClose: () => void;
  private rl: readline.Interface | null = null;
  private rawActive = false;
  private onKeypressHandler?: (str: string, key: KeyInput) => void;

  constructor(opts: LineEditorOptions) {
    this.prompt = opts.prompt ?? "han> ";
    this.historyPath = opts.historyPath;
    this.theme = opts.theme ?? getTheme("dark");
    this.onLine = opts.onLine;
    this.onInterrupt = opts.onInterrupt;
    this.onClose = opts.onClose;
    this.state = new EditorState({
      history: opts.historyPath ? loadHistory(opts.historyPath) : [],
      slashCommands: opts.slashCommands,
      getFiles: opts.getFiles,
    });
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  start(): void {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      this.rawActive = true;
      readline.emitKeypressEvents(process.stdin);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      this.onKeypressHandler = (_str, key) => {
        const action = this.state.handleKey(key ?? {});
        if (action.type === "interrupt") {
          this.onInterrupt();
          this.redraw();
          return;
        }
        if (action.type === "eof") {
          this.close();
          this.onClose();
          return;
        }
        if (action.type === "submit") {
          this.screen.clear();
          process.stdout.write(`${this.theme.bold(this.prompt)}${action.text ?? ""}\n`);
          if (this.historyPath) saveHistory(this.historyPath, this.state.history);
          this.onLine(action.text ?? "");
          return;
        }
        this.redraw();
      };
      process.stdin.on("keypress", this.onKeypressHandler);
      this.redraw();
    } else {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      this.rl = rl;
      rl.on("line", (line) => this.onLine(line));
      rl.on("close", () => this.onClose());
    }
  }

  redraw(): void {
    if (!this.rawActive) {
      process.stdout.write(this.theme.bold(this.prompt));
      return;
    }
    const bufLines = this.state.buffer.split("\n");
    const rendered: string[] = bufLines.map((l, i) =>
      i === 0 ? `${this.theme.bold(this.prompt)}${l}` : `${this.theme.dim("... ")} ${l}`
    );
    if (this.state.suggestions.length > 0) {
      const hints = this.state.suggestions
        .slice(0, 5)
        .map((s) => (s.description ? `${s.label} (${s.description})` : s.label))
        .join("  ");
      rendered.push(this.theme.dim(`  ↳ ${hints}`));
    }
    this.screen.render(rendered);
  }

  clearScreenView(): void {
    this.screen.clear();
  }

  close(): void {
    if (this.historyPath) saveHistory(this.historyPath, this.state.history);
    if (this.rawActive) {
      if (this.onKeypressHandler) process.stdin.off("keypress", this.onKeypressHandler);
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
      process.stdin.pause();
      this.rawActive = false;
    }
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }
}
