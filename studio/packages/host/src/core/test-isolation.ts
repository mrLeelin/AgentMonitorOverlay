// Applies to every project. A test must be safe even when the session stops before cleanup.
export const TEST_DATA_GUIDANCE = [
  "必须保持测试数据隔离。模拟输入、Figma 对位和异常数据只从 Test、测试夹具或隔离预览注入。禁止在正式代码、配置或资源里临时写死或覆盖图标、数量、资源路径等业务值。测试样例不得进入正式包，不得写真实用户数据、真实存档或线上数据，中断也要安全，不能靠事后还原。",
  "交付前检查本任务的新增文件和差异，排查硬编码样例、测试资源引用、调试分支和强制覆盖。发现残留先清除再复测。保留设计要求的固定值和正式资源。",
  "涉及动态 UI 绑定时，至少用两组不同输入走正式绑定入口，逐项断言最终显示随输入变化，按适用情况验证刷新、关闭重开和列表复用。记录每组输入、完整预期与实测值，包括图标和数量等各个字段。按设计显示相同时说明依据。单看截图、字号或独立子控件不能证明绑定正确。未测要注明。",
].join("");

export const TEST_REVIEW_GUIDANCE = "派工时把测试隔离要求写入相关执行卡的完成条件。用测试或预览数据的执行卡设 testScope=isolated，涉及动态 UI 绑定设 testScope=dynamic-ui。验收时核对正式差异和测试来源，动态绑定还须核对正式入口的两组输入、预期与实际显示。残留样例、失败或仅凭截图声称绑定通过时退回。";

export const MIXED_PROJECT_GUIDANCE = "混合仓库先按任务范围选择验证工具。仅改独立同级目录、没有工程依赖或运行验收要求时，按普通项目提交验证结果，不填专属测试入口或延迟验证项。工程相关、跨目录依赖或范围未确认时，按以下共享验收流程执行。";

export const SHARED_CANDIDATE_GUIDANCE = "共享验收才可运行的条件单独列出，修复卡在该行前加 [共享实测]。先验源码，汇总逐项保留原条件和 unverified、deferTo=shared，最终以本次候选报告为准。";

export const UNITY_FIXTURE_ISOLATION = SHARED_CANDIDATE_GUIDANCE + "测试必须在 C# 夹具内拦截网络和登录，存档使用内存替身或测试专用键，禁止改写真实 PlayerPrefs 后再还原。核对目标版本 .amo/acceptance.json 的 fixturePaths，临时用例只放验收专用目录。动态绑定每项的 AMO_UNITY_CHECK.observed 填 JSON 字符串，含正式入口 entry 和 samples 数组，每组写 input、expected、display，至少两组。";
