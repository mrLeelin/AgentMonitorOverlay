// Chat redaction deliberately rejects even references to credentials. A Git
// manifest contains no source text, so review concrete values independently.
const placeholder=/^(?:sk-(?:old|new|test|fake)|(?:sk-ant-[a-z]{3}\d{2}-)?local-(?:test|first|second)|<[\w.-]+>|\*{3,}|x{4,}|changeme|redacted|placeholder|(?:your|replace|not|fake|mock|dummy|test|fixture|sample|example|e2e|private[-_]test|private[-_]sample)(?:[-_](?:api|access|host|mcp|local|service|server|channel|key|secret|token|value|test|example|only|fixture|placeholder|password|here|me|a|real|invalid)){0,6}|[a-z]{1,12}[-_]fixture)$/i;
const provider=/(?:^|[^a-z0-9])((?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|glpat-)[\w-]{12,}|npm_[a-z0-9]{32,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{8,})/gi;
const field=/(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|password|passwd|pwd|token|secret(?:[_-]?key)?|authorization|connectionstring|private[_-]?key|credential|密码|密钥|令牌)["']?\s*[:=](?![=>])\s*(?:"([^",\r\n][^"\r\n]*)"|'([^'\r\n]+)'|`([^`\r\n]+)`|([^\s"',;{}()[\]<>`]+))/gi;

function literal(value:string) {
  const raw=value.replace(/^(?:Basic|Bearer)\s+/i,"").trim();
  return raw.length>=4 && !/^(?:Bearer|Basic)$/i.test(raw) && !placeholder.test(raw) && !/^(?:\$\{[\w.]+\}|\$[\w.]+|%[\w]+%)$/.test(raw);
}

export function commitNeedsReview(content:string) {
  const text=content.replaceAll("\0","").replaceAll("\\\"","\"");
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(text)) return true;
  for (const [,value] of text.matchAll(provider)) {
    if (!placeholder.test(value!) && !placeholder.test(value!.replace(/^[^_-]+[-_]/,""))) return true;
  }
  for (const [,value] of text.matchAll(/\b(?:Bearer|Basic)\s+([\w./+=-]{6,})/gi)) {
    if (literal(value!)) return true;
  }
  for (const [,password] of text.matchAll(/:\/\/[^\s/:@]+:([^\s/@]+)@/g)) {
    if (literal(password!)) return true;
  }
  for (const match of text.matchAll(field)) {
    const [,double,single,template,bare]=match;
    if (bare) {
      const before=text.slice(Math.max(0,match.index-80),match.index);
      const after=text.slice(match.index+match[0].length,match.index+80);
      if (bare.endsWith("$") && after.startsWith("{") && placeholder.test(bare.slice(0,-2))) continue;
      if (/^['’]s\s/.test(after) && before.endsWith('"')) continue;
      // A type, property reference or call is not the value it will return.
      if (/^(?:TOKEN|API_KEY|PASSWORD|SECRET)$/.test(bare) || /^(?:string|number|boolean|unknown|undefined|null|true|false|any|never|Bearer|Basic)(?:\||$)/i.test(bare) ||
          /^(?:[a-z_$][\w$]*[?!]?\.)+[a-z_$][\w$]*$/i.test(bare) ||
          /^[a-z_$][\w$]*$/i.test(bare) && (/^\s*(?:\(|&&|\|\||\?\?)/.test(after) ||
            /\b(?:let|const|var)\s+[\w$]*$/.test(before) && !/\d/.test(bare) ||
            /:\s*[\w$]+$/.test(match[0]) && !/\d/.test(bare) && /(?:[,{]\s*[\w$]*|["'])$/.test(before) && /^\s*[,};]/.test(after))) continue;
    }
    // In an environment header mapping the string names the variable, not its contents.
    if (double && /env_http_headers\s*=\s*\{[^}]*$/.test(text.slice(Math.max(0,match.index-200),match.index)) && /^[A-Z_][A-Z0-9_]*$/.test(double)) continue;
    if (literal(double??single??template??bare!)) return true;
  }
  return false;
}
