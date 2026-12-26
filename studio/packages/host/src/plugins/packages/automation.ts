import type { automationOperations } from "../automation.js";
import type { InternalPlugin } from "../sdk.js";
import type { CheckLine } from "@amo-studio/protocol";

const plugin: InternalPlugin<keyof typeof automationOperations> = {
  id: "automation", version: "1.0.0", apiVersion: 1,
  handlers: {
    "automation.delivery"({ criteria, verification }) {
      const lines = criteria.map<CheckLine>(c => ({
        title: c.criterion, detail: c.detail.trim() || "未提供对应依据",
        state: c.status === "failed" ? "有问题" : c.status === "verified" && c.detail.trim() ? "通过" : "未验证",
      }));
      if (!lines.length) lines.push({ title: "缺少逐项完成标准", detail: verification.replace(/\s+/gu, " ").trim().slice(0, 500) || "未提供验证说明", state: "未验证" });
      return lines;
    },
    "automation.screen"({ criteria, title, summary, verification, snapshots }) {
      const ui = /界面|页面|截图|布局|弹窗|按钮|视口|屏幕|面板|\bUI\b|\d+\s*[x×]\s*\d+/iu;
      const lines: CheckLine[] = [];
      const targets = criteria.filter(c => ui.test(c.criterion + " " + c.detail));
      if (!targets.length && ui.test(title + " " + summary + " " + verification))
        targets.push({ criterion: "本次界面改动", detail: verification, status: "unverified" });
      for (const c of targets) {
        const text = c.criterion + " " + c.detail;
        const dimensions = [...text.matchAll(/(\d+)\s*[xX×]\s*(\d+)/g)].map(m => m[1] + "×" + m[2]);
        const states = text.match(/浅色|深色|暗色|亮色|展开|收起|空态|加载中|悬停|选中|禁用|错误态/g) ?? [];
        const missing: string[] = [];
        for (const d of new Set(dimensions.length ? dimensions : [""])) for (const state of new Set(states.length ? states : [""])) {
          if (!snapshots.some(s => (!d || s.size === d) && (!state || s.name.includes(state)) && (text.includes(s.name) || !!state)))
            missing.push([d, state].filter(Boolean).join(" ") || "对应截图");
        }
        if (missing.length) lines.push({ title: c.criterion, state: "未验证", detail: "本版缺少可对应的截图 · " + missing.join("、") +
          (snapshots.length ? "。已附 " + snapshots.map(s => s.name + " " + (s.size ?? "尺寸待核对")).join("、") : "") });
      }
      return lines;
    },
    "automation.failures"({ steps }) {
      const attempts: number[] = [];
      for (const [i, item] of steps.entries()) {
        if (item.kind === "failed") attempts.push(i);
        else if (item.kind === "reset" || attempts.length && steps[attempts.at(-1)!]!.step === item.step) attempts.length = 0;
      }
      const last = attempts.at(-1);
      if (last === undefined) return null;
      let n = attempts.length - 1;
      while (n > 0 && steps[attempts[n - 1]!]!.step === steps[last]!.step) n--;
      return n === attempts.length - 1 ? null : { first: attempts[n]!, last, count: attempts.length - n };
    },
    "automation.parallel"({ parts }) {
      const files = new Set(parts.filter(p => p.status === "record").map(p => p.file));
      return parts.flatMap((p, i) => files.has(p.file) && (p.status === "other" || p.status === "overlap" || p.status === "stale" && p.own) ? [i] : []);
    },
    "automation.daily"({ resolved, today }) {
      return resolved.flatMap((at, i) => !at || new Date(at).toDateString() === today ? [i] : []);
    },
    "automation.patrol"({ items, itemCount, inactive, review, reviewCount, jobs, open, handled }) {
      const beforeGit: string[] = [], afterGit: string[] = [];
      const list = (rows: string[]) => rows.map(row => "- " + row).join("\n");
      if (itemCount) beforeGit.push(`你还没结束的事项（共 ${itemCount} 个）：\n${list(items)}` +
        (itemCount > items.length ? `\n……其余 ${itemCount - items.length} 个用 bot_item_list 看` : ""));
      if (inactive.length) beforeGit.push("长期没有更新的任务，请核对等待条件，已有同类建议时不要重复提交。\n" + list(inactive));
      if (reviewCount) afterGit.push(`待审阅的任务（共 ${reviewCount} 个，是否已正式交付以原卡为准）：\n${list(review)}`);
      if (jobs.length) afterGit.push("待处理的猩球工单：\n" + list(jobs));
      if (open.length) afterGit.push("你已经提过、用户还没处理的建议（同一件事用原标题再提交就是更新，不要换个说法另提）：\n" + list(open));
      if (handled.length) afterGit.push("用户两周内采纳或忽略过的建议（不要再提）：\n" + list(handled));
      const guidance = (itemCount ? "先看你的事项：等的东西到了就用 bot_item_set 改回进行中，做完了标完成；用户的留言用 bot_item_list 看。等你决定的事项在等用户回答，不要替用户定。" : "") +
        "发现需要用户关注或值得做的事，用 bot_suggest 逐条提交建议（一件事一条：标题、原因、建议做法、相关链接）；建议会显示在你的主页，由用户决定采纳或忽略。没有值得提的就不用提交。";
      return { beforeGit, afterGit, guidance };
    },
  },
};
export default plugin;
