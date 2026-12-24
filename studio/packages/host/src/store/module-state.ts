import type { Store } from "./store.js";

/** Each trusted module owns at most one settings document. Only the owner knows its format.
 * Index 0 initializes an empty document, index n converts version n to version n+1. */
export type ModuleUpgrade = (previous: string) => string;
export interface ModuleState {
  readonly version: number;
  read(): string;
  write(value: string): void;
}

export function openModuleState(store: Store, id: string, version = 0, upgrades: readonly ModuleUpgrade[] = []): ModuleState | undefined {
  if (!Number.isSafeInteger(version) || version < 0 || !Array.isArray(upgrades) || upgrades.length !== version ||
    Array.from(upgrades).some(upgrade => typeof upgrade !== "function")) throw new Error("模块升级步骤与数据版本不符 " + id);
  const key = `module.state:${id}`;
  const load = () => {
    const row = store.getKv(key);
    if (!row) return { version: 0, value: "" };
    let doc;
    try { doc = JSON.parse(row.value); } catch { throw new Error("模块数据无法读取 " + id); }
    if (!doc || !Number.isSafeInteger(doc.version) || doc.version < 1 || typeof doc.value !== "string") throw new Error("模块数据格式无效 " + id);
    if (doc.version > version) throw new Error("模块数据来自更高版本 " + id);
    return { version: doc.version as number, value: doc.value as string };
  };
  const save = (value: string) => {
    if (typeof value !== "string") throw new Error("模块设置必须为字符串 " + id);
    store.setKv(key, JSON.stringify({ version, value }));
  };
  const current = () => {
    const doc = load();
    if (doc.version !== version) throw new Error("模块数据版本已改变 " + id);
    return doc.value;
  };
  store.transaction(() => {
    const old = load();
    if (old.version === version) return;
    let value = old.value;
    for (const upgrade of upgrades.slice(old.version)) {
      value = upgrade(value);
      if (typeof value !== "string") throw new Error("模块升级必须同步返回字符串 " + id);
    }
    save(value);
  });
  if (!version) return;
  return Object.freeze<ModuleState>({
    version, read: current,
    write(value) { store.transaction(() => { current(); save(value); }); },
  });
}
