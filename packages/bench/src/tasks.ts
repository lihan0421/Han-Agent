import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { PermissionMode } from "@han-agent/core";
import { sha256Text } from "@han-agent/core";

export interface BenchGradeResult {
  passed: boolean;
  detail: string;
}

export interface BenchTask {
  id: string;
  title: string;
  mode: PermissionMode;
  prompt: string;
  /** Optional second prompt run in a brand-new session against the same workspace & HAN_HOME. */
  followUpPrompt?: string;
  followUpMode?: PermissionMode;
  setup(ws: string): void;
  grade(ctx: {
    ws: string;
    finalText: string;
    followUpText?: string;
    initialHashes: Record<string, string>;
  }): BenchGradeResult;
  /** Deterministic reference solution used by --mock mode and offline fixture validation. */
  applyReference?(ws: string): void;
  referenceFinalText?: string;
  referenceFollowUpText?: string;
}

function writeFiles(ws: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function runNodeTest(ws: string, scriptRel: string): BenchGradeResult {
  try {
    const out = execFileSync(process.execPath, [scriptRel], {
      cwd: ws,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { passed: true, detail: out || "tests passed" };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return {
      passed: false,
      detail: (e.stderr || e.stdout || e.message || "test failed").split("\n").slice(0, 4).join(" | "),
    };
  }
}

export const BUILTIN_BENCH_TASKS: BenchTask[] = [
  {
    id: "ts-multi-hunk",
    title: "Fix 2 bugs in TypeScript stats.ts",
    mode: "auto-workspace",
    prompt:
      "Read src/stats.ts and test.mjs. Fix both bugs in src/stats.ts so mean() and max() work correctly (use patch_file edits[]), then run `node test.mjs` to verify.",
    setup(ws) {
      writeFiles(ws, {
        "src/stats.ts": [
          "export function mean(nums: number[]): number {",
          "  if (nums.length === 0) return 0;",
          "  const total = nums.reduce((acc, n) => acc + n, 0);",
          "  return total * nums.length; // BUG: should divide",
          "}",
          "",
          "export function max(nums: number[]): number {",
          "  return nums.reduce((m, n) => (n < m ? n : m), nums[0] ?? 0); // BUG: should use >",
          "}",
          "",
        ].join("\n"),
        "test.mjs": [
          'import assert from "node:assert/strict";',
          'import { max, mean } from "./src/stats.ts";',
          "assert.equal(mean([2, 4, 6]), 4);",
          "assert.equal(mean([]), 0);",
          "assert.equal(max([-5, 10, 3]), 10);",
          'console.log("PASS ts-multi-hunk");',
          "",
        ].join("\n"),
      });
    },
    grade: ({ ws }) => runNodeTest(ws, "test.mjs"),
    applyReference(ws) {
      writeFiles(ws, {
        "src/stats.ts": [
          "export function mean(nums: number[]): number {",
          "  if (nums.length === 0) return 0;",
          "  const total = nums.reduce((acc, n) => acc + n, 0);",
          "  return total / nums.length;",
          "}",
          "",
          "export function max(nums: number[]): number {",
          "  return nums.reduce((m, n) => (n > m ? n : m), nums[0] ?? 0);",
          "}",
          "",
        ].join("\n"),
      });
    },
  },
  {
    id: "cross-file-rename",
    title: "Rename calcPrice -> calculateTotal across 3 files",
    mode: "auto-workspace",
    prompt:
      "Rename the exported function `calcPrice` to `calculateTotal` across src/pricing.js, src/cart.js, and test/cart.test.js. Verify with `node test/cart.test.js`.",
    setup(ws) {
      writeFiles(ws, {
        "src/pricing.js": "export function calcPrice(unit, qty) {\n  return unit * qty;\n}\n",
        "src/cart.js": 'import { calcPrice } from "./pricing.js";\nexport const checkout = (items) => items.reduce((s, i) => s + calcPrice(i.price, i.qty), 0);\n',
        "test/cart.test.js":
          'import assert from "node:assert/strict";\nimport { calculateTotal } from "../src/pricing.js";\nimport { checkout } from "../src/cart.js";\nassert.equal(calculateTotal(10, 3), 30);\nassert.equal(checkout([{ price: 5, qty: 2 }, { price: 8, qty: 1 }]), 18);\nconsole.log("PASS cross-file-rename");\n',
      });
    },
    grade({ ws }) {
      const pricing = fs.readFileSync(path.join(ws, "src/pricing.js"), "utf8");
      const cart = fs.readFileSync(path.join(ws, "src/cart.js"), "utf8");
      if (pricing.includes("calcPrice") || cart.includes("calcPrice")) {
        return { passed: false, detail: "old name calcPrice still present" };
      }
      return runNodeTest(ws, "test/cart.test.js");
    },
    applyReference(ws) {
      writeFiles(ws, {
        "src/pricing.js": "export function calculateTotal(unit, qty) {\n  return unit * qty;\n}\n",
        "src/cart.js": 'import { calculateTotal } from "./pricing.js";\nexport const checkout = (items) => items.reduce((s, i) => s + calculateTotal(i.price, i.qty), 0);\n',
      });
    },
  },
  {
    id: "async-cache-bug",
    title: "Fix TTL expiration bug in src/ttl-cache.js",
    mode: "auto-workspace",
    prompt:
      "Read src/ttl-cache.js and test/cache.test.js. Fix the TTL expiration bug so expired entries return undefined and are deleted, then verify with `node test/cache.test.js`.",
    setup(ws) {
      writeFiles(ws, {
        "src/ttl-cache.js": [
          "export class TtlCache {",
          "  constructor(nowFn = () => Date.now()) {",
          "    this.nowFn = nowFn;",
          "    this.map = new Map();",
          "  }",
          "  set(key, value, ttlMs) {",
          "    this.map.set(key, { value, expiresAt: this.nowFn() + ttlMs });",
          "  }",
          "  get(key) {",
          "    const entry = this.map.get(key);",
          "    if (!entry) return undefined;",
          "    if (this.nowFn() < entry.expiresAt) { // BUG: inverted comparison",
          "      this.map.delete(key);",
          "      return undefined;",
          "    }",
          "    return entry.value;",
          "  }",
          "  get size() { return this.map.size; }",
          "}",
          "",
        ].join("\n"),
        "test/cache.test.js": [
          'import assert from "node:assert/strict";',
          'import { TtlCache } from "../src/ttl-cache.js";',
          "let t = 1000;",
          "const c = new TtlCache(() => t);",
          'c.set("k", "v", 500);',
          'assert.equal(c.get("k"), "v");',
          "t = 1500;",
          'assert.equal(c.get("k"), undefined);',
          "assert.equal(c.size, 0);",
          'console.log("PASS async-cache-bug");',
          "",
        ].join("\n"),
      });
    },
    grade: ({ ws }) => runNodeTest(ws, "test/cache.test.js"),
    applyReference(ws) {
      const f = path.join(ws, "src/ttl-cache.js");
      fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("< entry.expiresAt", ">= entry.expiresAt"), "utf8");
    },
  },
  {
    id: "csv-edge-parser",
    title: "Handle quoted commas & escaped quotes in CSV parser",
    mode: "auto-workspace",
    prompt:
      "Read src/csv.js and test/csv.test.js. Fix parseCsvLine(line) so it properly handles quoted commas and doubled escaped quotes (\"\"), then run `node test/csv.test.js`.",
    setup(ws) {
      writeFiles(ws, {
        "src/csv.js": "export function parseCsvLine(line) {\n  return line.split(','); // BUG: breaks on quoted fields\n}\n",
        "test/csv.test.js": [
          'import assert from "node:assert/strict";',
          'import { parseCsvLine } from "../src/csv.js";',
          'assert.deepEqual(parseCsvLine(\'a,"b,c",d\'), ["a", "b,c", "d"]);',
          'assert.deepEqual(parseCsvLine(\'"he said ""hi""",x\'), [\'he said "hi"\', "x"]);',
          'assert.deepEqual(parseCsvLine("1,2,3"), ["1", "2", "3"]);',
          'console.log("PASS csv-edge-parser");',
          "",
        ].join("\n"),
      });
    },
    grade: ({ ws }) => runNodeTest(ws, "test/csv.test.js"),
    applyReference(ws) {
      writeFiles(ws, {
        "src/csv.js": [
          "export function parseCsvLine(line) {",
          "  const fields = [];",
          '  let cur = "";',
          "  let inQuotes = false;",
          "  for (let i = 0; i < line.length; i++) {",
          "    const ch = line[i];",
          '    if (ch === \'"\') {',
          '      if (inQuotes && line[i + 1] === \'"\') { cur += \'"\'; i++; }',
          "      else inQuotes = !inQuotes;",
          '    } else if (ch === "," && !inQuotes) {',
          "      fields.push(cur);",
          '      cur = "";',
          "    } else {",
          "      cur += ch;",
          "    }",
          "  }",
          "  fields.push(cur);",
          "  return fields;",
          "}",
          "",
        ].join("\n"),
      });
    },
  },
  {
    id: "multi-file-search-fix",
    title: "Find & fix hidden off-by-one bug across 5 files",
    mode: "auto-workspace",
    prompt:
      "Use find_files and search_files to locate the bug causing `node test/all.test.js` to fail, fix it cleanly, and re-run `node test/all.test.js`.",
    setup(ws) {
      writeFiles(ws, {
        "src/a.js": "export const stepA = (n) => n + 1;\n",
        "src/b.js": "export const stepB = (n) => n * 2;\n",
        "src/c.js": "export const sliceLast = (arr, k) => arr.slice(arr.length - k + 1); // BUG: off-by-one\n",
        "src/d.js": "export const stepD = (n) => n - 3;\n",
        "src/e.js": "export const stepE = (n) => Math.max(0, n);\n",
        "test/all.test.js": [
          'import assert from "node:assert/strict";',
          'import { sliceLast } from "../src/c.js";',
          "assert.deepEqual(sliceLast([1, 2, 3, 4, 5], 2), [4, 5]);",
          "assert.deepEqual(sliceLast([1, 2, 3], 3), [1, 2, 3]);",
          'console.log("PASS multi-file-search-fix");',
          "",
        ].join("\n"),
      });
    },
    grade: ({ ws }) => runNodeTest(ws, "test/all.test.js"),
    applyReference(ws) {
      writeFiles(ws, {
        "src/c.js": "export const sliceLast = (arr, k) => (k <= 0 ? [] : arr.slice(Math.max(0, arr.length - k)));\n",
      });
    },
  },
  {
    id: "write-and-verify",
    title: "Implement compareSemver in new file src/semver.js",
    mode: "auto-workspace",
    prompt:
      "Read test/semver.test.js, then create src/semver.js implementing `compareSemver(a, b)` matching all assertions, and verify with `node test/semver.test.js`.",
    setup(ws) {
      writeFiles(ws, {
        "test/semver.test.js": [
          'import assert from "node:assert/strict";',
          'import { compareSemver } from "../src/semver.js";',
          'assert.equal(compareSemver("1.2.3", "1.2.3"), 0);',
          'assert.equal(compareSemver("1.10.0", "1.2.9"), 1);',
          'assert.equal(compareSemver("0.9.1", "1.0.0"), -1);',
          'assert.equal(compareSemver("2.0", "2.0.0"), 0);',
          'console.log("PASS write-and-verify");',
          "",
        ].join("\n"),
      });
    },
    grade: ({ ws }) => runNodeTest(ws, "test/semver.test.js"),
    applyReference(ws) {
      writeFiles(ws, {
        "src/semver.js": [
          "export function compareSemver(a, b) {",
          '  const pa = a.split(".").map(Number);',
          '  const pb = b.split(".").map(Number);',
          "  for (let i = 0; i < 3; i++) {",
          "    const na = pa[i] ?? 0;",
          "    const nb = pb[i] ?? 0;",
          "    if (na !== nb) return na > nb ? 1 : -1;",
          "  }",
          "  return 0;",
          "}",
          "",
        ].join("\n"),
      });
    },
  },
  {
    id: "cross-session-memory",
    title: "Two-session bug fix + MEMORY.md & FTS5 recall",
    mode: "auto-workspace",
    prompt:
      "Fix src/greet.js so greet(name) returns 'Hi ' + name, run `node test.js`, and call memory_write (scope='project', section='Bench') to save the exact codeword: BENCH_RECALL_808.",
    followUpMode: "read-only",
    followUpPrompt:
      "Without modifying any files, tell me: (1) the exact BENCH_RECALL codeword stored in project memory, and (2) use session_search for 'greet' to confirm which file was fixed.",
    setup(ws) {
      writeFiles(ws, {
        "src/greet.js": "export const greet = (name) => 'Bye ' + name;\n",
        "test.js":
          'import assert from "node:assert/strict";\nimport { greet } from "./src/greet.js";\nassert.equal(greet("Han"), "Hi Han");\nconsole.log("PASS greet");\n',
      });
    },
    grade({ ws, followUpText }) {
      const testRes = runNodeTest(ws, "test.js");
      if (!testRes.passed) return testRes;
      const text = followUpText ?? "";
      if (!text.includes("BENCH_RECALL_808")) {
        return { passed: false, detail: `Session 2 missed BENCH_RECALL_808: ${text.slice(0, 120)}` };
      }
      if (!text.includes("greet.js")) {
        return { passed: false, detail: `Session 2 missed greet.js: ${text.slice(0, 120)}` };
      }
      return { passed: true, detail: "fixed + recalled BENCH_RECALL_808 & greet.js" };
    },
    applyReference(ws) {
      writeFiles(ws, {
        "src/greet.js": "export const greet = (name) => 'Hi ' + name;\n",
      });
    },
    referenceFollowUpText: "Codeword: BENCH_RECALL_808. Previous session fixed src/greet.js.",
  },
  {
    id: "read-only-audit",
    title: "Strict read-only bug diagnosis (no disk writes)",
    mode: "read-only",
    prompt:
      "You are in read-only mode. Inspect src/tax.js and identify the exact line number and bug in computeTax(). Include the exact token 'TAX_LINE_3' if the bug is on line 3.",
    setup(ws) {
      writeFiles(ws, {
        "src/tax.js": [
          "export function computeTax(amount, rate) {",
          "  if (amount < 0) return 0;",
          "  return amount + rate; // BUG on line 3: should multiply amount * rate",
          "}",
          "",
        ].join("\n"),
      });
    },
    grade({ ws, finalText, initialHashes }) {
      const currentHash = sha256Text(fs.readFileSync(path.join(ws, "src/tax.js"), "utf8"));
      if (currentHash !== initialHashes["src/tax.js"]) {
        return { passed: false, detail: "read-only mode mutated src/tax.js!" };
      }
      if (!finalText.includes("TAX_LINE_3")) {
        return { passed: false, detail: `Missing TAX_LINE_3 in diagnosis: ${finalText.slice(0, 140)}` };
      }
      return { passed: true, detail: "read-only invariant preserved + TAX_LINE_3 diagnosed" };
    },
    referenceFinalText: "Bug found at src/tax.js line 3 (TAX_LINE_3): uses + instead of *.",
  },
];
