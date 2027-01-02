// A one-way veto for unattended retention. Never use a match or its absence to
// infer a preference, authorize an edit, or affect a different exchange.
export const declineMemory = /(?:不要|不用|无需|禁止|别|不必|请勿|不允许|不)(?:再|把.{0,30})?(?:记住|记录|保存|记忆|记下来|写入|留存)|仅限本次|只在本次|不进长期记忆/iu;
export const memoryCredential = /(?:\b(?:api[ _-]?key|access[ _-]?token|password|secret|authorization|cookie)\b|密码|密钥|口令|令牌)\s*(?:是|为|[:：=])|\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{12,}|\bBearer\s+[\w./+=-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;

export function shareableLesson(text:string|undefined):text is string {
  return !!text && !declineMemory.test(text) && !memoryCredential.test(text);
}

export function sharedNote(text:string, personal=false) {
  return text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,"")
    .split(/(?<=\n)/u).filter(line=>!memoryCredential.test(line) && (personal || !declineMemory.test(line))).join("");
}

// Canvas answers arrive with fromPerson=true, but the envelope includes another
// author's question and Host instructions. Typed examples have desktopInput.
export function canvasMemoryEnvelope(item:{desktopInput?:boolean;text:string}) {
  return !item.desktopInput && (item.text.startsWith("【画布回答】") || item.text.startsWith("【画布结论回传】"));
}
