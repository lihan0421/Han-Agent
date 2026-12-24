#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, "dist-release");
const stageDir = path.join(outDir, "stage");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

// Copy compiled JS + declarations of all 4 packages into a single self-contained layout.
const packages = ["ai", "tui", "core", "memory", "mcp", "team", "bench", "cli"];
for (const pkg of packages) {
  const srcDist = path.join(rootDir, "packages", pkg, "dist");
  if (!fs.existsSync(srcDist)) {
    throw new Error(`Missing build output: ${srcDist}. Run 'npm run build' first.`);
  }
  const destDist = path.join(stageDir, "vendor", pkg);
  fs.cpSync(srcDist, destDist, { recursive: true });
}

// Rewrite internal "@han-agent/<pkg>" specifiers to relative imports so zero workspace symlinks are needed.
function rewriteImports(dir, pkgName) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteImports(full, pkgName);
    } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".d.ts"))) {
      let text = fs.readFileSync(full, "utf8");
      text = text.replace(/from\s+["']@han-agent\/(ai|tui|core|memory|mcp|team|bench|cli)["']/g, (_m, target) => {
        const rel = path
          .relative(path.dirname(full), path.join(stageDir, "vendor", target, "index.js"))
          .replaceAll(path.sep, "/");
        return `from "${rel.startsWith(".") ? rel : `./${rel}`}"`;
      });
      fs.writeFileSync(full, text, "utf8");
    }
  }
}

for (const pkg of packages) {
  rewriteImports(path.join(stageDir, "vendor", pkg), pkg);
}

// Ensure bin entry is executable.
const binPath = path.join(stageDir, "vendor", "cli", "bin.js");
fs.chmodSync(binPath, 0o755);

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const releasePkg = {
  name: "han-agent",
  version: rootPkg.version,
  description: rootPkg.description,
  type: "module",
  engines: rootPkg.engines,
  bin: {
    han: "./vendor/cli/bin.js",
  },
  exports: {
    ".": "./vendor/cli/index.js",
    "./tui": "./vendor/tui/index.js",
    "./core": "./vendor/core/index.js",
    "./ai": "./vendor/ai/index.js",
    "./memory": "./vendor/memory/index.js",
    "./mcp": "./vendor/mcp/index.js",
    "./team": "./vendor/team/index.js",
    "./bench": "./vendor/bench/index.js",
  },
  files: ["vendor", "README.md"],
};
fs.writeFileSync(path.join(stageDir, "package.json"), `${JSON.stringify(releasePkg, null, 2)}\n`, "utf8");
if (fs.existsSync(path.join(rootDir, "README.md"))) {
  fs.copyFileSync(path.join(rootDir, "README.md"), path.join(stageDir, "README.md"));
}

// Pack tarball using npm pack.
const tgzName = execFileSync("npm", ["pack", "--pack-destination", outDir], {
  cwd: stageDir,
  encoding: "utf8",
}).trim().split("\n").pop();

if (!tgzName) throw new Error("npm pack did not output tarball name");
const tgzPath = path.join(outDir, tgzName);

// Clean staging folder so only the tarball remains.
fs.rmSync(stageDir, { recursive: true, force: true });

// Smoke-verify running the packed tarball in a completely isolated temp directory.
const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), "han-verify-"));
try {
  execFileSync("tar", ["-xzf", tgzPath, "-C", verifyDir]);
  const packedBin = path.join(verifyDir, "package", "vendor", "cli", "bin.js");
  const ver = execFileSync(process.execPath, [packedBin, "--version"], { encoding: "utf8" }).trim();
  const doctorOut = execFileSync(process.execPath, [packedBin, "doctor"], {
    encoding: "utf8",
    env: { ...process.env, HAN_HOME: path.join(verifyDir, "han-home") },
  });
  const benchOut = execFileSync(process.execPath, [packedBin, "bench", "--mock"], {
    encoding: "utf8",
    env: { ...process.env, HAN_HOME: path.join(verifyDir, "han-home") },
  });
  console.log(`Release tarball verified: ${tgzPath}`);
  console.log(`  han --version => ${ver}`);
  console.log(`  han doctor    => OK (${doctorOut.trim().split("\n").length} checks)`);
  console.log(`  han bench     => ${benchOut.includes("8/8 (100%)") ? "8/8 (100%)" : "CHECK OUTPUT"}`);
} finally {
  fs.rmSync(verifyDir, { recursive: true, force: true });
}
