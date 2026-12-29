import type { InternalPluginManifest } from "@amo-studio/protocol";

/** Internal SDK v1. Only JSON crosses the process boundary. No callback, token, path or Host reference. */
export interface PluginOperation<Input, Output> { input: Input; output: Output }
// Each reviewed Host adapter augments this interface with its operation contracts.
export interface PluginOperations {}
export type RefreshEvent = { [K in Operation]: PluginOperations[K] extends PluginOperation<null, { refresh: boolean }> ? K : never }[Operation];

export type Operation = keyof PluginOperations;
export type Input<K extends Operation> = PluginOperations[K]["input"];
export type Output<K extends Operation> = PluginOperations[K]["output"];
export interface InternalPlugin<K extends Operation, Async extends K = never> {
  id: string;
  version: string;
  apiVersion: number;
  handlers: { [P in K]: (input: Input<P>) => P extends Async ? Promise<Output<P>> : Output<P> };
}
export type PluginRegistration = InternalPluginManifest & {
  readonly operations: readonly Operation[];
};
/** Only a reviewed Host adapter owns these resources. Children receive data, never handles. */
export interface PluginLifecycle {
  /** Stop admitting work synchronously. busy() then describes only operations that must finish. */
  drain?(): void;
  busy?(): boolean;
  pause?(): void | Promise<void>;
  resume?(): void | Promise<void>;
}
export type PluginReply =
  | { kind: "ready"; id: string; apiVersion: number; version: string; operations: string[] }
  | { kind: "result"; seq: number; value: unknown }
  | { kind: "error"; seq: number };
