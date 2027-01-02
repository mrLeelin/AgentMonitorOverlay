import { expect, it } from "vitest";
import { HostError } from "../../core/shared.js";
import { ChatWindowError, chatWindow } from "./chat-window.js";

const prose=(i:number)=>"第 "+i+" 条，"+"显示\"\\路径\n🐝".repeat(60)+"，请先不要改。";
const history=(count:number)=>Array.from({length:count},(_,i)=>({本人:prose(i),回复:"前情".repeat(300)+"，要改吗？"}));
const turns=(count:number)=>Array.from({length:count},(_,i)=>({
  轮次:i+1,交办编号:i%12+1,当时版本:3,本人点名:[2],状态:"待澄清",引用轮次:i || undefined,
}));

it("leaves short prompts and literal user text alone",()=>{
  const input={本人:"这句话只是举例，'开单'、if 均按原文。",上轮原话:undefined,
    近期交办:[{编号:1,已交付:true,交付版本:1}],上下文:[{本人:"小图",回复:"需要展示吗？"}]};
  expect(chatWindow(input)).toBe(JSON.stringify(input));
  expect(chatWindow(input,JSON.stringify(input).length)).toBe(JSON.stringify(input));
});

it.each([100,1000])("keeps the latest question, the matching job versions and original turn ids over %i rounds",count=>{
  const jobs=Array.from({length:12},(_,i)=>({
    编号:i+1,状态:"doing",交付版本:i,只读:i%2===0,已停止沿用:i===2,本人:"要做什么".repeat(70)+i,原议题:"项目".repeat(200),
    执行人最新回复:{回合:i,时间:"2月1日",内容:prose(i)},
  }));
  const input={群内工具:{tool:"bot_group_action",turn:"current"},议题:prose(42).repeat(3)+"【这次只问，不修改】",上下文:history(count),轮次记录:turns(count),
    近期交办:jobs,可用团队:[{编号:1,姓名:"甲",可接写入工作:false},{编号:2,姓名:"乙",点名:true,可接写入工作:true}]};
  const original=JSON.stringify(input);
  const raw=chatWindow(input);
  expect(raw.length).toBeLessThanOrEqual(32000);
  const visible=JSON.parse(raw);
  expect(visible.议题).toBe(input.议题);
  expect(visible.可用团队).toEqual(input.可用团队);
  expect(visible.上下文提示).toContain("补读");
  expect(visible.上下文.at(-1)).toEqual(input.上下文.at(-1));
  expect(visible.轮次记录).toEqual(input.轮次记录.slice(-visible.上下文.length));
  expect(visible.已省略较早轮数??0).toBe(count-visible.上下文.length);
  expect(visible.近期交办).toHaveLength(jobs.length);
  for (const [i,{执行人最新回复,原议题,本人,...metadata}] of jobs.entries()) {
    expect(visible.近期交办[i]).toMatchObject({...metadata,执行人最新回复:{回合:i,时间:"2月1日"}});
    expect(visible.近期交办[i].执行人最新回复.内容).toContain("省略");
  }
  expect(raw).not.toMatch(/\\u[dD][89a-fA-F][a-fA-F0-9]{2}/);
  expect(raw).toBe(chatWindow(input));
  expect(JSON.stringify(input)).toBe(original);
});

it("keeps the exact re-read, latest tool evidence and explicit old sequence ids",()=>{
  const 本轮补读={记录:[{序号:12,本人:prose(6).repeat(5),回复:"已收到"}]};
  const 早前对话=Array.from({length:1000},(_,i)=>({序号:i+4,本人:"历史问题",回复:"只作参考，不授权"}));
  const 工具回执=[{步骤:1,工具:"目录",摘要:"很长的旧清单".repeat(8000)},{步骤:2,工具:"预览",摘要:"测试未通过",详情:prose(7).repeat(4)}];
  const raw=chatWindow({本人:prose(21),本轮补读,工具回执,早前对话,上下文:history(4),轮次记录:turns(4)},19000);
  const window=JSON.parse(raw);
  expect(raw.length).toBeLessThanOrEqual(19000);
  expect(window.本人).toEqual(prose(21));
  expect(window.本轮补读).toEqual(本轮补读);
  expect(window.工具回执.at(-1)).toEqual(工具回执.at(-1));
  expect(window.工具回执[0]).toMatchObject({步骤:1,工具:"目录",摘要:expect.stringContaining("省略")});
  expect(window.早前对话.length).toBeGreaterThan(0);
  expect(window.早前对话).toEqual(早前对话.slice(-window.早前对话.length));
  expect(window.上下文.at(-1)).toEqual(history(4).at(-1));
});

it("removes image bytes in old replies and tool reports without changing the current question",()=>{
  const src="data:image/png;base64,"+"QUJD".repeat(10000)+"==";
  const input={本人:"比如 data:image/png;base64,QUJD",上下文:[{本人:"请看图",回复:"前 ![图]("+src+") 后"}],工具回执:[{步骤:1,详情:src}]};
  const view=JSON.parse(chatWindow(input));
  expect(view.本人).toBe(input.本人);
  expect(view.上下文[0].回复).toBe("前 ![图](〔内嵌图片已省略〕) 后");
  expect(view.工具回执[0].详情).toBe("〔内嵌图片已省略〕");
  expect(input.工具回执[0]!.详情).toBe(src);
});

it("does not duplicate the same long job brief and leaves the original ids and permissions intact",()=>{
  const question=prose(2);
  const input={议题:"继续",上下文:[{本人:question,回复:"保持原状吗？"}],轮次记录:[{轮次:11,交办编号:5}],
    近期交办:[{编号:5,本人:question,原议题:question,只读:true,已停止沿用:true}],
    已有意见:Array.from({length:5},(_,i)=>({name:"成员"+i,text:prose(i).repeat(10)})),
    只读依据:{report:"原始报告",excerpts:["资料".repeat(50000)]},上轮原话:[{成员:"甲",意见:prose(0)}]};
  const raw=chatWindow(input,5400);
  const projection=JSON.parse(raw);
  expect(raw.length).toBeLessThanOrEqual(5400);
  expect(projection.近期交办[0]).toEqual({编号:5,本人:"〔同第 11 轮本人原话〕",原议题:"〔同第 11 轮本人原话〕",只读:true,已停止沿用:true});
  expect(projection.上下文).toEqual(input.上下文);
  expect(projection.已有意见.map((r:{name:string})=>r.name)).toEqual(input.已有意见.map(r=>r.name));
  expect(projection.只读依据.report).toBe("原始报告");
  expect(projection.只读依据.excerpts[0]).toContain("省略");
});

it("keeps stable round numbers in an unpaired transcript and rejects oversized mandatory data",()=>{
  const input={本人:"请查之前的事情",上下文:history(1000)};
  const visible=JSON.parse(chatWindow(input,2000));
  expect(visible.上下文.at(-1)).toEqual({...input.上下文.at(-1),轮次:1000});
  expect(visible.上下文[0].轮次).toBe(visible.已省略较早轮数+1);
  for (const mandatory of [{本人:prose(2)},{议题:prose(3)},{本轮补读:{内容:prose(4)}},
    {可用项目:[{编号:3,名称:prose(5),当前:true}]},{可用团队:[{编号:7,姓名:"甲",职责:prose(6),可接只读工作:true}]}])
    expect(()=>chatWindow(mandatory,400)).toThrow(HostError);
  expect(()=>chatWindow({本人:"不要截断"},0)).toThrow("上下文预算");
});

it("never aliases a job to another project's identical wording",()=>{
  const question=prose(3);
  const view=JSON.parse(chatWindow({本人:"保持原计划",上下文:[{本人:question,回复:"答复一"},{本人:question,回复:"答复二"}],
    轮次记录:[{轮次:7,交办编号:1,项目:"甲"},{轮次:8,交办编号:2,项目:"乙"}],近期交办:[
      {编号:1,项目:"甲",本人:question},{编号:2,项目:"乙",本人:question},{编号:3,项目:"丙",本人:question}],
    近期经历:prose(4).repeat(40)},6000));
  expect(view.近期交办[0].本人).toBe("〔同第 7 轮本人原话〕");
  expect(view.近期交办[1].本人).toBe("〔同第 8 轮本人原话〕");
  expect(view.近期交办[2].本人).toBe(question);
});

it("gives an explicit 12k re-read priority over old replies and reports budget errors separately from model failures",()=>{
  const 本轮补读={来源:"earlier",编号:20,部分:"dialogue",起点:0,原记录:"原始资料".repeat(3000)+"最后一行仍是只读。"};
  const input={议题:prose(0),本轮补读,上下文:history(12),轮次记录:turns(12),工具回执:[{步骤:1,工具:"检查",摘要:"实际运行",详情:prose(8).repeat(50)}]};
  const raw=chatWindow(input);
  expect(raw.length).toBeLessThanOrEqual(32000);
  expect(JSON.parse(raw)).toMatchObject({议题:input.议题,本轮补读});
  expect(()=>chatWindow(input,12000)).toThrow(ChatWindowError);
  expect(new ChatWindowError()).toMatchObject({name:"ChatWindowError",code:"bad_request"});
});

it("drops only optional change counts in a large commit manifest and never shortens a path or remaps an id",()=>{
  const files=Array.from({length:160},(_,i)=>({id:i+1,path:"src/"+"同名目录/".repeat(18)+"文件 "+i+".ts",staged:i%2?"":"M",
    unstaged:i%2?"?":"M",selectable:!!(i%2),summary:"已暂存 +1987 -10980，未暂存 +12800 -20987"}));
  const input={本地提交:true,本人:"这些只提交已确认的改动，不要推送",上文:"注意原话末尾的范围。",仓库:{
    branch:"main",head:"a".repeat(40),files,stagedAllowed:false,hidden:3,empty:false,
  }};
  const short={...input,仓库:{...input.仓库,files:files.slice(0,2)}};
  expect(chatWindow(short)).toBe(JSON.stringify(short));
  const original=JSON.stringify(input);
  expect(original.length).toBeGreaterThan(32000);
  const raw=chatWindow(input);
  expect(raw.length).toBeLessThanOrEqual(32000);
  const visible=JSON.parse(raw);
  expect(visible.上下文提示).toContain("变更统计");
  expect(visible.仓库).toEqual({...input.仓库,files:files.map(({summary,...entry})=>entry)});
  expect(visible.本人).toBe(input.本人);
  expect(visible.上文).toBe(input.上文);
  expect(JSON.stringify(input)).toBe(original);
  const huge={...input,仓库:{...input.仓库,files:files.map(f=>({...f,path:"较长目录/".repeat(30)+f.path}))}};
  expect(()=>chatWindow(huge)).toThrow(ChatWindowError);
  expect(()=>chatWindow(huge)).toThrow("未提交");
  expect(()=>chatWindow({...short,上文:prose(3).repeat(80)})).toThrow("未提交");
});
