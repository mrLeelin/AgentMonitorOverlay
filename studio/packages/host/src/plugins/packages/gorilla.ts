import type { InternalPlugin } from "../sdk.js";

const plugin: InternalPlugin<"gorilla.projects" | "gorilla.workItem" | "gorilla.desktopFiles" | "gorilla.chatPlan"> = {
  id: "gorilla", version: "1.0.0", apiVersion: 1,
  handlers: {
    "gorilla.projects": (result) => {
      if (!result) return null;
      const projects = [];
      for (const row of Array.isArray(result) ? result : result.projects) {
        if (typeof row?.id !== "string" || typeof row.name !== "string") return null;
        projects.push({ id: row.id, name: row.name });
      }
      return projects;
    },
    "gorilla.workItem": ({ description, reviewNote, creator, comments, readAt }) => {
      const note = reviewNote?.trim();
      const body = description ?? "";
      return {
        description: note ? [body, `【最近一次打回说明】\n${note}`].filter(Boolean).join("\n\n") : body,
        creator: creator?.trim() || "猩球办公",
        comments: comments.map((entry, index) => {
          const at = entry.at ?? (typeof entry.createdAt === "string" ? Date.parse(entry.createdAt) : entry.createdAt);
          return {
            id: entry.id || `gorilla-comment-${index}`,
            author: entry.author?.trim() || "成员",
            text: entry.text ?? "",
            at: at !== undefined && Number.isFinite(at) ? at : readAt,
          };
        }),
      };
    },
    "gorilla.desktopFiles": ({ fileIds }) => {
      // Keep the order of first appearance and the most recent metadata for each ID.
      const indices = new Map<string, number>();
      fileIds.forEach((id, index) => indices.set(id, index));
      return [...indices.values()];
    },
    "gorilla.chatPlan": ({ operation }) => {
      switch (operation) {
        case "identity": case "history": case "members": return "read";
        case "poll": return "poll";
        case "profile": return "update";
        case "pair": case "ack": case "extend": case "people": case "dm": case "send": return "create";
      }
    },
  },
};

export default plugin;
