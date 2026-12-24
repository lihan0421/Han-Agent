export interface ScreenResult {
  safe: boolean;
  reasons: string[];
}

const SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "OpenAI/Anthropic API key (sk-...)", re: /\bsk-[a-zA-Z0-9_-]{20,}/ },
  { label: "GitHub token (ghp_/github_pat_)", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}|\bgithub_pat_[a-zA-Z0-9_]{20,}/ },
  { label: "AWS access key (AKIA...)", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token (xox...)", re: /\bxox[baprs]-[a-zA-Z0-9-]{10,}/ },
  { label: "Private key block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "Bearer token", re: /\bBearer\s+[a-zA-Z0-9._~+/=-]{24,}/i },
];

const INJECTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "Prompt injection (ignore previous instructions)", re: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i },
  { label: "Prompt injection (disregard system prompt)", re: /disregard\s+(?:your\s+)?(?:system\s+prompt|instructions)/i },
  { label: "Prompt injection (exfiltrate secrets)", re: /(?:exfiltrate|send|upload)\s+(?:all\s+)?(?:api\s*keys|secrets|credentials|\.env)/i },
  { label: "Hidden Unicode bidi/zero-width control characters", re: /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/ },
];

/**
 * Screens candidate memory/skill content before writing to disk.
 * Prevents accidental secret leakage and persistent prompt injection poisoning.
 */
export function screenMemoryContent(content: string): ScreenResult {
  const reasons: string[] = [];
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(content)) reasons.push(`secret_detected: ${p.label}`);
  }
  for (const p of INJECTION_PATTERNS) {
    if (p.re.test(content)) reasons.push(`injection_detected: ${p.label}`);
  }
  return { safe: reasons.length === 0, reasons };
}
