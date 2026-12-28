export const life=import.meta.env.MODE==="life";
export const floor=life||import.meta.env.MODE==="floor";
export const teams=life?["美术创作群","玩法研发群","公共办公区"]:["风谷飞行组","云海竞速组","晨岛探索组"];
const originals = [
  { name: "小麦", avatar: "A1", role: "场景美术", color: "#ffac41", status: "待验收", task: "调整山谷的晨光", detail: "已提交第二版。远山换成冷色，前景松林加深，方便辨认滑翔路线。", proof: "场景对比", limit: "只展示静态构图，飞行时的可读性待实测。", place: [-3.55, -1.62], turn: 1.02 },
  { name: "阿蓝", avatar: "H1", role: "玩法开发", color: "#5598ff", status: "工作中", task: "修正滑翔转向", detail: "正在调整转弯半径和松开方向键后的回正速度。", proof: "修改记录", limit: "尚未提交操控测试。", place: [2.25, -1.62], turn: -.84 },
  { name: "薄荷", avatar: "F1", role: "界面设计", color: "#33c8a7", status: "需要你", task: "确定飞行界面的高度表位置", detail: "右上角会挡住山峰。建议把高度表放到左下角，给前方留出视野。", proof: "布局提案", limit: "等你选择高度表的位置后再继续。", place: [-3.55, 2.05], turn: .92 },
  { name: "栗子", avatar: "P3", role: "质量检查", color: "#ff7964", status: "工作中", task: "复测穿过云层时的遮挡", detail: "已复测低空和中空路线，正在检查穿过云层后航标是否恢复。", proof: "路线检查", limit: "还有高空路线待测，尚不能验收。", place: [2.25, 2.05], turn: -.88 },
];
const names="小麦 阿蓝 薄荷 栗子 星野 小鹿 晴天 桃子 阿澈 松果 橙子 云朵 山竹 枫叶 小北 竹青 雪球 南星 飞鱼 小满 可可 芒果 海盐 小雨".split(" ");
const jobs=["调整晨光","修正滑翔转向","确定高度表位置","复测云层遮挡","调整远景色调","校准转向上限","选择仪表布局","检查航标可见性"];
export const people=floor?names.map((name,i)=>{
  const seat=i%8, col=seat%4,team=Math.floor(i/8), sample=originals[i%4];
  return {...sample,name,task:["风谷","云海","晨岛"][team]+" · "+jobs[seat],
    place:[(team-1)*14+[-5.48,-2.02,2.02,5.48][col],seat<4?-6.8:-2.75],turn:col%2?-.9:1.02};
}):originals;
export const scenarios=["日常协作","小队开工","多人求助","集中验收","深夜值班","连接中断"];
const baseline=people.map(p=>({...p}));
export let situation=0;
export function simulate(next:number) {
  situation=next;
  people.forEach((p,i)=>{
    Object.assign(p,baseline[i]);
    if(next===1&&![0,1,2,3,4].includes(i) || next===4&&![1,7,11,15,17,23].includes(i))p.status="空位";
    if(next===2&&i%4===1&&i<16){
      p.status="需要你";
      p.detail="急转时回正过快，建议降低回正速度。要保留现有手感，还是先试更平缓的版本？";
      p.limit="等待方向确认，尚未做操控测试。";
    }
    if(next===2&&i%4===3&&i<8){
      p.status="需要你";p.detail="高空路线被云层挡住，复测暂停。请确定航标是否应始终可见。";p.limit="等你确认显示规则。";
    }
    if(next===3&&i%4===2){
      p.status="待验收";p.detail="两种布局已提交，建议采用左下角方案，避免遮住山峰。";p.limit="仅已提交静态布局，实机遮挡还需复测。";
    }
    if(next===5)Object.assign(p,{status:"未同步",task:"状态未知",detail:"与工作台的连接已断开。为避免误判，暂时隐藏任务和交付。",limit:"切回其他演示情境可恢复预览。"});
  });
}
export function resolveDemo(i:number){
  const p=people[i];
  if(p.status==="需要你")Object.assign(p,{status:"工作中",detail:"已收到模拟回复，继续处理原任务。",limit:"等待新的提交。"});
  else if(p.status==="待验收")Object.assign(p,{status:"已退回",detail:"已请求补充飞行时的画面，等待重新提交。",limit:"当前版本只供参考。"});
}
export type Person = typeof people[number];
export function paint(id: number, variant = 0) {
  const team=Math.floor(id/8);
  id%=4;
  const el = document.createElement("canvas");
  el.width = 960; el.height = 540;
  const c = el.getContext("2d")!;
  function poly(color: string, ...pts: number[]) {
    c.fillStyle = color; c.beginPath();
    for (let i = 0; i < pts.length; i += 2) c.lineTo(pts[i], pts[i+1]);
    c.closePath(); c.fill();
  }
  function bar(x: number, y: number, w: number, h: number, color: string, r = 4) {
    c.fillStyle = color; c.beginPath(); c.roundRect(x, y, w, h, r); c.fill();
  }
  if (id === 1 || id === 3) {
    bar(0,0,960,540,"#15253c",0);
    bar(0,0,960,78,"#263750",0);
    const text = (s: string, x: number, y: number, color = "#e9f7ff") => {
      c.fillStyle = color; c.font = "bold 30px Consolas, Microsoft YaHei"; c.fillText(s,x,y);
    };
    text(id===1?"滑翔控制  /  Glider.ts":"航标可见性  /  3 条路线",40,50);
    if(id===1) {
      ["function steer(input, dt) {","  const target = input * turnRate","  heading = damp(heading, target,","                 response, dt)","  return clamp(heading, -max, max)","}"].forEach((s,i)=>text(s,66,157+i*57,["#eeabd8","#a7eadf","#fdd093","#fdd093","#92cfff","#eeabd8"][i]));
    } else {
      ["低空 · 松林","中空 · 山谷","高空 · 云海"].forEach((t,i)=>{
        text(t,48,163+i*134); text(i===2?"复测中":"已通过",760,163+i*134,i===2?"#ffce68":"#89fbd1");
        bar(48,190+i*134,850,16,"#384961"); bar(48,190+i*134,i===2?335:850,16,i===2?"#ffce68":"#52d4ab");
      });
    }
    return el;
  }
  const dusk = id===0 && variant===1;
  const sky = c.createLinearGradient(0,0,0,410);
  sky.addColorStop(0,dusk?"#8763a3":["#469bed","#4148a5","#31a383"][team]); sky.addColorStop(.55,dusk?"#ff8c89":["#ffbc98","#ac91ed","#80ebdf"][team]); sky.addColorStop(1,"#ffe4ac");
  c.fillStyle=sky; c.fillRect(0,0,960,540);
  bar(598,96,146,146,"#fff3bd",80);
  for (const [x,y,w] of [[66,107,164],[255,153,180],[718,176,202],[396,70,100]]) {
    bar(x,y,w,10,"#fff4d8b0"); bar(x+48,y-9,w*.45,10,"#fff4d8af");
  }
  poly(dusk?"#aa668b":"#8c93c8",0,222,167,125,370,302,490,225,561,271,810,116,960,220,960,445,0,445);
  poly("#ffeece",708,180,810,116,878,163,823,149,804,174,798,151);
  poly("#fce0d1",124,150,167,125,235,184,173,155,161,165,158,148);
  poly(dusk?"#884e72":"#4866a0",0,179,332,333,415,294,618,369,866,221,960,300,960,540,0,540);
  poly("#76cada",0,366,960,366,960,540,0,540);
  for(let i=0;i<30;i++) bar(80+(i*117)%787,373+i*5,i%3===0?32:67,3,"#ffeca680");
  for(const side of [0,1]) {
    c.save(); if(side){c.translate(960,0); c.scale(-1,1)}
    for (const layer of [0,1]) {
      const col = layer ? "#14394d" : "#24647b";
      const edge = 443 - layer*104 - side*47;
      for(let i=0;i<edge;i+=9) {
        const h=18+(1-i/edge)*(37+layer*80)*(1+Math.sin(i*13)*.5);
        const y=410+layer*99-(edge-i)*.34;
        poly(col,i-h*.25,y,i,y-h,i+h*.25,y);
      }
      poly(col,0,395+layer*99-edge*.34,edge,409+layer*99,edge+40,427+layer*99,0,540);
      if(layer) poly(col,0,477,edge+74,540,0,540);
    }
    c.restore();
  }
  c.strokeStyle="#fffcdb"; c.lineWidth=4; c.setLineDash([14,12]);c.beginPath(); c.moveTo(192,265);c.bezierCurveTo(340,352,328,167,441,182);c.stroke();
  poly("#f4544f",398,165,563,124,481,208,465,180);
  poly("#fff9e4",398,165,563,124,450,177);
  poly("#b33249",450,177,563,124,462,190,449,198);
  if(id===2) {
    const x=variant?660:38,y=variant?36:416;
    bar(x,y,260,82,"#0f2d43e0",17);
    c.fillStyle="white";c.font="bold 38px Consolas"; c.fillText("▲  860 m",x+30,y+55);
  }
  return el;
}
