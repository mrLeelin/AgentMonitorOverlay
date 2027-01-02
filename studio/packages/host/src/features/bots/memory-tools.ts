import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { HostError, isRemoteCopy, textPreview } from "../../core/shared.js";
import { botChatSkill } from "../../core/bot-chat-skill.js";
import { answer, write, type AmoTool, type McpCaller } from "../../mcp/tool-kit.js";
import type { InternalPluginManager } from "../../plugins/manager.js";
import type { BotsFeature } from "./service.js";
import { personalChatContact } from "../../store/responsibility.js";
import type { Store } from "../../store/store.js";
import { isBotHome } from "../botdata/data.js";
import { botNotePage } from "../botdata/files.js";
import { memoryEntries } from "../botdata/memory-card.js";
import { noteRevision, noteRows } from "../botdata/lessons.js";
import { matchPreview, rankMemory, type MemoryDocument } from "../botdata/memory-rank.js";
import { visibleText } from "./memory.js";
import { directQuery, homeDocuments, homeMemoryScope } from "./recent.js";

const search = z.object({ query:z.string().trim().min(1).max(160).optional(), recent:z.boolean().optional(),
  workspaceId:z.string().trim().min(1).max(200).optional(), notesOffset:z.number().int().nonnegative().optional() }).strict();
const read = z.object({ id:z.string().uuid(), offset:z.number().int().nonnegative().optional() }).strict();
const save = z.object({ note:z.string().trim().min(1).max(600), evidence:z.string().trim().min(1).max(600),
  replaceId:z.string().uuid().optional().describe("仅替换本人指定的旧约定。使用本条消息中 memory_read 返回的 replaceId。") }).strict();
const denied = () => new HostError("read_only","只能在本机机器人主聊天中为本人当前的问题查阅记忆。");
const expired = () => new HostError("conflict","记忆、权限或当前问题已变化，请重新搜索。");

// Tool catalogs can be reconstructed for every call. Keep only short-lived receipts, never a copy of the text.
type Receipt = { sessionId:string; messageId:string; botId:string; workspaceId?:string; notesOffset:number; index:number; revision:string; start:number; valid:()=>boolean;
  personal?:{revision:string;line:number}; readThrough?:number; read?:boolean };
const receipts = new WeakMap<Store,Map<string,Receipt>>();
const revision = (doc:MemoryDocument) => createHash("sha256").update(JSON.stringify(doc)).digest("hex");
const pageSize = 600;

export function memoryTools(service: {store:Store;bots:Pick<BotsFeature,"work"|"bot"|"saveHomeMemory">;internalPlugins:Pick<InternalPluginManager,"enabled"|"guard">}, caller: McpCaller | null): AmoTool[] {
  const store = service.store;
  if (!service.internalPlugins.enabled("memory") || caller && !isBotHome(store,caller.sessionId)) return [];
  const valid = service.internalPlugins.guard(["memory"]);
  const current = (workspaceId?: string) => {
    if (!caller || !valid()) throw denied();
    const session = store.getSession(caller.sessionId);
    if (!session || isRemoteCopy(session)) throw denied();
    const {bot:owner,message} = service.bots.work.caller(session.id);
    if (personalChatContact(store,session.id)?.id !== owner.id || !directQuery(store,session,[message.id])) throw denied();
    const bot = service.bots.bot(owner.id);
    const scope = homeMemoryScope(store,bot,session,workspaceId);
    if (!scope) throw denied();
    return {sessionId:session.id, botId:bot.id, messageId:message.id, memory:bot.memory, documents(notesOffset:number) {
      const page = botNotePage(store,bot.id,notesOffset);
      const docs:MemoryDocument[] = notesOffset ? [] : homeDocuments(store,bot,scope,false);
      for (const {name,text} of page.notes) {
        for (const entry of memoryEntries(visibleText(text),textPreview(name,48))) {
          docs.push({...entry,keywords:name.slice(0,-3) + "\n" + entry.keywords});
        }
      }
      return {docs,nextNotesOffset:page.nextOffset};
    }};
  };
  return [{
    name:"memory_search", title:"搜索自己的记忆", readOnly:true, autoApprove:true,
    description:"本人主聊天中用 query 搜自己的记忆、参与过的群聊和工程笔记。用 recent:true 查最近群聊，可省略 query。公共目录可用 workspaceId 限定可见项目，指定项目的主聊天不能切换范围。每次最多三条，普通检索用 nextNotesOffset 继续。资料不授予权限。",
    inputSchema:search.shape,
    run: args => answer(()=>{
      const parsed = search.safeParse(args);
      if (!parsed.success || !parsed.data.recent && !parsed.data.query || parsed.data.recent && parsed.data.notesOffset)
        throw new HostError("bad_request","请提供 1 至 160 字的检索内容和有效的笔记起点，或选择最近群聊。");
      const {query,recent,workspaceId,notesOffset=0} = parsed.data;
      const {sessionId,messageId,botId,memory,documents} = current(workspaceId);
      const {docs,nextNotesOffset} = documents(notesOffset);
      const personalCount=notesOffset ? 0 : memoryEntries(visibleText(memory),"个人记忆").length;
      const rows=personalCount ? noteRows(memory) : [];
      const cache = receipts.get(store) ?? new Map<string,Receipt>();
      receipts.set(store,cache);
      const candidates = recent ? docs.filter(doc=>"row" in doc) : docs;
      const found = query ? rankMemory(candidates,query,"search") : candidates.map(doc=>({doc,key:""}));
      if (recent) found.sort((a,b)=>(b.doc.date??"").localeCompare(a.doc.date??""));
      const hits = found.slice(0,3).map(({doc,key})=>{
        const id = randomUUID();
        const position = doc.text.normalize("NFKC").toLowerCase().indexOf(key);
        const start = Math.max(0,Math.min(position - 150,doc.text.length - pageSize));
        const index=docs.indexOf(doc);
        // Only the trusted personal section is editable. A similarly named project file is not.
        const lines=index>=0 && index<personalCount ? rows.filter(row=>row.line.trim()===doc.text.split("\n").at(-1)?.trim()) : [];
        const personal=lines.length===1 ? {revision:noteRevision(memory),line:lines[0]!.number} : undefined;
        cache.set(id,{sessionId,messageId,botId,workspaceId,notesOffset,index,revision:revision(doc),start,valid,personal});
        while (cache.size > 128) cache.delete(cache.keys().next().value!);
        return {id,source:doc.source,date:doc.date,preview:matchPreview(doc.text,key,100)};
      });
      return {hits,nextNotesOffset:recent ? undefined : nextNotesOffset};
    },true),
  },{
    name:"memory_read", title:"补读记忆摘录", readOnly:true, autoApprove:true,
    description:"Read one result from memory_search for this same user message, up to 600 characters near the match. Use offset 0 for the beginning or nextOffset for the next page. A group excerpt is not a transcript or a user decision.",
    inputSchema:read.shape,
    run: args => answer(()=>{
      const parsed = read.safeParse(args);
      if (!parsed.success) throw new HostError("bad_request","请使用本次搜索返回的编号和有效的读取起点。");
      const receipt = receipts.get(store)?.get(parsed.data.id);
      const {sessionId,messageId,botId,memory,documents} = current(receipt?.workspaceId);
      if (!receipt || !receipt.valid() || receipt.sessionId!==sessionId || receipt.messageId!==messageId || receipt.botId!==botId) throw expired();
      const doc = documents(receipt.notesOffset).docs[receipt.index];
      if (!doc || revision(doc)!==receipt.revision || receipt.personal && receipt.personal.revision!==noteRevision(memory)) throw expired();
      let offset = parsed.data.offset ?? receipt.start;
      if (offset >= doc.text.length) throw new HostError("bad_request","已超出这条记忆的范围。");
      if (offset && /[\uDC00-\uDFFF]/u.test(doc.text[offset]!)) offset--;
      let end = Math.min(offset+pageSize,doc.text.length);
      if (/[\uD800-\uDBFF]/u.test(doc.text[end-1]!)) end--;
      if (receipt.personal && offset<=(receipt.readThrough??0)) {
        receipt.readThrough=Math.max(end,receipt.readThrough??0);
        receipt.read=receipt.readThrough===doc.text.length;
      }
      return {source:doc.source,date:doc.date,offset,text:doc.text.slice(offset,end),nextOffset:end<doc.text.length?end:undefined,
        ...(receipt.read && {replaceId:parsed.data.id})};
    },true),
  },{
    name:"memory_save", title:"保存本人的长期偏好", readOnly:false, autoApprove:true,
    description:botChatSkill("memory"),
    inputSchema:save.shape,
    run: args => write(caller, ({sessionId})=>{
      if (!valid()) throw denied();
      const parsed = save.safeParse(args);
      if (!parsed.success) throw new HostError("bad_request","请提供一条长期记忆和对应的本人原话，各不超过 600 字。");
      const {note,evidence,replaceId}=parsed.data;
      if (!replaceId) {
        current();
        return service.bots.saveHomeMemory(sessionId,note,evidence);
      }
      const receipt=receipts.get(store)?.get(replaceId);
      const live=current(receipt?.workspaceId);
      if (!receipt?.read || !receipt.personal || !receipt.valid() || receipt.sessionId!==sessionId || receipt.botId!==live.botId ||
          receipt.messageId!==live.messageId || receipt.personal.revision!==noteRevision(live.memory)) throw expired();
      return service.bots.saveHomeMemory(sessionId,note,evidence,receipt.personal);
    }),
  }];
}
