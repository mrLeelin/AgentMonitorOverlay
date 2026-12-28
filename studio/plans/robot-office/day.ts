import { people } from "./demo";
export const beats=[
  [0,"开工","主工位","检查山峰与高度表的遮挡"],
  [11,"串门","跨群协作","到玩法研发群找搭档核对飞行视野"],
  [25,"开会","创意会议室","主控召集三人，讨论高度表布局"],
  [43,"交付","验收中心","大屏对照左下角与右上角两版布局"],
  [56,"休息","咖啡角","等待验收，喝一杯咖啡"],
  [69,"返工","主工位","收到反馈，回工位补充动态验证"],
] as const;
export const end=75;
export const cast=[6,5,13];
export function phase(time:number){return beats.reduce<number>((a,b,i)=>time>=b[0]?i:a,0)}
type Key=[number,number,number,number?];
const paths:Record<number,Key[]>={
  6:[[0,-11.98,-2.75,1],[4,-11.98,-2.75],[4.7,-13.76,-2.65],[6,-14,1.25],[10,0,1.25],[11,0,-2.57,-1.42],[16,0,-2.57],[17,.37,1.08],[22,-16.8,1.08],[24,-16.8,5.14,0],[31,-16.8,5.14],[32,-16.8,2.3],[39.8,10.79,2.3],[41,10.79,6.73],[43,8.45,6.73,.34],[48,8.45,6.73],[49,10.79,6.73],[50,10.79,1.73],[55,-9.06,1.73],[56,-9.06,4.9,.51],[62,-9.06,4.9],[63,-9.06,1.28],[64.5,-14,1.28],[66,-14,-2.6],[67,-11.98,-2.75,1.02],[75,-11.98,-2.75,1.02]],
  5:[[0,-16.02,-2.75,-.9],[16,-16.02,-2.75],[17,-14.47,-2.67],[18,-14.47,.32],[20,-18.52,.34],[22,-18.52,5.14,.56],[33,-18.52,5.14],[35,-18.52,.38],[36,-14,.38],[37,-14,-2.53],[38,-16.02,-2.75,-.9],[75,-16.02,-2.75,-.9]],
  13:[[0,-2.02,-2.75,-.9],[11,-2.02,-2.75,1.34],[16,-2.02,-2.75],[17,-.96,-2.89],[18,-.96,2.68],[22,-15.08,2.68],[23,-15.08,5.14,-.63],[34,-15.08,5.14],[35,-15.08,1.36],[39,0,1.36],[40,0,-2.75],[41,-2.02,-2.75,-.9],[75,-2.02,-2.75,-.9]]
};
export function pose(i:number,t:number) {
  const path=paths[i],home=people[i];
  if(!path)return {x:home.place[0],z:home.place[1],yaw:home.turn,moving:false,away:false};
  const n=path.findIndex(p=>p[0]>t);
  const a=path[n<0?path.length-2:n-1],b=path[n<0?path.length-1:n];
  const k=(t-a[0])/(b[0]-a[0]),dx=b[1]-a[1],dz=b[2]-a[2];
  const x=a[1]+k*dx,z=a[2]+k*dz,moving=Math.hypot(dx,dz)>.02;
  return {x,z,moving,yaw:moving?Math.atan2(dx,dz):a[3]??home.turn,away:Math.hypot(x-home.place[0],z-home.place[1])>.1};
}
export function activity(i:number,t:number) {
  const p=pose(i,t);
  if(p.moving)return "走动中";
  if(p.away&&p.x< -13)return "开会中";
  if(i===6)return ["工作中","讨论中","开会中","待验收","喝咖啡","返工中"][phase(t)];
  if(i===13&&t>=11&&t<16)return "讨论中";
  return i===5?"主控":people[i].status;
}
export type Day={time:number;follow:boolean;size:number;names:string[];night:boolean};
