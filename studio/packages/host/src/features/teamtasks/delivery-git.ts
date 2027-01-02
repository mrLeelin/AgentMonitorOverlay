import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { TaskWorktreeEvidence } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { treeChanges } from "../checkout/snapshot.js";
import { git, GitError } from "../repository/git.js";
import { gitConfig, gitEnv, repository, reviewRef } from "../repository/review-repository.js";
import { type OrderTestInput, fixturePaths, integrationCommit, prepareReviewCommit, pushReview, reviewOrigin } from "./plane-original-review-git.js";

export interface GitDelivery {
  repo: string;
  evidence: TaskWorktreeEvidence;
  branch: string;
  origin: string;
  resultId: string;
  previousResultId?: string;
  candidate?: string;
  fixtures?: string[];
  edit?: OrderTestInput;
  check: () => void;
  /** Read immutable Git objects by ID. The registered project may have unrelated edits. */
  validate: (repo: string, commit: string, remoteBase: string, frozenCommit: string) => Promise<void>;
}

/** Only failures known to precede a push may be routed back to the lead. */
export class DeliveryRepair extends HostError {
  constructor(reason: string) { super("conflict", reason); }
}

type Receipt = { branch: string; commit: string; unchanged: boolean };
const queues = new Map<string, Promise<void>>();
const conflict = (message: string) => new HostError("conflict", message);
const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const run = (cwd: string, ...args: string[]) => git(cwd, [...gitConfig, ...args], undefined, 120_000).then(value => value.replace(/\r?\n$/, ""));

/** Persist an identity only. Origin URLs and Git transport errors may contain credentials. */
export async function deliveryOrigin(repo: string): Promise<string> {
  try {
    const root = repository(repo, "--show-toplevel");
    const [fetch, push, mirror] = await Promise.all([
      run(root, "remote", "get-url", "--all", "origin"),
      run(root, "remote", "get-url", "--all", "--push", "origin"),
      run(root, "config", "--type=bool", "--default=false", "--get", "remote.origin.mirror"),
    ]);
    if (!fetch || fetch !== push || /[\r\n]/.test(fetch) || mirror !== "false") throw conflict("请确认 origin 只有一个相同的拉取和推送地址，并关闭镜像推送。");
    return hash(repository(repo, "--git-common-dir"), fetch);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict("无法核对验收仓库的 origin 地址，请检查本地项目和远端配置。");
  }
}

async function remoteHead(input: GitDelivery): Promise<string> {
  input.check();
  if (await deliveryOrigin(input.repo) !== input.origin) throw conflict("接单后仓库或 origin 已变化，已停止推送。");
  const target = await reviewOrigin(input.repo, input.branch);
  if (!target) throw conflict("验收分支没有可用的 origin，未推送。");
  return target;
}

function checkEvidence({ evidence, check }: GitDelivery) {
  check();
  const current = treeChanges({ ...evidence, id: evidence.taskId }, "plane");
  if (reviewRef(evidence.cwd) !== evidence.headCommit || !evidence.changeDigest || current.changeDigest !== evidence.changeDigest ||
      current.workingTreeDirty !== evidence.workingTreeDirty || JSON.stringify(current.changedPaths) !== JSON.stringify([...evidence.changedPaths ?? []].sort())) {
    throw conflict("执行工作树已偏离本次交付的文件或版本，请重新提交验收。");
  }
}

async function validateObjects(input: GitDelivery, root: string, project: string, commit: string, target: string, baseline: string) {
  // All three objects were created or resolved in this repository. Copying their
  // reachable history into a second repository can take minutes on a Unity project.
  input.check();
  const type = (object: string) => git(root, [...gitConfig, "--no-replace-objects", "cat-file", "-t", object],
    undefined, 30_000, gitEnv({ GIT_NO_LAZY_FETCH: "1" })).then(value => value.trim());
  const versions = [...new Set([commit, target, baseline])];
  if (versions.some(id => !oid.test(id)) || (await Promise.all(versions.map(type))).some(kind => kind !== "commit"))
    throw conflict("交付版本必须是完整的 Git 提交。");
  if (project && await type(commit + ":" + project.split(sep).join("/")) !== "tree")
    throw conflict("待交付版本中没有登记的项目目录。");
  try {
    await input.validate(input.repo, commit, target, baseline);
  } catch (error) {
    if (error instanceof HostError && error.code === "conflict") throw new DeliveryRepair(error.message);
    throw error;
  }
}

async function deliver(input: GitDelivery, stage: (name: string) => void): Promise<Receipt> {
  stage("核对仓库和分支");
  const { repo, branch, evidence, origin, resultId, previousResultId, candidate } = input;
  const root = repository(repo, "--show-toplevel");
  const base = evidence.baseCommit;
  if (!resultId || !oid.test(base) || (candidate && !oid.test(candidate)) || branch.startsWith("-") || branch.startsWith("refs/") || branch.startsWith("amo/")) throw conflict("请核对验收分支和交付版本。");
  await run(root, "check-ref-format", `refs/heads/${branch}`);
  const ref = (id: string) => "refs/amo/delivery/" + hash(origin, branch, id);
  const key = ref(resultId);
  const contains = async (head: string, ancestor: string) => await run(root, "merge-base", head, ancestor) === ancestor;
  const received = async (head: string) => {
    const sent = reviewRef(root, key + "/sending");
    return sent && await contains(head, sent) ? { commit: sent, branch, unchanged: false } : undefined;
  };
  stage("核对远端和已有推送");
  let head = await remoteHead(input);
  // A lost response can outlive the worker directory. Never replay a push already present in remote history.
  const existing = await received(head);
  if (existing) return existing;
  if (!await contains(head, base)) throw conflict("验收分支不含工单开工基准，已阻止推送本地未发布的提交。");
  stage("核对执行工作树");
  const worker = repository(evidence.cwd, "--show-toplevel");
  const project = relative(root, await realpath(repo));
  if (!relative(root, worker) || relative(repository(root, "--git-common-dir"), repository(worker, "--git-common-dir")) ||
      project !== relative(worker, await realpath(evidence.cwd))) {
    throw conflict("验收只接受同一仓库、同一项目目录下的独立工作树。");
  }
  stage("冻结交付并核对测试隔离");
  const dirs = input.fixtures ?? fixturePaths(repo, base);
  const snapshot = await prepareReviewCommit(repo, evidence, base, key + "/snapshot", () => checkEvidence(input), dirs, false, undefined, input.edit);
  const source = integrationCommit(repo, base, snapshot, dirs);
  const baseline = candidate && candidate !== base ? integrationCommit(repo, await run(root, "rev-parse", candidate + "^"), candidate, dirs) : source;
  // A reopened ticket may still use its original checkout. Replay only the delta since the last delivered snapshot.
  let mergeBase = base;
  if (previousResultId) {
    const previous = ref(previousResultId);
    const prior = reviewRef(root, previous + "/sending") ?? reviewRef(root, previous + "/unchanged");
    const priorSource = reviewRef(root, previous + "/source");
    if (!prior || !priorSource || !await contains(head, prior)) throw conflict("上一轮交付与当前验收分支不一致，请核对后继续返工。");
    mergeBase = priorSource;
  }
  await run(root, "update-ref", "--no-deref", key + "/source", source);
  const allowed = new Set((await run(root, "diff", "--name-only", "--no-renames", "-z", mergeBase, source, "--")).split("\0"));
  for (let attempt = 0; attempt < 3; attempt++) {
    stage("合并并核对交付范围");
    input.check();
    const expectedHead = head;
    if (JSON.stringify(fixturePaths(repo, head)) !== JSON.stringify(fixturePaths(repo, base))) throw conflict("验收分支的测试专用目录已变化，请重新核对交付范围。");
    const tree = (await run(root, "merge-tree", "--write-tree", "--no-messages", `--merge-base=${mergeBase}`, head, source)
      .catch(() => { throw new DeliveryRepair(`与 origin/${branch} 合并冲突，请处理冲突后重新验证。`); })).split(/\r?\n/)[0]!;
    if (!oid.test(tree)) throw conflict("无法生成验收版本。");
    const paths = (await run(root, "diff", "--name-only", "--no-renames", "-z", head, tree, "--")).split("\0").filter(Boolean);
    if (paths.some(path => !allowed.has(path))) throw conflict("合并会改动交付范围之外的文件，请重新核对。");
    const commit = paths.length ? await run(root, "-c", "user.name=AMO Studio", "-c", "user.email=review@amo.invalid", "-c", "commit.gpgSign=false",
      "commit-tree", tree, "-p", head, "-m", `AMO 工单交付 ${resultId}`) : head;
    stage("校验交付对象");
    await validateObjects(input, root, project, commit, head, baseline);
    stage("复查远端和执行版本");
    const next = await remoteHead(input);
    if (next === head) {
      checkEvidence(input);
      if (!paths.length) {
        if (previousResultId) await run(root, "update-ref", "--no-deref", key + "/unchanged", commit);
        return { branch, commit, unchanged: true };
      }
      const beforePush = async () => {
        if (await deliveryOrigin(repo) !== origin) throw conflict("验收仓库 origin 已变化，未推送。");
        input.check();
      };
      // Pin after validation but before the transport, so a restarted Host can reconcile an ambiguous response.
      stage("推送并确认远端");
      await run(root, "update-ref", "--no-deref", key + "/sending", commit);
      try {
        await pushReview(repo, branch, head, commit, beforePush, undefined, input.check);
        return { branch, commit, unchanged: false };
      } catch (error) {
        const current = await remoteHead(input);
        const receipt = await received(current);
        if (receipt) return receipt;
        if (current === head) throw error;
        head = current;
      }
    } else {
      head = next;
    }
    if (!await contains(head, expectedHead)) throw conflict("验收分支历史已变化，停止重试。");
  }
  throw conflict("验收分支连续更新，请稍后重新验证并推送。");
}

/** One publisher per shared repository and destination, including callers using different registered subdirectories. */
export async function deliverGit(input: GitDelivery): Promise<Receipt> {
  let phase = "定位仓库", started = performance.now();
  const stage = (name: string) => { phase = name; started = performance.now(); };
  try {
    const key = JSON.stringify([repository(input.repo, "--git-common-dir"), input.branch]);
    const result = (queues.get(key) ?? Promise.resolve()).then(() => deliver(input, stage));
    const settled = result.then(() => {}, () => {});
    queues.set(key, settled);
    try { return await result; }
    finally { if (queues.get(key) === settled) queues.delete(key); }
  } catch (error) {
    // Git transport errors can include URLs and credentials. Only expose known diagnostics.
    const elapsed = Math.round(performance.now() - started);
    const detail = error instanceof HostError ? error.message : error instanceof GitError && error.kind === "timeout" ? "Git 操作超时。" : "请检查 Git 对象和仓库状态。";
    const message = `Git 交付在“${phase}”阶段失败（耗时 ${elapsed} 毫秒）。${detail}`;
    if (error instanceof DeliveryRepair) throw new DeliveryRepair(message);
    if (error instanceof HostError) throw new HostError(error.code, message, error.details);
    throw conflict(message);
  }
}
