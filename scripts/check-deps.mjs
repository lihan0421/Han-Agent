#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Strict single-direction DAG rules. */
const ALLOWED_WORKSPACE_DEPS = {
  "@han-agent/ai": [],
  "@han-agent/tui": [],
  "@han-agent/core": ["@han-agent/ai"],
  "@han-agent/memory": ["@han-agent/ai", "@han-agent/core"],
  "@han-agent/mcp": ["@han-agent/core"],
  "@han-agent/team": ["@han-agent/ai", "@han-agent/core"],
  "@han-agent/bench": ["@han-agent/ai", "@han-agent/core", "@han-agent/memory"],
  "@han-agent/cli": [
    "@han-agent/ai",
    "@han-agent/tui",
    "@han-agent/core",
    "@han-agent/memory",
    "@han-agent/mcp",
    "@han-agent/team",
    "@han-agent/bench",
  ],
};

const errors = [];
const packagesDir = path.join(rootDir, "packages");
const entries = fs.readdirSync(packagesDir, { withFileTypes: true }).filter((d) => d.isDirectory());

const seenPackages = new Set();

function collectTsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (item.isFile() && item.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;

for (const entry of entries) {
  const pkgDir = path.join(packagesDir, entry.name);
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    errors.push(`Missing package.json in ${pkgDir}`);
    continue;
  }
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const name = pkg.name;
  seenPackages.add(name);

  if (!(name in ALLOWED_WORKSPACE_DEPS)) {
    errors.push(`Unknown workspace package: ${name}`);
    continue;
  }
  const allowed = new Set(ALLOWED_WORKSPACE_DEPS[name]);

  // Zero external runtime dependencies allowed.
  const deps = pkg.dependencies ?? {};
  for (const depName of Object.keys(deps)) {
    if (!depName.startsWith("@han-agent/")) {
      errors.push(`[${name}] Forbidden external runtime dependency: ${depName}`);
    } else if (!allowed.has(depName)) {
      errors.push(`[${name}] DAG violation in package.json: ${name} cannot depend on ${depName}`);
    }
  }

  // Scan source imports for DAG violations and external package imports.
  const srcDir = path.join(pkgDir, "src");
  for (const file of collectTsFiles(srcDir)) {
    const rel = path.relative(rootDir, file);
    const content = fs.readFileSync(file, "utf8");
    // Strip block and line comments naively to avoid false positives.
    const stripped = content
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|\s)\/\/.*$/gm, "$1");
    let m;
    while ((m = IMPORT_RE.exec(stripped)) !== null) {
      const spec = m[1];
      if (!spec) continue;
      if (spec.startsWith(".") || spec.startsWith("node:")) continue;
      if (spec.startsWith("@han-agent/")) {
        const pkgPart = spec.split("/").slice(0, 2).join("/");
        if (!allowed.has(pkgPart)) {
          errors.push(`[${name}] DAG violation in ${rel}: imports ${spec}`);
        }
      } else {
        errors.push(`[${name}] Forbidden external runtime import in ${rel}: ${spec}`);
      }
    }
  }
}

for (const expected of Object.keys(ALLOWED_WORKSPACE_DEPS)) {
  if (!seenPackages.has(expected)) {
    errors.push(`Expected workspace package missing: ${expected}`);
  }
}

if (errors.length > 0) {
  console.error("Dependency check FAILED:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `Dependency check PASSED: ${seenPackages.size} packages, strict single-direction DAG, 0 external runtime dependencies.`
);
