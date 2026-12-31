import { useState } from "react";
import type { ModelProfile, ProfileChoices } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { effortLabel, useChoicesFor } from "../lib/choices.js";
import { commonPicks, isHiddenPick, normalPick, samePick, tileCount, type ModelPick } from "../lib/recents.js";
import { pickable } from "../lib/profiles.js";
import { Mark, ModelMenu, ModelTile, pickLabel } from "../chat/pickers.js";

/** The 常用 tiles: recent picks first; include the current pick if it is visible. */
export function tilePicks(profiles: readonly ModelProfile[], current: ModelPick, count = tileCount()): ModelPick[] {
  const picks = commonPicks(pickable(profiles, current.profileId), count);
  if (current.profileId && !isHiddenPick(current.profileId, current.model) && !picks.some((p) => samePick(p, normalPick(current)))) picks.splice(Math.max(picks.length - 1, 0), 1, current);
  return picks;
}

/** One row of model tiles (Alt 1–4) and, when asked, a drawer with every model of every account. */
export function ModelRow({
  link,
  profiles,
  pick,
  onPick,
  drawer,
  onToggleDrawer,
  small = false,
}: {
  link: HostLink;
  profiles: readonly ModelProfile[];
  pick: ModelPick;
  onPick(pick: ModelPick): void;
  drawer: boolean;
  onToggleDrawer?: () => void;
  small?: boolean;
}) {
  const tiles = tilePicks(profiles, pick);
  const [menu, setMenu] = useState<{ x: number; y: number; profileId: string } | null>(null);
  // Model names for tiles that name a model, every model when the drawer is open, and the right-clicked account's.
  const choices = useChoicesFor(link, [
    // Every tile's profile: a tile without a model shows the profile's default model by name.
    ...(drawer ? pickable(profiles, pick.profileId).map((p) => p.id) : tiles.map((t) => t.profileId)),
    ...(menu ? [menu.profileId] : []),
  ]);
  const profile = (id: string) => profiles.find((p) => p.id === id);
  return (
    <>
      <div className="model-row" role="group" aria-label="模型">
        {tiles.map((t, i) => (
          <ModelTile
            key={`${t.profileId}/${t.model ?? ""}`}
            profile={profile(t.profileId)}
            label={pickLabel(profile(t.profileId), t.model, choices.get(t.profileId)?.models)}
            pressed={samePick(t, normalPick(pick))}
            small={small}
            shortcut={`Alt ${i + 1}`}
            onClick={() => onPick(t)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, profileId: t.profileId });
            }}
          />
        ))}
        {onToggleDrawer && (
          <button type="button" className="more-models" aria-expanded={drawer} onClick={onToggleDrawer} data-testid="all-models">
            {drawer ? "收起" : "全部型号"}
          </button>
        )}
      </div>
      {menu && (
        <ModelMenu
          x={menu.x}
          y={menu.y}
          profile={profile(menu.profileId)}
          models={choices.get(menu.profileId)?.models ?? (choices.has(menu.profileId) ? [] : null)}
          current={pick.profileId === menu.profileId ? pick.model : undefined}
          onPick={(m) => {
            onPick({ profileId: menu.profileId, model: m.isDefault ? null : m.id });
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
        />
      )}
      {drawer && <ModelDrawer profiles={pickable(profiles, pick.profileId)} choices={choices} pick={pick}
        onPick={(next, isDefault) => onPick(isDefault ? { ...next, model: null } : next)}
        note="常用的四个按最近用过的排在最前；在 设置 → 常用预设 里可以存下整套组合。" />}
    </>
  );
}

/** The same master-detail catalog for new sessions and Bot settings (2026-12-16): left channel rail, right models pane
 *  so channels with identical model names never visually bleed into each other, even inside narrow Bot sidebars. */
export function ModelDrawer({ profiles, choices, pick, onPick, note, showEffort }: {
  profiles: readonly ModelProfile[];
  choices: ReadonlyMap<string, ProfileChoices | null>;
  pick: ModelPick;
  onPick(pick: ModelPick, isDefault: boolean): void;
  note?: string;
  showEffort?: boolean;
}) {
  const [viewingId, setViewingId] = useState<string>(() =>
    profiles.some((p) => p.id === pick.profileId) ? pick.profileId : (profiles[0]?.id ?? ""),
  );
  const activeProfile = profiles.find((p) => p.id === viewingId)
    ?? profiles.find((p) => p.id === pick.profileId)
    ?? profiles[0];
  const activeChoices = activeProfile ? choices.get(activeProfile.id) : undefined;
  const isViewingSelected = Boolean(activeProfile && pick.profileId === activeProfile.id);

  return (
    <div className="model-drawer" data-testid="model-drawer">
      {activeProfile ? (
        <div className="drawer-split">
          <div className="drawer-nav" role="tablist" aria-label="渠道">
            <div className="drawer-nav-head">
              <span>渠道</span>
              <span className="drawer-nav-count">{profiles.length}</span>
            </div>
            <div className="drawer-nav-list">
              {profiles.map((p) => {
                const isViewing = p.id === activeProfile.id;
                const isPicked = p.id === pick.profileId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="tab"
                    aria-selected={isViewing}
                    className={isPicked ? "drawer-nav-item is-picked" : "drawer-nav-item"}
                    onClick={() => setViewingId(p.id)}
                    data-testid={`drawer-profile-${p.id}`}
                  >
                    <Mark profile={p} small />
                    <span className="drawer-nav-name">{p.label}</span>
                    {isPicked ? (
                      <span className="drawer-nav-dot" title="当前已选渠道" aria-hidden="true" />
                    ) : (
                      <span className="drawer-nav-chevron" aria-hidden="true">›</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="drawer-detail" role="group" aria-label={activeProfile.label}>
            <div className="drawer-detail-head">
              <Mark profile={activeProfile} small />
              <span className="drawer-detail-title">{activeProfile.label}</span>
              {isViewingSelected && <span className="drawer-detail-badge">当前已选</span>}
              {activeChoices && activeChoices.models.length > 0 && (
                <span className="drawer-detail-count">{activeChoices.models.length} 个型号</span>
              )}
            </div>
            <div className="drawer-detail-list">
              {activeChoices === undefined && <div className="drawer-note drawer-empty">正在读取…</div>}
              {(activeChoices === null || activeChoices?.models.length === 0) && (
                <button
                  type="button"
                  className="drawer-model-opt"
                  aria-label="默认"
                  aria-pressed={samePick(pick, { profileId: activeProfile.id, model: null })}
                  onClick={() => onPick({ profileId: activeProfile.id, model: null }, true)}
                >
                  {showEffort && <Mark profile={activeProfile} small />}
                  <span className="drawer-model-name">默认</span>
                  {showEffort && <small>思考默认</small>}
                  {samePick(pick, { profileId: activeProfile.id, model: null }) && (
                    <span className="drawer-model-check" aria-hidden="true">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                    </span>
                  )}
                </button>
              )}
              {activeChoices?.models.map((m) => {
                const pressed = pick.profileId === activeProfile.id && (pick.model === m.id || (pick.model === null && !!m.isDefault));
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="drawer-model-opt"
                    aria-label={m.label}
                    aria-pressed={pressed}
                    title={m.description}
                    onClick={() => onPick({ profileId: activeProfile.id, model: m.id }, !!m.isDefault)}
                  >
                    {showEffort && <Mark profile={activeProfile} small />}
                    <div className="drawer-model-info">
                      <span className="drawer-model-name">{m.label}</span>
                      {showEffort && <small>思考 {m.defaultEffort ? "默认 · " + effortLabel(m.defaultEffort) : activeChoices.effortsPending || m.efforts.length ? "默认" : "不支持"}</small>}
                      {m.description && <span className="drawer-model-desc">{m.description}</span>}
                    </div>
                    <span className="drawer-model-state" aria-hidden="true">
                      {pressed ? (
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                      ) : (
                        <span className="drawer-model-pick">选用</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
      {note && <span className="drawer-note drawer-foot-note">{note}</span>}
    </div>
  );
}
