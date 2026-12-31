import { useState } from "react";
import { FlaskConical, FolderOpen, Trash2, X } from "lucide-react";
import type { UnityConsole, UnityControl, UnitySelfTest, UnitySelfTestScenario } from "@amo-studio/protocol";
import type { HostLink } from "../../host/client.js";
import { ConfirmDialog } from "../../lib/ConfirmDialog.js";
import { Modal } from "../../lib/Modal.js";
import { revealInExplorer } from "../../lib/openin.js";
import { showToast } from "../../lib/toast.js";
import { duration } from "./format.js";
import { useRunConfirmation } from "./UnityRuns.js";
import { message } from "./useUnityConsole.js";
import "./self-test.css";

const scenarios: Record<UnitySelfTestScenario, [string, string]> = {
  startup: ["启动检查", "预热后执行 1 次 EditMode 测试"],
  repeat: ["连续运行", "运行 5 次，核对是否复用同一 PID"],
  visual: ["画面检查", "生成并校验红、蓝两张 PNG"],
  failure: ["故障恢复", "主动触发断言失败，验证新进程能否恢复"],
  long: ["长时间运行", "持续 120 秒，观察资源和控制状态"],
  full: ["完整自检", "连续运行、故障恢复和画面检查，不含 120 秒长测"],
};
const status = { preparing: "准备中", running: "执行中", passed: "通过", failed: "未通过", paused: "已暂停", canceled: "已取消" };
const active = (test: UnitySelfTest) => test.state === "preparing" || test.state === "running" || test.state === "paused";
const tone = (state: UnitySelfTest["state"]) => state === "passed" ? "ok" : state === "failed" ? "bad" : state === "paused" ? "warn" : state === "canceled" ? "" : "brand";
type Controls = { disabled: boolean; change(command: UnityControl): void };

export function selfTestOccupied(data: UnityConsole) {
  if (data.current || data.waiting || data.queue.length) return "请等待当前验收和排队任务结束";
  if (data.standby?.phase === "ready" && data.state === "idle" && data.pid) return "";
  if (data.pid || data.instance || data.runnerPid || (data.state !== "off" && data.state !== "paused")) return "请先释放后台 Unity 进程";
  return "";
}

export function selfTestBlocked(data: UnityConsole) {
  if (data.selfTest && active(data.selfTest)) return "当前自检尚未结束";
  if (data.paused || data.state === "paused") return "请先恢复接单";
  return selfTestOccupied(data);
}

export function SelfTestLauncher({ data, disabled, change }: Controls & { data: UnityConsole }) {
  const [scenario, setScenario] = useState<UnitySelfTestScenario>("startup");
  const blocked = selfTestBlocked(data);
  const dialog = useRunConfirmation<{ previous?: string }>(target => !disabled && !blocked && target.previous === data.selfTest?.id);
  return <>
    <div className="uv-inline">
      {blocked && !data.current?.selfTest && <span className="uv-hint">{blocked}</span>}
      <button type="button" className="btn-ghost small" title={blocked || "在独立测试工程中验证 Unity 验收插件"}
        disabled={disabled || !!blocked} onClick={() => dialog.request({ previous: data.selfTest?.id })}>
        <FlaskConical size={14} aria-hidden="true" />运行自检
      </button>
    </div>
    {dialog.choice && <ConfirmDialog title="运行 Unity 插件自检" action="开始自检" testId="unity-self-test-start" onCancel={dialog.clear}
      onConfirm={() => dialog.submit(target => change({ action: "self-test", scenario, ...(target.previous && { previousId: target.previous }) }))}>
      <div className="uv-self-copy">{data.standby?.enabled ? "自检会临时让出常驻实例，使用插件专用工程，结束后恢复常驻。" :
        "使用插件专用测试工程，先预热，结束后自动释放后台 Unity。"}自检结果仅用于排查插件问题。</div>
      <div role="radiogroup" aria-label="自检场景" className="uv-self-options">
        {(Object.keys(scenarios) as UnitySelfTestScenario[]).map(key => <label key={key}>
          <input type="radio" name="unity-self-test" value={key} aria-label={scenarios[key][0]} checked={scenario === key} onChange={() => setScenario(key)} />
          <span><strong>{scenarios[key][0]}</strong><small>{scenarios[key][1]}</small></span>
        </label>)}
      </div>
      {data.selfTest && <div className="uv-alert">开始新自检会清理上次自检的专用目录和截图，请先保留需要的文件。</div>}
    </ConfirmDialog>}
  </>;
}

function TestImage({ step }: { step: UnitySelfTest["steps"][number] }) {
  const [expanded, show] = useState(false);
  const [failed, mark] = useState<string>();
  const image = step.imageDataUrl;
  // Never turn a disk path or a URL from the test into a renderer request.
  if (!image?.startsWith("data:image/png;base64,iVBORw0KGgo") || image === failed)
    return step.imagePath ? <div className="uv-hint">截图无法预览，可在自检目录查看。</div> : null;
  const name = step.name + "截图";
  return <>
    <button type="button" className="uv-self-thumb" aria-label={"放大" + name} onClick={() => show(true)}>
      <img src={image} alt={name} onError={() => mark(image)} />
    </button>
    {expanded && <Modal portal label={name} className="uv-self-viewer" backdropClassName="confirm-backdrop" onClose={() => show(false)}>
      <div data-dialog-grip="" className="uv-section-title"><strong>{name}</strong><button type="button" className="btn-ghost small" aria-label="关闭截图" onClick={() => show(false)}><X size={15} /></button></div>
      <img src={image} alt={name} />
    </Modal>}
  </>;
}

export function SelfTestResult({ link, test, disabled, change }: Controls & { link: HostLink; test: UnitySelfTest }) {
  const running = active(test);
  const clean = useRunConfirmation<string>(id => !disabled && !running && test.id === id);
  return <section className="uv-card uv-self-result" aria-label="插件自检" data-testid="unity-self-test-result">
    <div className="uv-section-title">
      <div className="uv-inline"><FlaskConical size={16} /><strong>插件自检 · {scenarios[test.scenario][0]}</strong>
        <span className={"settings-pill " + tone(test.state)}>{status[test.state]}</span>
      </div>
      <span>已完成 {test.completed} / {test.total} 步</span>
    </div>
    <progress aria-label="自检进度" max={Math.max(1, test.total)} value={test.completed} />
    <div role="status">{test.message}</div>
    {test.steps.length > 0 && <ol>{test.steps.map((step, index) => <li key={index}>
      <div className="uv-self-step">
        <strong>{index + 1}. {step.name}</strong>
        <span>{[step.pid && "PID " + step.pid, step.elapsedMs != null && duration(step.elapsedMs)].filter(Boolean).join(" · ")}</span>
        <span className={"settings-pill " + tone(step.state)}>{status[step.state]}</span>
      </div>
      {step.message && <div className="uv-hint">{step.message}</div>}
      <TestImage step={step} />
    </li>)}</ol>}
    <div className="uv-self-footer">
      <code>{test.directory}</code>
      <div className="uv-controls">
        {test.directory && <button type="button" className="btn-ghost small" onClick={() => void revealInExplorer(link, { path: test.directory })
          .catch(error => showToast({ text: message(error), error: true }))}><FolderOpen size={14} />打开自检目录</button>}
        {!running && <button type="button" className="btn-ghost small uv-cancel" disabled={disabled} onClick={() => clean.request(test.id)}>
          <Trash2 size={14} />清理自检</button>}
      </div>
    </div>
    <div className="uv-hint">仅用于诊断插件。自检目录和截图保留到下次自检或手动清理。</div>
    {clean.choice && <ConfirmDialog danger testId="unity-self-test-clean" title="清理本次自检？" action="确认清理" onCancel={clean.clear}
      onConfirm={() => clean.submit(id => change({ action: "clean-self-test", id }))}>
      <p className="uv-self-copy">将删除本次自检目录及其中的截图和日志。业务工程与正式验收证据不受影响。</p>
      <code className="uv-self-copy">{test.directory}</code>
    </ConfirmDialog>}
  </section>;
}
