import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

// Only the local subset of Host features can be shared with Reviewer.
// The projects and gitreview folders also implement Studio operations, so share only their local files.
const sharedFeatures = new Set(["attachments", "chatfiles", "files", "openin", "viewpacks"]);
const sharedFiles = new Set(["features/projects/routes.js", "features/repository/git.js", "features/gitreview/local.js",
  "features/gitreview/local-routes.js", "features/gitreview/visual.js"]);

/** Follow the built Reviewer entry, including re-exports. Never ship a partial Studio root export. */
export function reviewerHostFiles(root) {
  const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const entry = source.exports["./reviewer"].default;
  const dist = resolve(root, "dist");
  const files = new Set();
  const dependencies = {};
  function visit(file) {
    if (files.has(file)) return;
    if (!file.startsWith(dist + sep) || !file.endsWith(".js")) throw new Error("独立 Reviewer 的 Host 引用了 dist 外部或非 JS 模块 " + file);
    // Store and schema metadata are shared. A transitive import must not pull in Studio execution.
    const path = relative(dist, file).split(sep).join("/");
    if (/^(?:runtime\/|mcp\/|modules\/|plugins\/|(?:builtin-loader|module-distribution|module-ports|platform-host|host-modules|host-process|host-router|host-runtime-catalog|host-runtimes|feature-registration|service)\.js$|store\/(?:work-order|plane-bot|module-state)\.js$)/.test(path) ||
      (path.startsWith("features/") && !sharedFiles.has(path) && !sharedFeatures.has(path.split("/")[1]))) {
      throw new Error("独立 Reviewer 引用了 Studio 执行模块 " + path);
    }
    files.add(file);
    const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    function follow(node) {
      let target;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) target = node.moduleSpecifier;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
        target = node.arguments[0];
        if (!target || !ts.isStringLiteralLike(target)) throw new Error("独立 Reviewer 不能确定运行时导入 " + relative(root, file));
      }
      if (target) {
        const spec = target.text;
        if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
        else if (!isBuiltin(spec)) {
          const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
          if (!Object.hasOwn(source.dependencies, name)) throw new Error("Host 缺少依赖声明 " + name);
          if (/^@(?:anthropic-ai|modelcontextprotocol|openai)\//.test(name)) throw new Error("独立 Reviewer 引用了模型或 MCP 依赖 " + name);
          dependencies[name] = source.dependencies[name];
        }
      }
      ts.forEachChild(node, follow);
    }
    follow(tree);
  }
  visit(resolve(root, entry));
  const pkg = {
    name: source.name, private: true, version: source.version, type: source.type,
    exports: { "./reviewer": { default: entry } }, dependencies,
  };
  return { files, pkg };
}
