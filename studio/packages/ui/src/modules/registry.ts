import type { ReactNode } from "react";
import type { Session, StateSnapshot, StudioModuleId, StudioSettings } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import type { AnyViewDef } from "../shell/views.js";
import type { SettingsGroup, SettingsLayout } from "../settings/catalog.js";

export interface ModuleTargets {}
export interface ModuleSettingsContext {
  link: HostLink;
  state: StateSnapshot;
  settings: StudioSettings;
  currentSession?: Session;
  onOpenTask?(taskId: string): void;
  targets: Partial<ModuleTargets>;
}

interface ModulePage {
  id: string;
  label: string;
  keywords: string;
  group: SettingsGroup | null;
  layout: SettingsLayout;
  render(ctx: ModuleSettingsContext): ReactNode;
}
type Contribution<V = AnyViewDef> = V extends AnyViewDef ? Omit<V, "requires"> : never;
interface Contributions {
  views?: readonly Contribution[];
  settings?: readonly ModulePage[];
}

/** Only compiled UI code may register renderers. The Host response only selects their owners. */
export function moduleUi<const K extends string, const T extends Partial<Record<NoInfer<K>, Contributions>>>(
  ids: readonly K[], definitions: T,
) {
  const views: (Contribution & { requires: K })[] = [];
  type Page = NonNullable<NonNullable<T[keyof T]>["settings"]>[number];
  const settings: (Page & { enabledBy: K })[] = [];
  for (const key of Object.keys(definitions)) if (!ids.includes(key as K)) throw new Error("界面引用了未声明的模块 " + key);
  for (const id of ids) {
    const ui: Contributions | undefined = Object.hasOwn(definitions, id) ? definitions[id] : undefined;
    for (const view of ui?.views ?? []) views.push({ ...view, requires: id });
    for (const page of ui?.settings ?? []) settings.push({ ...page as Page, enabledBy: id });
  }
  return Object.freeze({ views: Object.freeze(views), settings: Object.freeze(settings) });
}

export function uniqueEntries<T extends readonly unknown[]>(list: T, key: (entry: T[number]) => string): T {
  const names = new Set<string>();
  for (const item of list) {
    const name = key(item);
    if (names.has(name)) throw new Error("界面入口重复 " + name);
    names.add(name);
  }
  return list;
}

export type StudioUi = Partial<Record<StudioModuleId, Contributions>>;
