import type { BotGroup, BotGroupPost } from "@amo-studio/protocol";
import type { BotNavStatus } from "../botNavStatus.js";

export interface OfficeRoom {
  group: string;
  name: string;
  seats: string[];
  members: string[];
}
export interface Resident {
  id: string;
  slot: number;
  status: BotNavStatus;
  caption: string;
  title: string;
  project: string;
  color: string;
  group: string;
  lead: boolean;
  review: boolean;
}
export interface Discussion { group: string; ids: string[] }

export function activeDiscussion(group: BotGroup, posts: BotGroupPost[]): Discussion {
  const byThread = new Map<string, Set<string>>();
  for (const post of posts) {
    const running = post.replies.filter(reply => reply.status === "running");
    if (!running.length) continue;
    const key = post.rootPostId ?? post.id;
    const ids = byThread.get(key) ?? new Set<string>();
    byThread.set(key, ids);
    for (const reply of running) ids.add(reply.botId);
    if (post.author) ids.add(post.author.botId);
  }
  // Unrelated single-recipient requests in one group must not turn into a meeting.
  const threads = [...byThread.values()].map(ids=>group.memberIds.filter(id=>ids.has(id)));
  return { group:group.id, ids:threads.sort((a,b)=>b.length-a.length)[0]??[] };
}

// The worker gets only ephemeral roster indexes. Neither bot names nor work content leave the renderer.
export function encodeLayout(ids: string[], groups: readonly BotGroup[], previous: ReadonlyMap<string, string>) {
  const indexes = groups.map(group => new Set(group.memberIds));
  return ids.map((id, index) => {
    const allowed = indexes.flatMap((members, i) => members.has(id) ? [String(i)] : []);
    const old = String(groups.findIndex(g => g.id === previous.get(id)));
    return { id: String(index), groups: allowed, ...(allowed.includes(old) ? {previous: old} : {}) };
  });
}

export function roomsFor(ids: string[], groups: readonly BotGroup[], homes: ReadonlyMap<string,string>) {
  const rooms: OfficeRoom[] = [];
  const visible = new Set(ids);
  for (const group of [...groups, {id:"", name:"公共办公区", memberIds:ids.filter(id => !homes.get(id))}]) {
    const members = group.memberIds.filter(id => visible.has(id));
    const seats = ids.filter(id => homes.get(id) === group.id);
    if (!group.id && !seats.length && groups.length) continue;
    for (let offset = 0; offset < Math.max(seats.length,1); offset += 8) {
      const suffix = seats.length > 8 ? " · " + (offset / 8 + 1) : "";
      rooms.push({ name:group.name + suffix, group:group.id, seats:seats.slice(offset,offset+8), members });
    }
  }
  return rooms;
}

export type Destination = "desk" | "meeting" | "review" | "coffee" | "visit";
export interface Point { x:number; z:number; yaw:number }
export type Trip = { kind: Destination; path:Point[] };
const spot = (x:number, z:number, yaw = 0) => ({x,z,yaw});

// A path runs from a fixed desk to a shared space. Walking back retraces the same aisle.
export function planTrips(rows: Resident[], rooms: OfficeRoom[], talks: Discussion[], resting: string | undefined) {
  const trips = new Map<string,Trip>();
  const available = (id:string) => rows.find(r => r.id === id && r.status !== "paused" && r.status !== "help" && !trips.has(id));
  const send = (row:Resident,kind:Destination,...waypoints:Point[]) => {
    const center = (Math.floor(row.slot / 8)-1)*14;
    const side = row.slot%4 === 0 ? -1 : 1;
    const outer = row.slot%4===0 || row.slot%4===3;
    const z = row.slot%8<4 ? -6.8 : -2.75;
    const toDoor = outer ? [spot(center+side*5.52,z-1.66),spot(center,z-1.66)] : [];
    trips.set(row.id,{kind,path:[...toDoor,spot(center,z),spot(center,1.6),...waypoints]});
  };
  const reviewer = rows.find(r => r.review && available(r.id));
  if (reviewer) send(reviewer,"review",spot(10.75,1.6),spot(10.75,6.72),spot(8.42,6.72,.24));
  let meeting = false;
  for (const talk of talks) {
    const members = talk.ids.flatMap(id => available(id) ?? []);
    if (!meeting && members.length >= 2) {
      meeting = true;
      members.sort((a,b)=>Number(b.lead)-Number(a.lead)).slice(0,3).forEach((row,i)=>{
        const x = [-16.8,-18.52,-15.08][i]!;
        send(row,"meeting",spot(x,1.6),spot(x,5.14,[0,.67,-.67][i]));
      });
    } else {
      const index = rooms.findIndex(room => room.group===talk.group);
      const guest = members.find(row => row.group !== talk.group && row.status==="working");
      if (index>=0 && guest && !Array.from(trips.values()).some(t=>t.kind==="visit")) {
        const x=(index-1)*14;
        send(guest,"visit",spot(x,1.6),spot(x,-2.68,-1.23));
      }
    }
  }
  const idle = resting && available(resting);
  if (idle && idle.status==="idle") send(idle,"coffee",spot(-9,1.6),spot(-9,4.86,.5));
  return trips;
}
