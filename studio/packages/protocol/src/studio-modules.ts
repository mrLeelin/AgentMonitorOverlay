/** Data only. The UI and release scripts can inspect the catalog without loading a Host implementation. */
export interface ModuleDeclaration {
  readonly enabled: boolean;
  readonly label?: string;
  /** Only pre-selection capabilities may be assumed when an older Host omits this key. */
  readonly legacy?: true;
  readonly features: readonly string[];
  /** Optional ordering, not a requirement to install the other provider. */
  readonly after?: readonly string[];
  readonly toolsFor?: readonly string[];
  /** Version of the module's private settings document. Absent for stateless or legacy modules. */
  readonly dataVersion?: number;
}

type Declarations = Readonly<Record<string, ModuleDeclaration>>;
type Key<T> = Extract<keyof T, string>;
type Selection<T> = Readonly<Record<Key<T>, boolean>>;
type Entries<T extends Declarations> = { readonly [K in Key<T>]: Readonly<ModuleDeclaration & { entry: `./modules/${K}.js`; features: Readonly<T[K]["features"]> }> };

function validName(name: string) {
  return typeof name === "string" && /^[a-z][A-Za-z0-9]*$/.test(name) && !Object.hasOwn(Object.prototype, name)
    && !/^(?:none|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);
}

/** This is a build-time list. Neither settings nor a distribution can introduce a module or a file path. */
export function defineStudioModules<const T extends Declarations>(definitions: T) {
  const names = Object.keys(definitions) as Key<T>[];
  const owners = new Set<string>();
  const visiting = new Set<string>();
  const sorted = new Set<Key<T>>();
  function visit(id: Key<T>) {
    if (sorted.has(id)) return;
    if (!Object.hasOwn(definitions, id) || !validName(id)) throw new Error("未声明的内置模块或名称无效 " + id);
    if (visiting.has(id)) throw new Error("内置模块启动顺序成环 " + id);
    visiting.add(id);
    const spec: ModuleDeclaration = definitions[id]!;
    if (typeof spec.enabled !== "boolean" || !Array.isArray(spec.features) || !spec.features.length) throw new Error("模块缺少默认值或功能入口 " + id);
    if (spec.label !== undefined && (typeof spec.label !== "string" || !spec.label.trim())) throw new Error("模块名称为空 " + id);
    if (spec.dataVersion !== undefined && (!Number.isSafeInteger(spec.dataVersion) || spec.dataVersion < 1)) throw new Error("模块数据版本无效 " + id);
    for (const name of spec.features) {
      if (!validName(name) || owners.has(name.toLowerCase())) throw new Error("模块功能名称无效或重复 " + name);
      owners.add(name.toLowerCase());
    }
    for (const list of [spec.after, spec.toolsFor]) {
      if (list !== undefined && (!Array.isArray(list) || !list.every(validName) || new Set(list).size !== list.length)) throw new Error("模块引用无效或重复 " + id);
    }
    for (const before of spec.after ?? []) visit(before as Key<T>);
    visiting.delete(id);
    sorted.add(id);
  }
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length) throw new Error("模块目录重名");
  names.forEach(visit);
  const ids = Object.freeze([...sorted]);
  const table: Record<string, ModuleDeclaration & { entry: string }> = {};
  for (const id of ids) {
    const spec: ModuleDeclaration = definitions[id]!;
    table[id] = Object.freeze({
      enabled: spec.enabled, entry: "./modules/" + id + ".js", features: Object.freeze([...spec.features]),
      ...(spec.label && { label: spec.label }),
      ...(spec.legacy === true && { legacy: true }),
      ...(spec.after && { after: Object.freeze([...spec.after]) }),
      ...(spec.toolsFor && { toolsFor: Object.freeze([...spec.toolsFor]) }),
      ...(spec.dataVersion !== undefined && { dataVersion: spec.dataVersion }),
    });
  }
  const entries = Object.freeze(table) as Entries<T>;

  function resolve(options: Partial<Selection<T>> | undefined, fromHost: boolean): Selection<T> {
    // Preserve the original wire order even if factory order differs. Only boolean options are meaningful.
    return Object.freeze(Object.fromEntries(names.map(id => {
      const choice = options && Object.hasOwn(options, id) ? options[id] : undefined;
      return [id, typeof choice === "boolean" ? choice : fromHost ? entries[id].legacy === true : entries[id].enabled];
    }))) as Selection<T>;
  }

  const select = (options?: Partial<Selection<T>>) => resolve(options, false);
  const fromHost = (options?: Partial<Selection<T>>) => resolve(options, true);

  function distribution(value: unknown): Selection<T> | undefined {
    if (value === undefined) return;
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== ids.length ||
      ids.some(id => !Object.hasOwn(value, id) || typeof Reflect.get(value, id) !== "boolean")) {
      throw new Error("Studio 内置模块清单不完整。请检查程序包。");
    }
    return select(value as Selection<T>);
  }
  return Object.freeze({ entries, ids, select, fromHost, distribution });
}

export const studioCatalog = defineStudioModules({
  teamPlatform: { label: "团队平台", legacy: true, enabled: true, features: ["teamtasks", "gorilla"], after: ["unity"], toolsFor: ["bots"] },
  unity: { label: "Unity 验收", legacy: true, enabled: true, features: ["unity"] },
});

export type StudioModuleId = keyof typeof studioCatalog.entries;
export type StudioModules = Readonly<Record<StudioModuleId, boolean>>;

/** Old Hosts predate module selection. Both original built-ins remain enabled by default. */
export function studioModules(options?: Partial<StudioModules>): StudioModules {
  return studioCatalog.select(options);
}
