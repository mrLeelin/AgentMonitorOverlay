import { posix } from "node:path";
import { createSourceFile, forEachChild, isCallExpression, isExportDeclaration, isExternalModuleReference, isIdentifier, isImportDeclaration, isImportEqualsDeclaration, isImportTypeNode, isLiteralTypeNode, isStringLiteralLike, isTemplateHead, isTemplateMiddle, isTemplateTail, preProcessFile, ScriptTarget, SyntaxKind, type Node } from "typescript";

/** With verbatimModuleSyntax, only a whole type-only declaration disappears. Inline types keep the module load. */
export function moduleReference(node: Node) {
  let specifier: Node | undefined;
  let kind: "T" | "V" | "D";
  if (isImportDeclaration(node)) {
    specifier = node.moduleSpecifier;
    kind = node.importClause?.isTypeOnly ? "T" : "V";
  } else if (isExportDeclaration(node)) {
    specifier = node.moduleSpecifier;
    kind = node.isTypeOnly ? "T" : "V";
  } else if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
    specifier = node.argument.literal;
    kind = "T";
  } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
    specifier = node.moduleReference.expression;
    kind = node.isTypeOnly ? "T" : "V";
  } else if (isCallExpression(node) && (node.expression.kind === SyntaxKind.ImportKeyword || isIdentifier(node.expression) && node.expression.text === "require")) {
    specifier = node.arguments[0];
    kind = "D";
  } else return;
  return specifier && isStringLiteralLike(specifier) ? { specifier, kind } : undefined;
}

/** Source-level module boundaries. Include types and re-exports even when the compiled JavaScript omits them. */
export function dependencies(from: string, source: string): string[] {
  const targets = new Set<string>();
  // A query written in the caller bypasses the import check entirely.
  if (!/^(?:store|features\/(?:teamtasks|gorilla))\//.test(from) && /\bplane_/i.test(source)) {
    const visit = (node: Node) => {
      if (isStringLiteralLike(node) || isTemplateHead(node) || isTemplateMiddle(node) || isTemplateTail(node)) {
        for (const match of node.text.matchAll(/\b(?:FROM|INTO|JOIN|UPDATE|TABLE|REFERENCES)\s+["`\[]?(plane_\w+)/gi)) targets.add("SQL " + match[1]!.toLowerCase());
      }
      forEachChild(node, visit);
    };
    visit(createSourceFile(from + ".ts", source, ScriptTarget.Latest));
  }
  for (const { fileName } of preProcessFile(source, true, true).importedFiles) {
    if (!fileName.startsWith(".")) continue;
    const to = posix.join(posix.dirname(from), fileName).replace(/\.[cm]?[jt]s$/, "");
    if (/^(core|runtime|guidance|store)\//.test(from) && to.startsWith("features/")) targets.add(to);
    // Platform-internal links are not public imports. Its dependencies on the engine still count.
    if (to.startsWith("features/unity/") && !from.startsWith("features/unity/")) targets.add(to);
    if (/^features\/(teamtasks|gorilla)\//.test(from)) continue;
    if (/^(features\/(teamtasks|gorilla)\/|store\/plane-)/.test(to)) targets.add(to);
  }
  return [...targets];
}
