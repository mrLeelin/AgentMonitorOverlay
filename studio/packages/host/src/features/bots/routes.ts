import type { HostService } from "../../service.js";
import { replyFromChat } from "./reply-from-chat.js";
import { obj, route, type Route } from "../../http/route.js";
import { changeFolders, readFolders } from "./folders.js";
import { importOrcaBot } from "./import-link.js";
import { workSearch } from "./work-search.js";
import { team } from "./team.js";
import { discussion, returnDiscussion, sendDiscussion } from "./discussion.js";
import { Experiences } from "./experiences.js";
import { groupProjects } from "./group-policy.js";
import { HostError } from "../../core/shared.js";

export function botsRoutes(host: HostService): Route[] {
  const discussionInput = (body:unknown) => {
    if (!host.config.featureOn("botGroupWork")) throw new HostError("read_only","群聊交办已关闭。");
    return obj(body);
  };
  const source = (input:Record<string,unknown>) => host.outcomeLibrary.preview(input);
  const experience = new Experiences(host,source,raw=>host.outcomes.preview(raw));
  return [
    route("POST /api/experiences/draft",({body})=>experience.draft(obj(body))),
    route("POST /api/experiences/save",({body})=>experience.save(obj(body))),
    route("POST /api/experiences/train",({body})=>experience.train(obj(body))),
    route("POST /api/experiences/list",({body})=>experience.list(obj(body))),
    route("POST /api/experiences/skill",({body})=>experience.skill(obj(body))),
    route("POST /api/bot-discussions/preview", ({body}) => discussion(host,discussionInput(body),source).result),
    route("POST /api/bot-discussions/send", ({body}) => sendDiscussion(host,discussionInput(body),source)),
    route("POST /api/bot-discussions/return", ({body}) => returnDiscussion(host,discussionInput(body),source)),
    route("GET /api/sessions/:id/release-plans", ({params}) => host.releasePlans.history(params.id!)),
    route("POST /api/sessions/:id/release-plan", ({params,body}) => host.releasePlans.command(params.id!, obj(body))),
    route("POST /api/tasks/:id/team", ({ params, body }) => team(host, params.id!, obj(body))),
    route("POST /api/work-search", ({ body }) => workSearch(host, obj(body))),
    route("GET /api/bot-reminders", () => host.bots.work.reminders()),
    route("GET /api/bot-operations/:id/detail", ({params,query})=>host.bots.operations.records.read(params.id!,query.get("part"))),
    route("GET /api/bot-checks", () => host.checks.focus()),
    route("POST /api/bot-checks/board", ({ body }) => host.checks.dailyBoard(obj(body))),
    route("POST /api/bot-checks/change", ({ body }) => host.checks.changeBoard(obj(body))),
    route("POST /api/practices/library", ({ body }) => host.practices.library(obj(body))),
    route("POST /api/practices/copy", ({ body }) => host.practices.copy(obj(body))),
    route("POST /api/practices/save", ({ body }) => host.practices.practice(obj(body))),
    route("POST /api/outcomes/list", ({ body }) => host.outcomes.list(obj(body))),
    route("POST /api/outcomes/library", ({ body }) => host.outcomeLibrary.list(obj(body))),
    route("POST /api/outcomes/library/preview", ({ body }) => host.outcomeLibrary.preview(obj(body))),
    route("POST /api/outcomes/library/targets", ({ body }) => host.outcomeLibrary.targets(obj(body))),
    route("POST /api/outcomes/library/reference", ({ body }) => host.outcomeLibrary.reference(obj(body))),
    route("POST /api/outcomes/library/finish-draft", ({ body }) => host.outcomes.finishDraftVersion(obj(body))),
    route("POST /api/outcomes/library/conclusion", ({ body }) => host.outcomeLibrary.saveConclusion(obj(body))),
    route("POST /api/outcomes/preview", ({ body }) => host.outcomes.preview(obj(body))),
    route("POST /api/outcomes/choose", ({ body }) => host.outcomes.choose(obj(body))),
    route("POST /api/outcomes/change", ({ body }) => host.outcomes.change(obj(body))),
    route("POST /api/outcomes/plan", ({ body }) => host.outcomes.plan(obj(body))),
    route("POST /api/outcomes/continue", ({ body }) => host.outcomes.continue(obj(body))),
    route("GET /api/bots/:id/work", ({ params, query }) => host.bots.work.board(params.id!, {
      conversationReplies:true,
      search: query.get("search")?.slice(0, 200), workspaceId: query.get("workspaceId") ?? undefined,
      offset: Math.max(0, Math.floor(Number(query.get("offset")) || 0)),
    })),
    route("POST /api/bots/:id/work/follow", ({ params, body }) => host.bots.work.follow(params.id!, obj(body))),
    route("POST /api/bots/:id/work/:followId/action", ({ params, body }) => host.bots.work.action(params.id!, params.followId!, obj(body).action)),
    route("GET /api/bots/:id/work/:taskId/original", ({ params }) => host.bots.work.original(params.id!, params.taskId!)),
    route("POST /api/bots/:id/work/preview", ({ params, body }) => host.bots.work.preview(params.id!, obj(body))),
    route("POST /api/bots/:id/home-work/preview", ({ params, body }) => host.bots.work.homePreview(params.id!, obj(body))),
    route("GET /api/bots/:id/home-work/pending", ({ params, query }) => host.bots.work.pendingApproval(params.id!, query.get("sessionId"))),
    route("POST /api/bots/:id/home-work/cancel", ({ params, body }) => host.bots.work.cancelResolution(params.id!, obj(body).requestId)),
    route("GET /api/bots/:id/home-work/grants", ({ params }) => host.bots.work.homeGrants(params.id!)),
    route("POST /api/bots/:id/home-work/revoke", ({ params, body }) => host.bots.work.revokeHomeGrant(params.id!, obj(body))),
    route("POST /api/bots/:id/home-work/dispatch", ({ params, body }) => host.bots.work.dispatchHome(params.id!, obj(body), (input, record) =>
      host.transaction(() => {
        const receipt = host.botLeads.appoint(input);
        record(receipt);
        return receipt;
      }))),
    route("POST /api/bots/:id/work/dispatch", ({ params, body }) => host.bots.work.dispatch(params.id!, obj(body))),
    route("POST /api/bots/:id/work/start", ({ params, body }) => host.bots.work.start(params.id!, obj(body))),
    route("POST /api/bots/:id/work/retry", ({ params, body }) => host.bots.work.retry(params.id!, obj(body))),
    route("GET /api/bot-skills/shared", () => host.bots.sharedSkills()),
    route("PUT /api/bot-skills/shared", ({ body }) => host.bots.saveSharedSkills(obj(body).skills)),
    route("POST /api/bot-skills/catalog", ({ body }) => host.bots.skillCatalog(obj(body))),
    route("POST /api/bot-mentions", ({ body }) => host.bots.mentionMany(obj(body))),
    route("GET /api/sessions/:id/bot-topic-proposals", ({ params }) => host.bots.sessionTopicProposals(params.id!)),
    route("GET /api/bots/:id/suggestions", ({ params }) => { host.bots.bot(params.id!); return host.bots.suggestions.list(params.id!); }),
    route("POST /api/bots/:id/suggestions/:suggestionId/:action", ({ params }) => host.bots.suggestions.settle(params.id!, params.suggestionId!, params.action!)),
    route("GET /api/bots/:id/lessons", ({ params }) => host.bots.previewLessons(params.id!)),
    route("POST /api/bots/:id/lessons/:lessonId/:action", ({ params, body }) => host.bots.settleLesson(params.id!, params.lessonId!, params.action!, obj(body))),
    route("GET /api/bots/:id/project-notes", ({ params }) => host.bots.projectNotes(params.id!)),
    route("GET /api/bots/:id/project-notes/:workspaceId", ({ params }) => host.bots.projectNote(params.id!, params.workspaceId!)),
    route("PUT /api/bots/:id/project-notes/:workspaceId", ({ params, body }) => host.bots.saveProjectNote(params.id!, params.workspaceId!, obj(body))),
    route("GET /api/bots/:id/items",({ params }) => { host.bots.bot(params.id!); return host.bots.items.list(params.id!); }),
    route("POST /api/bots/:id/items", ({ params, body }) => {
      const bot = host.bots.bot(params.id!);
      return host.bots.items.add(bot.id, null, { title: obj(body).title });
    }),
    route("POST /api/bots/:id/items/:itemId/answer", ({ params, body }) => host.bots.answerItem(params.id!, params.itemId!, obj(body))),
    route("POST /api/bots/:id/items/:itemId/comment", ({ params, body }) => { host.bots.bot(params.id!); return host.bots.items.note(params.id!, params.itemId!, obj(body)); }),
    route("POST /api/bots/:id/items/:itemId/status", ({ params, body }) => { host.bots.bot(params.id!); return host.bots.items.setStatus(params.id!, params.itemId!, obj(body)); }),
    route("POST /api/bots/:id/mentions", ({ params, body }) => host.bots.mention(params.id!, obj(body))),
    route("GET /api/bots", () => host.bots.list()),
    route("GET /api/bots/delivery-stats", () => host.bots.deliveryStats()),
    route("GET /api/bots/sidebar", ({ query }) => host.bots.sidebar(query.get("botId") ?? undefined)),
    route("POST /api/bots/import-link", ({ body }) => importOrcaBot(obj(body).url)),
    route("POST /api/bots", ({ body }) => host.bots.save(obj(body))),
    route("PUT /api/bots/:id", ({ params, body }) => host.bots.updateSettings(obj(body), params.id!)),
    route("PATCH /api/bots/:id", ({ params, body }) => host.bots.patch(params.id!, obj(body))),
    route("DELETE /api/bots/:id", ({ params }) => host.bots.remove(params.id!)),
    route("GET /api/bots/:id/removal", ({ params }) => host.bots.removalPreview(params.id!)),
    route("POST /api/bots/:id/remove-preserving-tasks", ({ params, body }) => host.bots.remove(params.id!, obj(body).revision)),
    route("GET /api/bots/:id/chats", ({ params }) => host.bots.chats(params.id!)),
    route("PUT /api/bots/:id/chats/:sessionId/keep", ({ params, body }) => host.bots.chatRetention.keep(params.id!, params.sessionId!, obj(body).keep)),
    route("GET /api/bots/:id/files", ({ params }) => host.bots.files(params.id!)),
    route("GET /api/bots/:id/notes/:name", ({ params }) => host.bots.note(params.id!, params.name!)),
    route("PUT /api/bots/:id/notes/:name", ({ params, body }) => host.bots.saveNote(params.id!, params.name!, obj(body))),
    route("POST /api/bots/:id/home", ({ params, body }) => {
      const { reset, expectedHomeSessionId } = obj(body);
      return host.bots.home(params.id!, reset === true, expectedHomeSessionId);
    }),
    route("POST /api/bots/:id/chat", ({ params, body }) => host.bots.newChat(params.id!, obj(body))),
    route("POST /api/bots/:id/requests", ({ params, body }) => host.bots.request(params.id!, obj(body))),
    route("POST /api/bots/:id/reply", ({ params, body }) => replyFromChat(host, params.id!, obj(body))),
    route("GET /api/bot-requests", ({ query }) => host.bots.requests(query.get("sourceSessionId"))),
    route("POST /api/bot-requests/:id/worker", ({ params, body }) => host.bots.worker(params.id!, undefined, obj(body).operationId)),
    route("GET /api/bot-folders", () => readFolders(host).folders),
    route("POST /api/bot-folders", ({ body }) => changeFolders(host, body)),
    route("GET /api/bot-groups", ({ query }) => query.get("activity") === "1" ? host.bots.groupsWithActivity() : host.bots.groups()),
    route("GET /api/bot-groups/projects/list", () => groupProjects(host)),
    route("POST /api/bot-groups", ({ body }) => host.bots.saveGroup(obj(body))),
    route("PUT /api/bot-groups/:id", ({ params, body }) => host.bots.saveGroup(obj(body), params.id!)),
    route("PATCH /api/bot-groups/:id", ({ params, body }) => host.bots.patchGroup(params.id!, obj(body))),
    route("DELETE /api/bot-groups/:id", ({ params }) => host.bots.removeGroup(params.id!)),
    route("GET /api/bot-groups/:id/posts", ({ params }) => host.bots.posts(params.id!)),
    route("POST /api/bot-groups/:id/posts", ({ params, body }) => host.bots.post(params.id!, obj(body))),
    route("POST /api/bot-groups/:id/posts/:postId/revoke", ({ params }) => host.bots.revokeGuest(params.id!, params.postId!)),
    route("POST /api/bot-groups/:id/posts/:postId/commit-approval", ({params,body})=>{
      host.bots.approveGroupCommit(params.id!,params.postId!,obj(body).token,obj(body).allow);
      return {ok:true as const};
    }),
    route("POST /api/bot-groups/:id/posts/:postId/stop-coordination", async ({ params }) => {
      await host.bots.stopCoordination(params.id!, params.postId!);
      return { ok: true as const };
    }),
    route("POST /api/bot-groups/:id/posts/:postId/replies/:botId/stop", ({ params }) => host.bots.stopGroupReply(params.id!, params.postId!, params.botId!)),
  ];
}
