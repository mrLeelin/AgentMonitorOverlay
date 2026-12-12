import { ComposerToolIcon } from "../attach/ComposerToolIcon.js";
import "./goal.css";

export function GoalTag({ onCancel, disabled }: { onCancel(): void; disabled: boolean }) {
  return <button type="button" className="goal-tag" aria-label="取消目标模式" title="取消目标模式，保留输入的内容" disabled={disabled} onClick={onCancel} data-testid="goal-tag">
    <ComposerToolIcon name="goal" size={16} />目标<ComposerToolIcon name="close" size={13} />
  </button>;
}
