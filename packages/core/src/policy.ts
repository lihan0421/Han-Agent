import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getHanHome } from "./log.js";

export type PermissionMode = "read-only" | "ask-on-write" | "auto-workspace";
export type PolicyAction = "allow" | "ask" | "deny";

export interface ExecPolicyRule {
  pattern: string;
  action: PolicyAction;
  reason?: string;
}

export interface PolicyFile {
  mode?: PermissionMode;
  execRules?: ExecPolicyRule[];
  allowEnvVars?: string[];
  protectedPaths?: string[];
}

export interface PermissionRequest {
  toolName: string;
  action: "read" | "write" | "exec" | "meta";
  targetPath?: string;
  command?: string;
  diffPreview?: string;
  reason?: string;
}

export interface PermissionDecision {
  allowed: boolean;
  requiresApproval: boolean;
  source: "hard-guard" | "execpolicy" | "mode" | "approval";
  reason: string;
}

export type ApprovalDecision = "allow-once" | "allow-session" | "deny";
export type ApprovalCallback = (req: PermissionRequest & { reason: string }) => Promise<boolean | ApprovalDecision>;

export function approvalKeyForRequest(req: PermissionRequest): string {
  if (req.action === "exec" && req.command) {
    // Allow session approval by normalized first token/subcommand prefix.
    const tokens = req.command.trim().split(/\s+/);
    const prefix = tokens[0] === "git" || tokens[0] === "npm" || tokens[0] === "node"
      ? tokens.slice(0, 2).join(" ")
      : tokens[0] ?? req.command.trim();
    return `exec:${prefix}`;
  }
  if (req.action === "write") return `write:${req.toolName}`;
  return `${req.action}:${req.toolName}`;
}

export const DEFAULT_EXEC_RULES: ExecPolicyRule[] = [
  // Catastrophic / irreversible commands -> deny outright.
  { pattern: "\\brm\\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\\s+(/|~|\\$HOME)(\\s|$)", action: "deny", reason: "Refusing recursive delete of root or home directory" },
  { pattern: "\\b(curl|wget)\\b[^|]*\\|\\s*(sh|bash|zsh)\\b", action: "deny", reason: "Refusing piped remote script execution" },
  { pattern: "\\bsudo\\b", action: "ask", reason: "Privileged command requires confirmation" },
  { pattern: "\\bgit\\s+push\\b.*(--force|-f)\\b", action: "ask", reason: "Force push requires confirmation" },
  { pattern: "\\bgit\\s+reset\\s+--hard\\b", action: "ask", reason: "Hard reset discards uncommitted work" },
  { pattern: "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*\\b", action: "ask", reason: "Recursive delete requires confirmation" },
  { pattern: "\\bchmod\\s+777\\b", action: "ask", reason: "Overly permissive chmod requires confirmation" },
  // Safe read-only / local inspection commands -> allow in ask-on-write and auto-workspace.
  { pattern: "^(ls|pwd|whoami|date|uname|wc|head|tail|cat|echo|which|env|printenv)(\\s|$)", action: "allow" },
  { pattern: "^git\\s+(status|diff|log|show|branch|rev-parse)(\\s|$)", action: "allow" },
  { pattern: "^(rg|grep|find)\\b", action: "allow" },
  { pattern: "^(node|npm|npx|python3|pytest|cargo|go)\\s+(--version|-v|test|check|build)\\b", action: "allow" },
];

export function loadPolicyFile(hanHome = getHanHome()): PolicyFile {
  const filePath = path.join(hanHome, "policy.json");
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as PolicyFile;
  } catch {
    return {};
  }
}

function realResolve(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk up until an existing ancestor is found to catch symlink escapes on new files.
    let current = abs;
    const parts: string[] = [];
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return abs;
      parts.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = fs.realpathSync(current);
        return path.join(realParent, ...parts);
      } catch {
        // continue walking up
      }
    }
  }
}

export function isInsideDir(candidate: string, baseDir: string): boolean {
  const resolvedCandidate = realResolve(candidate);
  const resolvedBase = realResolve(baseDir);
  if (resolvedCandidate === resolvedBase) return true;
  const withSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  return resolvedCandidate.startsWith(withSep);
}

/**
 * Chain-of-responsibility permission gate:
 *  Layer 1: Hard-protected sensitive paths (.env*, .git/hooks/**, ~/.ssh/**, ~/.aws/**, outside workspace)
 *  Layer 2: Declarative execpolicy (allow / ask / deny)
 *  Layer 3: Session permission mode (read-only / ask-on-write / auto-workspace)
 */
export class PermissionGate {
  mode: PermissionMode;
  readonly workspaceRoot: string;
  private readonly rules: Array<{ re: RegExp; action: PolicyAction; reason?: string }>;
  private readonly extraProtected: string[];
  private readonly approve?: ApprovalCallback;
  private readonly sessionApprovals = new Set<string>();

  constructor(opts: {
    workspaceRoot: string;
    mode?: PermissionMode;
    execRules?: ExecPolicyRule[];
    protectedPaths?: string[];
    approve?: ApprovalCallback;
  }) {
    this.workspaceRoot = path.resolve(opts.workspaceRoot);
    this.mode = opts.mode ?? "ask-on-write";
    this.approve = opts.approve;
    this.extraProtected = opts.protectedPaths ?? [];
    const combinedRules = [...(opts.execRules ?? []), ...DEFAULT_EXEC_RULES];
    this.rules = combinedRules.map((r) => ({
      re: new RegExp(r.pattern, "i"),
      action: r.action,
      reason: r.reason,
    }));
  }

  private checkSensitivePath(targetPath: string, action: "read" | "write"): string | null {
    const abs = path.resolve(this.workspaceRoot, targetPath);
    const resolved = realResolve(abs);
    const home = os.homedir();
    const posix = resolved.replaceAll(path.sep, "/");
    const base = path.basename(resolved);

    // Block ~/.ssh and ~/.aws regardless of mode.
    const sshDir = path.join(home, ".ssh").replaceAll(path.sep, "/");
    const awsDir = path.join(home, ".aws").replaceAll(path.sep, "/");
    if (posix === sshDir || posix.startsWith(`${sshDir}/`)) {
      return `Protected path (${targetPath}): access to ~/.ssh is blocked by hard-guard`;
    }
    if (posix === awsDir || posix.startsWith(`${awsDir}/`)) {
      return `Protected path (${targetPath}): access to ~/.aws is blocked by hard-guard`;
    }

    // Block .git/hooks writes (or reads).
    if (posix.includes("/.git/hooks/") || posix.endsWith("/.git/hooks")) {
      return `Protected path (${targetPath}): .git/hooks is protected by hard-guard`;
    }

    // Block .env / .env.* (except .env.example / .env.sample / .env.template).
    if (
      (base === ".env" || base.startsWith(".env.")) &&
      !base.endsWith(".example") &&
      !base.endsWith(".sample") &&
      !base.endsWith(".template")
    ) {
      return `Protected path (${targetPath}): secret env file is guarded`;
    }

    for (const pat of this.extraProtected) {
      if (posix.includes(pat)) {
        return `Protected path (${targetPath}): matches configured protectedPaths rule "${pat}"`;
      }
    }

    // Workspace boundary enforcement for writes (and symlink escapes).
    if (action === "write" && !isInsideDir(abs, this.workspaceRoot)) {
      return `Path escapes workspace root (${this.workspaceRoot}): ${targetPath}`;
    }

    return null;
  }

  evaluate(req: PermissionRequest): PermissionDecision {
    // Layer 1: Hard-guard on paths.
    if (req.targetPath && (req.action === "read" || req.action === "write")) {
      const hit = this.checkSensitivePath(req.targetPath, req.action);
      if (hit) {
        return {
          allowed: false,
          requiresApproval: false,
          source: "hard-guard",
          reason: hit,
        };
      }
    }

    // Meta / read actions inside allowed scope.
    if (req.action === "meta" || req.action === "read") {
      return {
        allowed: true,
        requiresApproval: false,
        source: "mode",
        reason: "Read/meta operation permitted",
      };
    }

    // Mode: read-only blocks all writes and exec.
    if (this.mode === "read-only") {
      return {
        allowed: false,
        requiresApproval: false,
        source: "mode",
        reason: `Blocked by read-only mode (${req.toolName})`,
      };
    }

    // Layer 2: Declarative execpolicy for shell commands.
    if (req.action === "exec" && req.command) {
      const cmd = req.command.trim();
      for (const rule of this.rules) {
        if (rule.re.test(cmd)) {
          if (rule.action === "deny") {
            return {
              allowed: false,
              requiresApproval: false,
              source: "execpolicy",
              reason: rule.reason ?? `Command denied by execpolicy: ${cmd}`,
            };
          }
          if (rule.action === "ask") {
            return {
              allowed: false,
              requiresApproval: true,
              source: "execpolicy",
              reason: rule.reason ?? `Command requires approval: ${cmd}`,
            };
          }
          if (rule.action === "allow") {
            return {
              allowed: true,
              requiresApproval: false,
              source: "execpolicy",
              reason: rule.reason ?? "Command allowed by execpolicy",
            };
          }
        }
      }
    }

    // Layer 3: Permission mode.
    if (this.mode === "auto-workspace") {
      return {
        allowed: true,
        requiresApproval: false,
        source: "mode",
        reason: "Allowed by auto-workspace mode",
      };
    }

    // Default: ask-on-write
    return {
      allowed: false,
      requiresApproval: true,
      source: "mode",
      reason: req.reason ?? `${req.toolName} requires confirmation in ask-on-write mode`,
    };
  }

  allowForSession(key: string): void {
    this.sessionApprovals.add(key);
  }

  clearSessionApprovals(): void {
    this.sessionApprovals.clear();
  }

  getSessionApprovals(): string[] {
    return [...this.sessionApprovals].sort();
  }

  async check(req: PermissionRequest): Promise<{ allowed: boolean; reason: string }> {
    const decision = this.evaluate(req);
    if (decision.allowed) return { allowed: true, reason: decision.reason };
    // NEVER allow session approvals to override hard-guards or explicit execpolicy deny rules.
    if (!decision.requiresApproval) return { allowed: false, reason: decision.reason };

    const key = approvalKeyForRequest(req);
    if (this.sessionApprovals.has(key)) {
      return { allowed: true, reason: `Allowed for session (${key})` };
    }

    if (!this.approve) {
      return {
        allowed: false,
        reason: `${decision.reason} (no interactive approval handler available)`,
      };
    }
    const rawResp = await this.approve({ ...req, reason: decision.reason });
    if (rawResp === "allow-session") {
      this.sessionApprovals.add(key);
      return { allowed: true, reason: `Approved for session (${key})` };
    }
    const approved = rawResp === true || rawResp === "allow-once";
    return {
      allowed: approved,
      reason: approved ? "Approved by user" : `Denied by user: ${decision.reason}`,
    };
  }
}
