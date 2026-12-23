import { TASK_TEST_SCOPES, type TaskTestScope } from "@amo-studio/protocol";

export const scopeLabel: Record<TaskTestScope, string> = { isolated: "测试数据隔离", "dynamic-ui": "动态界面绑定" };

export function TestScope({ value, change, standalone = false }: {
  value?: TaskTestScope; change(scope?: TaskTestScope): void; standalone?: boolean;
}) {
  return <label className={standalone ? "assign-project" : undefined}>测试范围{" "}
    <select className="field" value={value ?? ""} onChange={event => change(TASK_TEST_SCOPES.find(scope => scope === event.target.value))}>
      <option value="">{standalone ? "沿用任务默认方式" : "常规检查"}</option>
      {TASK_TEST_SCOPES.map(scope => <option key={scope} value={scope}>{scopeLabel[scope]}</option>)}
    </select>
  </label>;
}
