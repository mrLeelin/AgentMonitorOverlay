import { HostError } from "./shared.js";

export function withoutComments(source: string, keepStrings = false) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:""|[^"])*"|"""[\s\S]*?"""|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])'/g,
    token => keepStrings && !token.startsWith("/") ? token : " ");
}

// Match the owning scope as well as the method. NUnit still determines
// discovery, conditional compilation and execution for the actual build.
export function testDeclarations(source: string) {
  const names = new Set<string>();
  const scopes: Array<{ path: string; type: boolean }> = [{ path: "", type: false }];
  const tokens = /\bnamespace\s+([\w.]+)\s*([;{])|\bclass\s+(\w+)|[{}]|\b(?:void|IEnumerator|Task|ValueTask)\s+(\w+)\s*\(/g;
  let pending: string | undefined;
  for (const [token, ns, delimiter, type, method] of withoutComments(source).matchAll(tokens)) {
    const scope = scopes.at(-1)!;
    if (ns) {
      const next = { path: scope.path + ns + ".", type: false };
      if (delimiter === ";") scopes[scopes.length - 1] = next;
      else scopes.push(next);
    } else if (type) pending = type;
    else if (token === "{") {
      scopes.push({ path: scope.path + (pending ? pending + "." : ""), type: !!pending });
      pending = undefined;
    } else if (token === "}" && scopes.length > 1) scopes.pop();
    else if (method && scope.type) names.add(scope.path + method);
  }
  return names;
}

export function checkTestDeclaration(source: string, method: string) {
  if (!testDeclarations(source).has(method)) {
    throw new HostError("conflict", "测试文件中未找到指定命名空间、类或方法声明，请核对 PlayMode 入口：" + method);
  }
}
