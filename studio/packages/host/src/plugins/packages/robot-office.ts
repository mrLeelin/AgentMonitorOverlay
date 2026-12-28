import type { InternalPlugin } from "../sdk.js";

const plugin: InternalPlugin<"office.arrange"> = {
  id: "robot-office", version: "1.0.0", apiVersion: 1,
  handlers: {
    "office.arrange"({ members }) {
      // Joining a second group or renaming a room should not move an existing seat.
      return { seats: members.map(({ id, groups, previous }) => ({
        id, group: previous && groups.includes(previous) ? previous : groups[0] ?? "",
      })) };
    },
  },
};
export default plugin;
