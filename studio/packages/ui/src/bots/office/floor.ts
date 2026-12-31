export const seatsPerBay = 6;
export const bays = [
  { cx: -.25, cz: -2.85, color: 0x7a9ec2 },
  { cx: 5.05, cz: -2.85, color: 0xde9c62 },
  { cx: -.25, cz: 2.85, color: 0xd98da0 },
  { cx: 5.05, cz: 2.85, color: 0x7eb093 },
];

// The desk faces the main aisle (+X). Leave the middle of the glass wall open.
export const bossZone=bays.length;
export const cafeZone=bossZone+1, galleryZone=bossZone+2;
export const cafeX=2.15;
export const dinerSeats=[1.6,2.7].map(x=>({x,z:4.8,yaw:0}));
export const petSpot={x:-3.6,z:0,yaw:0};
export const bossDesk={x:-7.35,z:1.1};
export const visitorSpots=[1.1,2.1,.1].map(z=>({x:-6.1,z,yaw:Math.atan2(-2.2,bossDesk.z-z)}));

export function placement(slot:number) {
  const {cx,cz} = bays[Math.floor(slot/seatsPerBay)]!;
  const side = slot%seatsPerBay<3 ? -1 : 1;
  return { x:cx+(slot%3-1)*1.2, z:cz+side*1.04, turn:side<0?0:Math.PI, entryZ:cz+side*1.78 };
}

// Spare islands become shared spaces. Keep the reception lounge and the
// side-wall cabinet accessible even on a fully occupied floor.
export function leisureAreas(count:number) {
  const sofa=count<3?{x:-.2,z:2.6}:count===3?{x:5,z:2.6}:{x:-6.9,z:4};
  const table=count<3?{x:4.7,z:3.4}:undefined;
  const arcade={x:8.1,z:2.3};
  return {sofa,table,arcade};
}

// World-space clearance around the building, glass partitions, furniture and chairs.
// Only the last leg from the aisle to the assigned chair can enter a desk island.
export function floorGrid(count:number, level:number) {
  const width=181, height=127, grid=new Uint8Array(width*height);
  const index=(x:number,z:number)=>Math.round(x*10)+90+(Math.round(z*10)+63)*width;
  function block(x1:number,z1:number,x2:number,z2:number,pad=.32) {
    for(let r=Math.max(0,Math.ceil((z1-pad)*10)+63);r<=Math.min(height-1,Math.floor((z2+pad)*10)+63);r++){
      grid.fill(1,r*width+Math.max(0,Math.ceil((x1-pad)*10)+90),r*width+Math.min(width,Math.floor((x2+pad)*10)+91));
    }
  }
  block(-9,-6.3,9,-6.3,.46);block(-9,6.3,9,6.3,.46);
  block(-9,-6.3,-9,6.3,.46);block(9,-6.3,9,6.3,.46);
  block(-8.9,-.88,-4.62,-.82);
  block(-4.65,-6.3,-4.59,-2.25);
  block(-5.7,-2.31,-4.62,-2.23);
  block(-7.8,-4.08,-5.5,-2.92);
  block(-9,-.8,-7.92,3.04);
  block(bossDesk.x-.5,bossDesk.z-1.4,bossDesk.x+.5,bossDesk.z+1.4);
  block(-9,3,-4.62,3.06);
  block(-4.66,-.85,-4.58,.35);
  block(-4.66,1.85,-4.58,3.06);
  if(level===0)block(-4.85,4.07,-4.65,4.73);
  else block(-7.55,-.82,-4.85,-.49);
  block(5.55,-6.1,8.55,-5.29);
  block(7.72,-.34,8.48,.34);
  block(cafeX-1.28,5.32,cafeX+1.28,6.12);
  block(-2.95,-6.3,1.3,-5.92);
  const {sofa,table,arcade}=leisureAreas(count);
  block(sofa.x-1.65,sofa.z-.8,sofa.x+1.65,sofa.z+.53);
  block(sofa.x-.46,sofa.z+1.4,sofa.x+.46,sofa.z+2.32);
  if(table)block(table.x-1.25,table.z-.7,table.x+1.25,table.z+.7);
  block(arcade.x-.5,arcade.z-.45,arcade.x+.5,arcade.z+.45);
  for(const {cx,cz} of bays.slice(0,count)) block(cx-2.28,cz-1.36,cx+1.83,cz+1.36);
  const blocked=(x:number,z:number)=>Math.abs(x)>9||Math.abs(z)>6.3||grid[index(x,z)]!==0;
  function route(slot:number,x:number,z:number) {
    const seat=placement(slot);
    return pathFrom({x:seat.x,z:seat.entryZ,yaw:seat.turn},x,z);
  }
  function pathFrom(origin:{x:number;z:number;yaw:number},x:number,z:number) {
    const start=index(origin.x,origin.z), end=index(x,z);
    if(blocked(x,z)||blocked(origin.x,origin.z))return [];
    const cost=new Float32Array(grid.length).fill(Infinity);
    const parent=new Int32Array(grid.length).fill(-1);
    const open=new Set([start]);
    const score=new Float32Array(grid.length);
    cost[start]=0;
    while(open.size){
      let cur=-1, best=Infinity;
      for(const k of open)if(score[k]!<best){cur=k;best=score[k]!}
      if(cur===end){
        const path=[];
        let direction=0;
        for(let k=end;k!==start;k=parent[k]!){
          const step=k-parent[k]!;
          if(direction!==step)path.push({x:(k%width-90)/10,z:(Math.floor(k/width)-63)/10,yaw:0});
          direction=step;
        }
        path.push({...origin});
        return path.reverse();
      }
      open.delete(cur);
      for(const dx of [-1,0,1])for(const dz of [-width,0,width]){
        const next=cur+dx+dz;
        if(grid[next]||grid[cur+dx]||grid[cur+dz])continue;
        const g=cost[cur]!+(dx&&dz?Math.SQRT2:1);
        if(g>=cost[next]!)continue;
        parent[next]=cur;cost[next]=g;
        score[next]=g+Math.hypot(next%width-end%width,Math.floor(next/width)-Math.floor(end/width));
        open.add(next);
      }
    }
    return [];
  }
  return { blocked,route,pathFrom };
}
