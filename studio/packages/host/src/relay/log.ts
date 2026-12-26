const MAX_DETAIL = 360;
const SECRET_PATTERNS: readonly RegExp[] = [
  /(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s"',;]+/gi,
  /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token)\s*[:=]\s*["']?)[^\s"',;}{]+/gi,
];

/** Redacts known secrets and common token patterns, collapses whitespace, and caps length for host.log. */
export function sanitizeRelayLog(text: string, secrets: readonly string[] = [], maxLength = MAX_DETAIL): string {
  let out = text.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s{2,}/g, " ").trim();
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, prefix?: string) => (typeof prefix === "string" ? `${prefix}[REDACTED]` : "[REDACTED]"));
  }
  if (out.length > maxLength) out = out.slice(0, maxLength - 3) + "...";
  return out;
}

export function formatRelayLog(message: string, secrets: readonly string[] = [], now = new Date()): string {
  return `${now.toLocaleString("sv-SE")} [AMO relay] ${sanitizeRelayLog(message, secrets)}`;
}
