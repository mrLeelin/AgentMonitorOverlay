import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rmdir, symlink } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { HostError } from "../../core/shared.js";

const run = promisify(execFile);
const storageFolder = ["AMO", "Worktrees"];

export type RefsWorktree = { directory: string; volumeId: string };
type Volume = { id: string; refs: boolean; root: string | null };
type Volumes = { local: Volume | null; cache: Volume | null; alternatives: Volume[] };

const volumeScript = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Read-Volume($volume) {
  if ($null -eq $volume) { return }
  @{ id = $volume.UniqueId; refs = ($volume.FileSystem -eq 'ReFS' -and $volume.DriveType -eq 'Fixed'); root = $(if ($volume.DriveLetter) { [string]$volume.DriveLetter + ':\\' }) }
}
$current = Get-Volume -FilePath $env:AMO_WORKTREE_VOLUME_PATH -ErrorAction SilentlyContinue | Select-Object -First 1
$cache = if ($env:AMO_WORKTREE_CACHE_PATH) { Get-Volume -FilePath $env:AMO_WORKTREE_CACHE_PATH -ErrorAction SilentlyContinue | Select-Object -First 1 }
$other = if ($env:AMO_WORKTREE_LIST_VOLUMES -eq '1') { Get-Volume | Where-Object { $_.FileSystem -eq 'ReFS' -and $_.DriveType -eq 'Fixed' -and $_.DriveLetter } | Sort-Object SizeRemaining -Descending }
@{ local = (Read-Volume $current); cache = (Read-Volume $cache); alternatives = @($other | ForEach-Object { Read-Volume $_ }) } | ConvertTo-Json -Depth 4 -Compress
`;

async function volumes(path: string, list = false, cache = ""): Promise<Volumes | null> {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const { stdout } = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", volumeScript], {
      env: { ...process.env, AMO_WORKTREE_VOLUME_PATH: path, AMO_WORKTREE_LIST_VOLUMES: list ? "1" : "0", AMO_WORKTREE_CACHE_PATH: cache },
      encoding: "utf8", timeout: 8000, windowsHide: true,
    });
    return JSON.parse(stdout) as Volumes;
  } catch {
    return null;
  }
}

export async function refsWorktreeStorage(logicalDirectory: string, cache?: string): Promise<RefsWorktree | undefined> {
  if (process.platform !== "win32") return;
  const parent = await realpath(dirname(logicalDirectory));
  const available = await volumes(parent, true, cache ? await realpath(cache).catch(() => "") : "");
  if (!available) return;
  const { local, cache: preferred, alternatives } = available;
  const checked = new Set<string>();
  for (const volume of [preferred, local, ...alternatives]) {
    if (!volume?.refs || !volume.id) continue;
    if (volume.id === local?.id) return { directory: logicalDirectory, volumeId: volume.id };
    if (!volume.root || !/^[A-Z]:\\$/i.test(volume.root) || checked.has(volume.id)) continue;
    checked.add(volume.id);
    const home = join(volume.root, ...storageFolder);
    const directory = join(home, basename(logicalDirectory));
    if (!await prepareStorageHome(volume.root)) continue;
    if (await lstat(directory).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT")) continue;
    return { directory, volumeId: volume.id };
  }
}

async function prepareStorageHome(root: string): Promise<boolean> {
  // Avoid following a redirected AMO folder onto a different volume.
  let path = root;
  for (const name of storageFolder) {
    path = join(path, name);
    try {
      await mkdir(path, { recursive: true });
      if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) return false;
    } catch { return false; }
  }
  try {
    const probe = await mkdtemp(join(path, ".amo-write-"));
    await rmdir(probe);
    return true;
  } catch { return false; }
}

export async function prepareWorktreeDirectory(logicalDirectory: string, storage?: RefsWorktree): Promise<void> {
  if (!storage || !relative(logicalDirectory, storage.directory)) {
    if (storage) await assertVolume(dirname(logicalDirectory), storage);
    await mkdir(logicalDirectory, { recursive: true });
    return;
  }
  const physical = storage.directory, parent = dirname(physical);
  if (basename(physical) !== basename(logicalDirectory) || relative(parent, await realpath(parent).catch(() => ""))) throw missingStorage();
  await assertVolume(parent, storage);
  const existing = await lstat(logicalDirectory).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (existing) {
    if (!existing.isSymbolicLink() || relative(physical, await realpath(logicalDirectory).catch(() => ""))) throw missingStorage();
    return;
  }
  await mkdir(physical, { recursive: true });
  if (relative(physical, await realpath(physical))) throw missingStorage();
  await symlink(physical, logicalDirectory, "junction");
}

async function assertVolume(parent: string, storage: RefsWorktree): Promise<void> {
  const volume = (await volumes(await realpath(parent)))?.local;
  if (!volume?.refs || volume.id !== storage.volumeId) throw missingStorage();
}

function missingStorage(): HostError {
  return new HostError("conflict", "找不到任务原先分配的 ReFS 工作树位置，请检查该卷是否仍在原位置挂载。");
}

/** Rollback must verify a re-mounted volume without creating missing directories or restoring stale links. */
export async function verifyWorktreeStorage(logical: string, storage: RefsWorktree): Promise<void> {
  await assertVolume(dirname(storage.directory), storage);
  const entry = await lstat(logical);
  if (relative(logical, storage.directory) ? !entry.isSymbolicLink() : !entry.isDirectory()) throw missingStorage();
  if (relative(await realpath(logical), storage.directory)) throw missingStorage();
}

/** Removes empty folders and a verified junction only. Git handles the checkout itself. */
export async function removeWorktreeDirectory(logicalDirectory: string, storage?: RefsWorktree): Promise<void> {
  if (storage && relative(logicalDirectory, storage.directory)) {
    await assertVolume(dirname(storage.directory), storage);
    const link = await lstat(logicalDirectory).catch(() => null);
    if (link) {
      if (!link.isSymbolicLink() || relative(storage.directory, await realpath(logicalDirectory))) throw missingStorage();
    }
    await rmdir(storage.directory);
    if (link) await rmdir(logicalDirectory);
  } else {
    await rmdir(logicalDirectory);
  }
}
