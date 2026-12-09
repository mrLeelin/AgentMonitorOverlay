import { createServer } from "node:http";
import { gorillaBoardSource } from "@amo-studio/protocol";
import { listenInStudioRange } from "@amo-studio/testkit";

export async function gorillaWorkOrders(additionalItems: { id: string; number: string; title: string }[] = [], { rejectClaim = false } = {}) {
  const projectId = "pj_workorders";
  const itemId = "cd_workorderone";
  const viewerId = "rb_fixture", title = "修订发布说明", number = "DEMO-19";
  const token = "gbk_test_gorilla_workorders_0123456789";
  const source = gorillaBoardSource(projectId);
  const robot = { id: viewerId, name: "工程验收机器人", kind: "robot" };
  const requester = { id: "us_requester", name: "工单发起人" };
  const project = { id: projectId, name: "验证项目" };
  const item = { id: itemId, number, title, stateId: "todo" };
  const workItems = [item, ...additionalItems.map((extra) => ({ ...item, ...extra }))];
  const starts: string[] = [], writes: string[] = [], submissions: string[] = [];
  type Comment = { id: string; author: string; text: string; at: number };
  const comments: Comment[] = [];
  const itemComments = new Map(workItems.map((entry) => [entry.id, entry === item ? comments : []]));
  const remote = createServer(async (request, response) => {
    const send = (body: object, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.headers.authorization !== `Bearer ${token}`) return send({}, 401);
    const path = request.url?.split("?")[0]?.replace("/ai/api/board/agent/", "");
    if (path === "me") return send({ robot });
    if (path === "projects") return send({ projects: [project] });
    if (path === "tasks") return send({ tasks: workItems.map(({ id, stateId }) => ({ id, role: stateId })) });
    const [_, id, action] = path?.split("/") ?? [];
    const current = workItems.find((entry) => entry.id === id);
    if (!current) return send({}, 404);
    const thread = itemComments.get(current.id)!;
    if (request.method === "GET" && !action) {
      return send({
        project, comments: thread, card: {
          id: current.id, projectId, key: current.number, title: current.title,
          description: current === item ? "修订仓库内的发布说明。" : current.title,
          assignee: robot, role: current.stateId, requester,
        },
      });
    }
    if (request.method !== "POST") return send({}, 404);
    writes.push(action ?? "");
    if (action === "claim") {
      if (rejectClaim) return send({}, 403);
      starts.push(current.stateId);
      current.stateId = "doing";
      return send({ id: current.id });
    }
    if (action === "submit") {
      if (current.stateId !== "doing") return send({}, 409);
      let text = "";
      for await (const chunk of request) text += chunk;
      const { summary } = JSON.parse(text) as { summary: string };
      const receipt = `delivery-${submissions.length + 1}`;
      current.stateId = "review";
      thread.push({ id: receipt, text: summary, author: robot.name, at: Date.now() });
      submissions.push(receipt);
      return send({ id: receipt });
    }
    return send({}, 404);
  });
  const port = await listenInStudioRange(remote);
  return { itemId, viewerId, title, number, item, workItems, source, token, submissions, starts, writes, comments,
    env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${port}` },
    close: () => new Promise<void>((done) => remote.close(() => done())) };
}
