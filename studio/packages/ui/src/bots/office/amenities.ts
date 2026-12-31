import * as T from "three";
import { cafeX, dinerSeats, placement } from "./floor.js";
import { furniture } from "./leisure.js";
import { milestones } from "./life.js";

function plaque(parent:T.Group,width:number,height:number,x:number,y:number,z:number){
  const canvas=document.createElement("canvas");
  canvas.width=1024;canvas.height=Math.round(1024*height/width);
  const ctx=canvas.getContext("2d")!;
  const map=new T.CanvasTexture(canvas);map.colorSpace=T.SRGBColorSpace;
  const sign=new T.Mesh(new T.PlaneGeometry(width,height),new T.MeshBasicMaterial({map,toneMapped:false}));
  sign.position.set(x,y,z);parent.add(sign);
  return {ctx,map,sign};
}

export function dining(root:T.Group){
  const {group,box,cylinder,part}=furniture(root);
  const cafe=group({x:cafeX,z:5.72});
  cafe.scale.y=.73;
  const wood=0xc97546,cream=0xffefca,teal=0x227675,cherry=0xdc4734,green=0x70ae4f;
  box(cafe,teal,0,.36,0,2.42,.66,.66,.06);
  box(cafe,wood,0,.72,0,2.56,.115,.8,.05);
  box(cafe,cream,0,.6,.335,2.31,.038,.015);
  const {ctx}=plaque(cafe,1.45,.34,0,.36,.339);
  ctx.fillStyle="#18605d";ctx.fillRect(0,0,1024,256);
  ctx.fillStyle="#ffebbd";ctx.textAlign="center";ctx.font="bold 142px Microsoft YaHei";ctx.fillText("员工餐厅",512,169);
  for(const side of [-1,1]){
    cylinder(cafe,cream,side*1.12,.894,0,.079,.23);
    for(const k of [-1,0,1])cylinder(cafe,wood,side*1.12+k*.027,1.055,0,.012,.25).rotation.z=k*.16;
  }
  const meals=dinerSeats.map(({x},i)=>{
    const dish=group({x,z:5.53});dish.position.y=.576;
    const tray=box(dish,i?teal:cherry,0,.016,0,.87,.036,.43,.017);
    tray.receiveShadow=true;
    if(i){
      box(dish,cream,0,.095,0,.5,.14,.35,.035);
      box(dish,cream,0,.214,.31,.5,.34,.025,.012).rotation.x=1.14;
      box(dish,0xe5aa68,.08,.17,0,.27,.05,.22,.025);
      for(let n=0;n<6;n++)part(dish,[green,cherry,0xffb438][n%3]!,new T.IcosahedronGeometry(.063,1),-.17+n%2*.09,.19,-.1+Math.floor(n/2)*.09);
    }else{
      cylinder(dish,cherry,0,.164,0,.119,.245,.177);
      cylinder(dish,cream,0,.23,0,.168,.05);
      cylinder(dish,0xffc54f,0,.29,0,.16,.014);
      for(let n=0;n<4;n++)part(dish,cream,new T.TorusGeometry(.064,.01,6,16),.05*Math.sin(n*2),.3,.045*Math.cos(n*2)).rotation.x=1.55;
    }
    for(const dx of [-.018,.018])cylinder(dish,wood,-.27+dx,.067,0,.012,.38).rotation.x=1.57;
    const steam=[-1,0,1].map(n=>part(dish,0xfff8e8,new T.SphereGeometry(.017,8,6),n*.07,0,0));
    steam[0]!.material.transparent=true;steam[0]!.material.opacity=.55;
    return {dish,steam};
  });
  return (time:number,noodles:boolean,takeout:boolean)=>meals.forEach(({dish,steam},i)=>{
    dish.visible=i?takeout:noodles;
    steam.forEach((m,k)=>{
      const u=(time*.75+k/3)%1;
      m.position.y=.34+u*.23;m.position.z=Math.sin(time*5+k)*.04;
      m.scale.setScalar(Math.sin(Math.PI*u));m.scale.y*=2.2;
    });
  });
}

export function awardsWall(root:T.Group){
  const {group,box,cylinder,part}=furniture(root);
  const wall=group({x:-.85,z:-6.13});
  const brass=0xf5b842,ink=0x20394f;
  box(wall,ink,0,1.97,0,4.22,2.69,.22,.09);
  box(wall,brass,0,1.25,.09,4.2,.073,.24);
  const {ctx,map}=plaque(wall,4,1.07,0,2.69,.114);
  const cups=milestones.map((_,i)=>{
    const obj=new T.Group();wall.add(obj);obj.position.set((i-3.5)*.495,1.29,.115);
    box(obj,0xb77231,0,.07,0,.258,.115,.175,.025);
    cylinder(obj,brass,0,.19,0,.058,.21,.035);
    cylinder(obj,brass,0,.404,0,.078,.278,.174);
    for(const side of [-1,1])part(obj,brass,new T.TorusGeometry(.084,.016,6,16),side*.13,.43,0);
    return obj;
  });
  let previous=-1;
  return (done:number)=>{
    if(done===previous)return;
    previous=done;
    cups.forEach((cup,i)=>{cup.visible=done>=milestones[i]!});
    ctx.fillStyle="#182f45";ctx.fillRect(0,0,1024,300);
    ctx.fillStyle="#ffe1a0";ctx.font="bold 83px Microsoft YaHei";ctx.textAlign="center";ctx.fillText("公司荣誉墙",512,113);
    ctx.font="bold 56px Microsoft YaHei";ctx.fillStyle="#ebe6d5";ctx.fillText("已完成 "+done+" 项任务",512,217);
    map.needsUpdate=true;
  };
}

// One panoramic texture behind the glass. No per-building lights or network assets.
export function cityWindow(root:T.Group){
  const {ctx,map,sign:plane}=plaque(root,12.6,3.2,0,0,0);
  plane.rotation.y=Math.PI/2;plane.position.set(-9.24,2.15,0);
  const gradient=ctx.createLinearGradient(0,0,0,260);
  gradient.addColorStop(0,"#111934");gradient.addColorStop(.65,"#464e8b");gradient.addColorStop(1,"#f69581");
  ctx.fillStyle=gradient;ctx.fillRect(0,0,1024,280);
  for(let i=0;i<95;i++){ctx.fillStyle="#cfddff";ctx.fillRect((i*73)%1024,(i*i*53)%112,1.5,1.5)}
  ctx.fillStyle="#fff2d0";ctx.beginPath();ctx.arc(696,45,23,0,Math.PI*2);ctx.fill();
  for(let layer=0;layer<3;layer++){
    for(let i=0,x=-12;x<1024;i++){
      const w=24+(i*19+layer*13)%48,y=48+layer*48+((i+7)*37)%96;
      ctx.fillStyle=["#414478","#26365d","#15233e"][layer]!;
      ctx.fillRect(x,y,w,260);ctx.fillRect(x+5,y-9,w/2,12);
      for(let u=5;u<w-5;u+=8)for(let v=y+6;v<260;v+=11){
        ctx.fillStyle=(v*17+u*37+x)%13<5?"#fbc788":(u+v)%3?"#344974":"#88bcea";
        ctx.fillRect(x+u,v,4,5);
      }
      x+=w+3;
    }
  }
  map.needsUpdate=true;return plane;
}

export function deskLamp(root:T.Group,slot:number){
  const {group,box,cylinder}=furniture(root);
  const seat=placement(slot),lamp=group(seat);
  lamp.rotation.y=seat.turn;
  const arm=0x364456;
  cylinder(lamp,arm,.439,.906,.64,.077,.043);
  cylinder(lamp,arm,.439,1.08,.64,.015,.34);
  box(lamp,arm,.367,1.24,.64,.17,.03,.034);
  const shade=cylinder(lamp,0xffb044,.293,1.215,.64,.113,.145,.062);
  const pool=new T.Mesh(new T.CircleGeometry(.216,28),new T.MeshBasicMaterial({color:0xffb040,transparent:true,opacity:.4,depthWrite:false,blending:T.AdditiveBlending}));
  pool.rotation.x=-Math.PI/2;pool.position.set(.176,.889,.61);lamp.add(pool);
  return (lit:boolean)=>{
    pool.visible=lit;shade.material.emissive.setHex(lit?0xffb548:0);
    shade.material.emissiveIntensity=lit?2:0;
  };
}
