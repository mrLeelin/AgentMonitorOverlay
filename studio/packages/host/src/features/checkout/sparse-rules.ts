import { guardUnityPaths, unityRoots, unitySparseCompanions } from "./sparse-unity.js";

// Development rules still apply when the verification runner is disabled. The planner
// checks project boundaries and cost for the combined paths before Git writes anything.
export function resolveSparseRules(checkout: string, tree: string, selected: string[], retained: string[]) {
  const roots = unityRoots(checkout, tree, [...new Set([...selected, ...retained])]);
  if (!roots.length) return [];
  const { assets, metadata } = unitySparseCompanions(roots, selected);
  return [{ relatedPaths: assets, filesOnly: metadata, validate: (all: string[]) => guardUnityPaths(roots, "", all) }];
}
