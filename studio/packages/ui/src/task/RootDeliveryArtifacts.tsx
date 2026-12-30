import { useState } from "react";
import type { OutcomeGroup, OutcomePreview, TaskResult } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { attachmentUrl } from "../lib/attachments.js";
import { Markdown } from "../lib/markdown.js";
import { Modal } from "../lib/Modal.js";
import { frameDoc } from "../viewer/passages.js";

const EMPTY: OutcomeGroup[] = [];
const SNAPSHOT_CSP = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:\">";

export function RootDeliveryArtifacts({ link, result }: { link: HostLink; result: Pick<TaskResult, "taskId" | "id"> }) {
  const [preview, setPreview] = useState<OutcomePreview>();
  const [loading, setLoading] = useState<string>();
  const [listError, setListError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [groups, , reload] = useLiveResource({
    load: () => call(link, "POST /api/outcomes/list", {}, { taskId: result.taskId, resultId: result.id }).then(rows => { setListError(""); return rows; }),
    initial: EMPTY,
    onError: err => setListError(err instanceof Error ? err.message : String(err)),
  }, [link, result.taskId, result.id]);
  const versions = groups.flatMap(group => group.versions.filter(version => version.resultId === result.id && !version.removed && !version.decision).map(version => ({ path: group.path, version })));
  if (!versions.length && !listError && !previewError) return null;

  async function open(path: string, versionId: string) {
    setLoading(versionId);
    setPreviewError("");
    try {
      const value = await call(link, "POST /api/outcomes/preview", {}, { taskId: result.taskId, path, versionId });
      if (value.version.resultId !== result.id || value.version.id !== versionId) throw new Error("交付产出的版本已变化，请重新读取。");
      setPreview(value);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(undefined);
    }
  }

  return <div>
    {listError && <p className="side-note" role="alert">产出读取失败 · {listError} <button type="button" className="link-btn" onClick={reload}>重新读取</button></p>}
    {previewError && <p className="side-note" role="alert">产出打开失败 · {previewError}</p>}
    {versions.length > 0 && <div className="root-review-artifacts" aria-label="交付产出">
      {versions.map(({ path, version }) => <button type="button" className="btn-ghost small" key={version.id} title={path} disabled={!!loading}
        onClick={() => void open(path, version.id)}>{loading === version.id ? "正在打开…" : path.split(/[\\/]/).at(-1)}</button>)}
    </div>}
    {preview && <Modal portal label="交付产出" className="root-review-artifact-modal" backdropClassName="root-review-artifact-backdrop" onClose={() => setPreview(undefined)}>
      <h3 className="modal-title">{preview.source.path.split(/[\\/]/).at(-1)}</h3>
      {preview.image ? <img src={attachmentUrl(link, preview.image)} alt="交付产出" />
        : preview.version.kind === "html" ? <iframe sandbox="allow-scripts" title="交付 HTML" srcDoc={frameDoc(SNAPSHOT_CSP + (preview.text ?? ""))} />
          : <Markdown source={preview.text ?? ""} />}
      <button type="button" className="btn-ghost small" onClick={() => setPreview(undefined)}>关闭</button>
    </Modal>}
  </div>;
}
