import { expect, it } from "vitest";
import { bossDesk, dinerSeats, floorGrid, leisureAreas, petSpot, placement, visitorSpots } from "./floor.js";

it("每个工位可绕开家具到达沙发前、球桌两侧和街机，满层保留前台通道",()=>{
  for(const count of [1,2,3,4])for(const page of [0,1]){
    const {sofa,table,arcade}=leisureAreas(count);
    const grid=floorGrid(count,page);
    const targets:[number,number][]=[[sofa.x-.8,sofa.z+1],[sofa.x+.8,sofa.z+1],[arcade.x,arcade.z+.9]];
    for(const seat of [...visitorSpots,...dinerSeats,petSpot])targets.push([seat.x,seat.z]);
    expect(grid.blocked(bossDesk.x,bossDesk.z)).toBe(true);
    expect(grid.blocked(-4.62,.2)).toBe(true);
    expect(grid.blocked(-4.62,1.1)).toBe(false);
    expect(grid.blocked(-6.2,-.3)).toBe(page>0);
    expect(grid.blocked(sofa.x,sofa.z)).toBe(true);
    expect(grid.blocked(sofa.x,sofa.z+1.86)).toBe(true);
    expect(grid.blocked(arcade.x,arcade.z)).toBe(true);
    expect(!!table).toBe(count<=2);
    if(table){
      expect(grid.blocked(table.x,table.z)).toBe(true);
      targets.push([table.x-1.8,table.z],[table.x+1.8,table.z]);
    }
    for(let slot=0;slot<count*6;slot++){
      const seat=placement(slot);
      expect(grid.pathFrom(petSpot,seat.x+.49,seat.entryZ).length).toBeGreaterThan(0);
    }
    for(let slot=0;slot<count*6;slot++)for(const [x,z] of targets){
      const path=grid.route(slot,x,z);
      expect(path.at(-1)?.x).toBeCloseTo(x);
      expect(path.at(-1)?.z).toBeCloseTo(z);
      for(let k=1;k<path.length;k++){
        const a=path[k-1]!,b=path[k]!;
        const steps=Math.ceil(Math.hypot(b.x-a.x,b.z-a.z)*25);
        for(let i=1;i<=steps;i++)if(grid.blocked(a.x+(b.x-a.x)*i/steps,a.z+(b.z-a.z)*i/steps))
          throw Error(JSON.stringify({count,page,slot,a,b}));
      }
    }
  }
});

it("两层全部 24 个主工位均可从过道进入玻璃会议室、茶水区和评审屏前", () => {
  for (const page of [0,1]) {
    const grid = floorGrid(4,page);
    expect(grid.blocked(-4.6,-3)).toBe(true);
    expect(grid.blocked(-4.6,-1.5)).toBe(false);
    for (let slot=0;slot<24;slot++) {
      const seat = placement(slot);
      expect(grid.blocked(seat.x,seat.z)).toBe(true);
      for (const [x,z] of [[-8,-2.5],[-7.1,-2.5],[-6.2,-2.5],[6.3,-4.8],[-6.6,-5]] as const) {
        const path = grid.route(slot,x,z);
        expect(path[0]).toMatchObject({x:seat.x,z:seat.entryZ});
        expect(path.at(-1)).toMatchObject({x,z});
        let prev = path[0]!;
        for (const next of path) {
          const steps = Math.ceil(Math.hypot(next.x-prev.x,next.z-prev.z)*25);
          for (let i=1;i<=steps;i++) {
            if (grid.blocked(prev.x+(next.x-prev.x)*i/steps,prev.z+(next.z-prev.z)*i/steps))
              throw Error(JSON.stringify({page,slot,prev,next}));
          }
          prev = next;
        }
      }
    }
  }
});
