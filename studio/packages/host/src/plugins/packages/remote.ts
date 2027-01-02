import type { DeviceRight } from "@amo-studio/protocol";
import type { InternalPlugin } from "../sdk.js";
import type { RemoteIntent } from "../remote.js";

// Minimum rights only. The Host also enforces scope, ownership, revision and operation-specific checks.
function required(intent: RemoteIntent): DeviceRight[] {
  if (intent.kind === "desk") {
    switch (intent.op) {
      case "bot": case "group": case "workflow": return [];
      case "createTopic": case "editTopic": case "fileTask": case "editTask": return ["organize"];
      case "archiveTask": return ["organize", "details"];
      case "topicChat": return ["create"];
      case "decision": return ["reviewWork", "send"];
      case "reviewDelivery": return ["reviewWork"];
      case "saveBot": case "pauseBot": case "saveGroup": return ["configureBots"];
      case "botChat": return intent.newChat ? ["send", "create"] : ["send"];
      case "dispatch": return ["dispatch", "create"];
      case "groupWork": return ["send","dispatch","create"];
      case "item": return intent.answer ? ["send"] : ["organize"];
      case "suggestion": return intent.adopt ? ["organize", "send", "create"] : ["organize"];
      case "post": case "groupFollow": return ["send", "dispatch"];
      case "stopReply": return ["stop"];
    }
  }
  if (intent.kind === "mobile") {
    switch (intent.op) {
      case "search": case "context": return [];
      case "canvas": case "comment": return ["board"];
      case "screen": case "reading": return [intent.op];
      case "upload": return ["upload", "send"];
      case "source": case "files": case "git": case "diff": return ["source"];
    }
  }
  switch (intent.op) {
    case "receipt": case "list": case "history": case "appUpdate": case "models": return [];
    case "image": return ["files"];
    case "document": return ["documents"];
    case "archive": return ["manage", "details"];
    case "setModel": case "rename": return ["manage"];
    case "create": case "start": return ["create"];
    case "approve": case "review": return ["approve"];
    case "answer": return ["send"];
    case "send": return intent.upload ? ["send", "upload"] : ["send"];
    case "stop": return ["stop"];
  }
}

const plugin: InternalPlugin<"remote.link" | "remote.command"> = {
  id: "remote", version: "1.0.0", apiVersion: 1,
  handlers: {
    "remote.link"({ op, listening, pairing }) {
      if (op === "enable" && listening) return "listening";
      if ((op === "invite" || op === "offer") && !listening) return "offline";
      if (op === "offer" && pairing) return "pairing";
      return "ready";
    },
    "remote.command"(intent) {
      const personal = intent.kind === "desk" || intent.kind === "mobile" && (intent.op === "canvas" || intent.op === "comment");
      return { personal, required: required(intent), watch: intent.kind === "session" && intent.op === "list" && intent.watch };
    },
  },
};
export default plugin;
