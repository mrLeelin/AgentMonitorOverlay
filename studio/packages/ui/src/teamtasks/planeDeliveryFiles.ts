import type { GitChangedFile, PlaneBotJob } from "@amo-studio/protocol";

/** These are repository-relative paths from the frozen delivery. Only the Host classifies fixtures. */
export function planeDeliveryFiles(job: PlaneBotJob) {
  const delivery = job.mode === "managed" ? job.delivery : undefined;
  const paths = new Set(delivery?.worktrees.flatMap(tree => tree.changedPaths ?? []));
  const review = job.originalReview;
  if (!delivery || job.useWorktree === false || !review?.fixtureFiles?.length || review.resultId !== delivery.resultId || !review.target || !review.commit) return { paths };
  const fixtures = new Set(review.fixtureFiles);
  const formal = [...paths].filter(path => !fixtures.has(path));
  return { paths, split: { formal, fixtures: [...fixtures], base: review.target, commit: review.commit } };
}

/** Git Review paths start at the project folder, which can sit below the repository root. */
export function projectDeliveryFiles(root: string, project: string, formal: readonly string[]) {
  const directory = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const repository = directory(root), workspace = directory(project);
  if (!workspace.toLowerCase().startsWith(repository.toLowerCase())) throw new Error("无法确认项目在仓库中的位置。");
  const prefix = workspace.slice(repository.length).toLowerCase();
  return new Set(formal.filter(path => path.slice(0, prefix.length).toLowerCase() === prefix).map(path => path.slice(prefix.length)));
}

/** A move across the boundary is an addition or deletion on the formal side. Never request both paths in that case. */
export function formalCommitFiles(files: readonly GitChangedFile[], formal: ReadonlySet<string>) {
  const visible: GitChangedFile[] = [];
  for (const file of files) {
    const { oldPath, ...current } = file;
    if (formal.has(file.path)) visible.push(oldPath && !formal.has(oldPath) ? { ...current, status: "added" } : file);
    else if (oldPath && formal.has(oldPath)) visible.push({ ...current, path: oldPath, status: "deleted" });
  }
  return visible;
}
