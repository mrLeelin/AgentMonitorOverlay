import { WorkspaceFeature, type FeatureName, type FeatureServices, type HostCore } from "./core/feature.js";

export { GORILLA_BOARD_CREDENTIAL, GORILLA_CHAT_CREDENTIAL } from "./store/work-order-keys.js";

// Existing board and chat services share the local Store. Neither gets channel settings or runtime control.
export type PlatformHost<D extends FeatureName = never> = Pick<FeatureServices, D> &
  Pick<HostCore, "store" | "liveWindows" | "publish" | "requireWorkspace" | "requireLiveWorkspace" | "profiles" | "stopping" |
    "allProfiles" | "commonWorkspace" | "requireLiveTopic" | "log" | "transaction" | "observe" | "platformUnavailable" |
    "assertPlatformAvailable" | "teamTasksEnabled" | "requireTeamTasks"> & {
    readonly runtime: Pick<HostCore["runtime"], "replyOnly">;
    readonly options: Pick<HostCore["options"], "credentials">;
  };

export abstract class PlatformFeature<D extends FeatureName = never> extends WorkspaceFeature<PlatformHost<D>> {
  protected get f(): Pick<FeatureServices, D> { return this.host; }
  protected get options() { return this.host.options; }
  get runtime() { return this.host.runtime; }
  get profiles() { return this.host.profiles; }
  commonWorkspace() { return this.host.commonWorkspace(); }
  protected log(line: string) { this.host.log(line); }
}
