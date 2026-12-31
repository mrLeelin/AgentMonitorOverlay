import { git, probeGitHead } from "../repository/git.js";
import { readableSource, safeText, type Inspection } from "./group-files.js";
import type { ProjectQuery } from "./group-intent.js";

type Query = Extract<ProjectQuery,{kind:"git"|"diff"}>;

function display(value:string, limit=140) {
  if (!safeText(value)) return "已隐藏敏感内容";
  return "\x60"+value.replace(/[\x00-\x1f\x60\x7f\u202a-\u202e\u2066-\u2069]/gu," ").slice(0,limit)+"\x60";
}

/** Fixed, local operations. In particular, neither commit messages nor the model supply revision arguments. */
export async function inspectGit(path:string, query:Query, check:()=>void):Promise<Inspection> {
  const run = (...args:string[])=>{
    check();
    return git(path,["--no-pager","-c","core.fsmonitor=false","-c","log.showSignature=false",...args],
      2*1024*1024,8000,{...process.env,GIT_NO_LAZY_FETCH:"1"});
  };
  const head = await probeGitHead(path,5000);
  check();
  if (head.state==="non-git") return {blocked:true,report:"此项目不在 Git 工作区中，无法查询提交。"};
  if (head.state==="unavailable") return {blocked:true,report:"无法读取本地 Git 状态，请检查仓库和 Git 是否可用。"};
  const today = query.kind==="git" && query.today;
  const limit = query.kind==="git" ? query.limit ?? 3 : 10;
  const log = head.head ? await run("log","--no-color","--no-decorate","--no-notes","--no-renames",
    "-n"+(limit+1),"--format=%H%x00%an%x00%cI%x00%s","-z",...(today?["--since-as-filter=midnight"]:[]),head.head,"--",".") : "";
  const fields = log.split("\0");
  const commits = [];
  for(let i=0;i<fields.length-1;i+=4) {
    const [sha,author,date,subject]=fields.slice(i,i+4);
    if (!sha || !/^[a-f0-9]{40,64}$/.test(sha) || !date || !author || subject===undefined) throw new Error("提交信息不可用。");
    commits.push({sha,author,date,subject});
  }
  if (query.kind==="git") {
    const raw = await run("status","--porcelain=v2","--branch","-z","--untracked-files=all","--no-renames","--ignore-submodules=all","--",".");
    const rows = raw.split("\0").filter(Boolean);
    const header = (key:string)=>{
      const prefix="# branch."+key+" ";
      return rows.find(r=>r.startsWith(prefix))?.slice(prefix.length);
    };
    const oid = header("oid");
    if (oid!==(head.head ?? "(initial)")) throw new Error("查询期间提交发生变化。");
    const branch = header("head");
    const counts = /^\+(\d+) -(\d+)$/.exec(header("ab")??"");
    const changes = rows.filter(r=>!r.startsWith("# "));
    const newFiles = changes.filter(r=>r.startsWith("? ")).length;
    const where = branch==="(detached)" ? "当前处于分离 HEAD" : "当前分支 "+display(branch??"未知");
    const sync = counts ? "相对本地上游记录领先 "+counts[1]+"、落后 "+counts[2]+" 个提交，未联网刷新。" :
      header("upstream") ? "无法核对上游状态。" : "未设置上游，无法判断是否已推送。";
    const history = !head.head ? "尚无提交。" : !commits.length ? (today?"今天":"")+"没有涉及本项目的提交。" :
      (today?"今天":"")+"有涉及本项目的提交。"+(commits.length>limit?"以下仅列最近 "+limit+" 条。":"");
    const list=commits.slice(0,limit).map(c=>"- "+display(c.sha.slice(0,8))+" "+c.date.slice(0,16).replace("T"," ")+" "+display(c.author,60)+" "+display(c.subject));
    return {report:[where+"，"+history,list.join("\n"),"工作区有 "+changes.length+" 个未提交文件（含 "+newFiles+" 个未跟踪文件）。"+sync].filter(Boolean).join("\n\n")};
  }

  const working = query.revision==="working";
  const matching = query.revision==="latest" ? commits.slice(0,1) : commits.slice(0,10).filter(c=>c.sha.startsWith(query.revision.toLowerCase()));
  if (!head.head || !working && matching.length!==1)
    return {blocked:true,report:"没有找到唯一对应的提交。请指定本项目最近十条提交中的短哈希。"};
  const sha = working ? head.head : matching[0]!.sha;
  const common = ["--no-ext-diff","--no-textconv","--no-renames","--ignore-submodules=all","--relative"];
  const args = working ? ["diff",...common] : ["diff-tree","--root","--no-commit-id","-r",...common];
  const files = (await run(...args,"--name-only","-z",sha,"--",".")).split("\0").filter(Boolean);
  const selected = files.filter(readableSource).slice(0,5);
  const excerpts:string[] = [], names:string[] = [];
  for (const name of selected) {
    const diff = await run(...args,"-p","-U3",sha,"--",name);
    if (!diff.includes("\n@@") || !safeText(diff)) continue;
    names.push(display(name,280));
    excerpts.push(diff.slice(0,3200));
  }
  const subject = working ? "工作区相对当前提交的已跟踪改动" : "提交 "+display(sha.slice(0,8));
  return excerpts.length ? {report:"已查看"+subject+"的差异片段："+names.join("、")+(files.length>names.length?"（部分文件未展示）":""),excerpts} :
    {blocked:true,report:subject+"没有可展示的文本差异，未作代码判断。"};
}
