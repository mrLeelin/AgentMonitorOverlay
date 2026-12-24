import { studioCatalog } from "@amo-studio/protocol";
import { moduleUi, type StudioUi } from "./registry.js";
import { teamPlatform } from "./teamPlatform.js";

export const moduleEntries = moduleUi(studioCatalog.ids, { teamPlatform } satisfies StudioUi);
