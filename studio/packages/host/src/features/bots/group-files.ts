import { isUtf8 } from "node:buffer";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { projectEntry } from "./group-directories.js";
import { memoryCredential } from "../../core/memory-privacy.js";

const generated = new Set(["dist","build","out","coverage","target","vendor","bin","artifacts","intermediate","saved"]);
const sensitive = /(?:^|[._-])(?:env|private|secrets?|credentials?|auth|passwords?|tokens?|keystore|keys?|certs?|id_rsa|id_ed25519|kubeconfig|appsettings\.production)(?:[._-]|$)|\.(?:pem|pfx|p12|jks|kdbx|key|db|sqlite\d?)$/i;
const textFile = /\.(?:[cm]?[jt]sx?|cs|shader|hlsl|cginc|lua|py|java|kt|swift|go|rs|cpp|cc|c|h|hpp|m|mm|php|rb|vue|svelte|html?|css|s[ac]ss|less|xml|toml|jsonc?|ya?ml|ini|cfg|config|mdx?|txt|proto|sql|gradle|sh|ps1|asmdef|gd|dart)$/i;
const privateText = /-----BEGIN [^\r\n]*PRIVATE KEY|(?:api[_-]?key|access[_-]?key|password|passwd|token|secret|authorization|connectionstring)["']?\s*[:=]\s*["']?\S{6,}|(?:bearer\s+|sk-|gh[pousr]_)[\w.-]{12,}|:\/\/[^\s/]+:[^\s/]+@/i;

function allowed(name:string) {
  return projectEntry(name) && !generated.has(name.toLowerCase()) && !sensitive.test(name);
}

export function visibleProjectPath(path:string) {
  return path.length <= 280 && path.split("/").every(part=>!!part && allowed(part));
}

export function readableSource(path:string) {
  return visibleProjectPath(path) && textFile.test(path);
}

export function safeText(text:string) {
  return !privateText.test(text) && !text.includes("\0");
}

/** Project evidence may be shown in a receipt and sent to an isolated tool turn. */
export function safeEvidence(text:string) {
  return safeText(text) && !memoryCredential.test(text);
}

export async function checkedRoot(path:string) {
  if (!isAbsolute(path)) throw new Error("项目路径无效。");
  const base = resolve(path);
  const info = await lstat(base);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(base,await realpath(base))) throw new Error("项目目录已变化。");
  return info;
}

// Only names enumerated by the host can reach open(). Verify the opened handle too, including hard links.
async function readText(base:string, name:string) {
  const path = join(base,name);
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > 512*1024 || relative(path,await realpath(path))) return;
  const handle = await open(path,"r");
  try {
    const after = await handle.stat();
    if (before.ino !== after.ino || before.dev !== after.dev || after.nlink !== 1 || after.size !== before.size || relative(path,await realpath(path))) return;
    const buffer = Buffer.alloc(after.size);
    const {bytesRead} = await handle.read(buffer,0,buffer.length,0);
    if (bytesRead !== buffer.length || !isUtf8(buffer)) return;
    const text = buffer.toString("utf8");
    if (safeText(text)) return text;
  } finally { await handle.close(); }
}

export type Inspection = { report:string; excerpts?:string[]; blocked?:boolean };

function snippet(path:string, text:string, terms:string[]) {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex(line=>terms.some(term=>line.toLowerCase().includes(term)));
  const start = Math.max(0,index-8);
  const body = lines.slice(start,start+65).map((line,i)=>(start+i+1)+" "+line.slice(0,400)).join("\n").slice(0,3200);
  return {match:index>=0, section:path+" L"+(start+1)+"\n"+body};
}

/** One disposable, cancellable search per question. The selector never supplies filesystem arguments. */
export async function inspectFiles(base:string, words:string[], content:boolean, check:()=>void,
  follow?:(evidence:Inspection)=>Promise<string>, signal?:AbortSignal):Promise<Inspection> {
  const terms = words.map(word=>word.replaceAll("\\","/").toLowerCase());
  const queue = [""];
  const files:{name:string;score:number}[] = [];
  let remaining = 24000, partial = false;
  for (let i=0;i<queue.length;i++) {
    signal?.throwIfAborted();
    if (i%32===0) check();
    if (!remaining || i>=1800) { partial=true; break; }
    const prefix = queue[i]!;
    const path = join(base,prefix);
    try {
      const before = await checkedRoot(path);
      const dir = await opendir(path);
      try {
        const after = await checkedRoot(path);
        if (before.ino!==after.ino || before.dev!==after.dev) throw new Error();
        while (remaining>0) {
          signal?.throwIfAborted();
          const entry = await dir.read();
          if (!entry) break;
          remaining--;
          if (entry.isSymbolicLink() || !allowed(entry.name)) continue;
          const name = prefix+entry.name;
          if (name.length>280) { partial=true; continue; }
          if (entry.isDirectory()) queue.push(name+"/");
          else if (entry.isFile()) {
            const lower = name.toLowerCase();
            const score = Math.max(...terms.map(term=>lower===term ? 5 : lower.endsWith("/"+term) ? 4 :
              entry.name.toLowerCase().includes(term) ? 3 : lower.includes(term) ? 2 : 0));
            if (score || content && readableSource(name)) files.push({name,score});
          }
        }
      } finally { await dir.close(); }
    } catch (error) {
      if (!prefix) throw error;
      partial = true;
    }
  }
  check();
  // Keep exact requests intact. For broad feature questions, spend the bounded read budget on implementation first.
  const doc = (name:string)=>Number(/\.(?:mdx?|txt)$/i.test(name));
  files.sort((a,b)=>b.score-a.score || (content ? doc(a.name)-doc(b.name) : 0) || a.name.localeCompare(b.name));
  if (!content) {
    const listed = files.slice(0,12).map(f=>"- \x60"+f.name+"\x60");
    return {report:(listed.length ? "匹配的项目文件" : "在可查范围内未找到匹配文件。")+
      (partial || !remaining || files.length>12 ? "（仅列部分结果，未查全）":"")+"\n"+listed.join("\n")};
  }
  const excerpts:string[] = [], names:string[] = [];
  const exact=files.filter(f=>f.score>=4);
  let reads=0, chars=0;
  for (const {name,score} of exact.length ? exact : files) {
    if (!readableSource(name)) continue;
    if (reads++>=240 || chars>=6*1024*1024 || excerpts.length>=4) { partial=true; break; }
    check();
    const text = await readText(base,name).catch(()=>undefined);
    if (!text) continue;
    chars+=text.length;
    const {match,section}=snippet(name,text,terms);
    if (!score && !match) continue;
    names.push("\x60"+name+"\x60");
    excerpts.push(section);
  }
  check();
  // One optional second pass over the same inventory. Only an identifier present in the first excerpts is eligible.
  if (follow && excerpts.length) {
    const symbol=(await follow({report:"初步定位："+names.join("、"),excerpts})).trim();
    check();
    if (/^[a-zA-Z_][a-zA-Z_0-9]{2,79}$/.test(symbol) && excerpts.some(s=>s.slice(s.indexOf("\n")).includes(symbol))) {
      const key=symbol.toLowerCase();
      const related=files.filter(f=>readableSource(f.name) && !names.includes("\x60"+f.name+"\x60"));
      related.sort((a,b)=>Number(b.name.toLowerCase().includes(key))-Number(a.name.toLowerCase().includes(key)));
      const found=excerpts.length;
      for (const {name} of related) {
        if (reads++>=320 || chars>=8*1024*1024 || excerpts.length>=found+2) { partial=true; break; }
        check();
        const text=await readText(base,name).catch(()=>undefined);
        if (!text) continue;
        chars+=text.length;
        if (!text.includes(symbol)) continue;
        names.push("\x60"+name+"\x60");
        excerpts.push(snippet(name,text,[key]).section);
      }
      if (found===excerpts.length) partial=true;
    }
  }
  check();
  const note=partial || !remaining ? "（检索范围受限）":"";
  return excerpts.length ? {report:"已查看工作区片段"+note+"："+names.join("、"),excerpts} :
    {blocked:true,report:"在可读的项目文本中未找到匹配片段"+note+"。"};
}
