import { OfficeOrbit } from "./orbit.js";
import * as T from "three";
import { bays, bossDesk, bossZone, cafeX, cafeZone, galleryZone, floorGrid, placement, seatsPerBay } from "./floor.js";
import { officeCat } from "./cat.js";
import { newWinners, personality, type companyProgress } from "./life.js";
import { furnish } from "./room.js";
import type { Point, Resident, Trip } from "./layout.js";

export interface SceneState {
  mode: "全景" | "跟拍" | "漫游" | "入座" | "逗猫";
  toy:number;
  growth:ReturnType<typeof companyProgress>;
  zone: number;
  focus?: string;
  light: "morning" | "sunset" | "night";
  page: number;
  tags: boolean;
  panel: boolean;
  rows: Resident[];
  trips: Map<string,Trip>;
}
const clamp = T.MathUtils.clamp;
const distance = (a: Point,b:Point) => Math.hypot(a.x-b.x,a.z-b.z);

// Keep a breadcrumb at each corner. If a reply arrives mid-walk, retrace the aisle instead of crossing walls.
function mover(slot:number) {
  const {x,z,turn} = placement(slot);
  const home = {x,z,yaw:turn};
  let path = [home], index = 0, key = "", returning = false;
  const position = {...home};
  return (trip:Trip|undefined, dt:number, reduced:boolean) => {
    const next = JSON.stringify(trip ?? null);
    if (next !== key || returning) {
      if (index > 0 && !returning) {
        index--;
        returning = true;
      }
      if (index === 0 && distance(position,home)<.02 || reduced) {
        key = next;
        path = [home,...(trip?.path ?? [])];
        index = reduced ? path.length-1 : Math.min(1,path.length-1);
        returning = false;
        if (reduced) Object.assign(position,path[index]);
      }
    }
    const goal = path[index]!;
    const d = distance(position,goal);
    const step = Math.min(1,dt*2.15/(d || 1));
    const moving = d>.01;
    const yaw = moving ? Math.atan2(goal.x-position.x,goal.z-position.z) : goal.yaw;
    position.yaw += Math.atan2(Math.sin(yaw-position.yaw),Math.cos(yaw-position.yaw))*Math.min(1,dt*11);
    position.x += (goal.x-position.x)*step;
    position.z += (goal.z-position.z)*step;
    if (!moving) index = returning ? Math.max(0,index-1) : Math.min(path.length-1,index+1);
    const arrived=!returning&&!moving&&index===path.length-1&&distance(position,path[index]!)<.02;
    return {position,moving,away:distance(position,home)>.13,place:arrived?trip?.kind??"desk":"walk"};
  };
}

function monitor(screen:T.MeshBasicMaterial|T.MeshStandardMaterial, row:Resident, picture?:HTMLImageElement) {
  const c=document.createElement("canvas");
  c.width=512; c.height=288;
  const g=c.getContext("2d")!;
  g.fillStyle="#102635";g.fillRect(0,0,512,288);
  if (picture) {
    const s=Math.min(512/picture.naturalWidth,288/picture.naturalHeight);
    const w=picture.naturalWidth*s,h=picture.naturalHeight*s;
    g.drawImage(picture,(512-w)/2,(288-h)/2,w,h);
  } else {
    g.fillStyle=row.color;g.fillRect(0,0,512,12);g.font='bold 29px "Microsoft YaHei"';
    g.fillText(row.project.slice(0,18)||"AMO STUDIO",26,67,456);
    g.fillStyle="#ffffff";g.font='bold 35px "Microsoft YaHei"';
    g.fillText(row.title.slice(0,13)||row.caption,26,134,456);
    g.fillText(row.title.slice(13,26),26,181,456);
    g.font='26px "Microsoft YaHei"';g.fillStyle="#a4dddb";g.fillText(row.caption,26,247,455);
  }
  screen.map!.image=c;screen.map!.needsUpdate=true;
}

export function mountScene(canvas:HTMLCanvasElement,names:string[],read:()=>SceneState,select:(id:string)=>void,fail:()=>void,leaveWalk:()=>void) {
  const scene=new T.Scene();
  const {actors,boss,displays,reviewScreens,expressions,officeLights,fixtures,leisure,city,awards,meals}=furnish(scene,names,read().rows,read().page);
  const renderer=new T.WebGLRenderer({canvas,antialias:true,powerPreference:"high-performance"});
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  renderer.toneMapping=T.ACESFilmicToneMapping;
  renderer.toneMappingExposure=1.05;
  const top=new T.PerspectiveCamera(35,1,.1,160),eye=new T.PerspectiveCamera(64,1,.04,66);
  const background=new T.Color();
  scene.background=background;
  const sky=new T.HemisphereLight(0xfff9f0,0xcfc4b6,1.05),sun=new T.DirectionalLight(0xfff0d4,1.45);
  sun.position.set(-12,16,8);sun.castShadow=true;
  sun.shadow.mapSize.set(2048,2048);
  Object.assign(sun.shadow.camera,{left:-15,right:15,top:15,bottom:-15,near:2,far:48});
  sun.shadow.bias=-.0006;
  const fill=new T.DirectionalLight(0xdce8f5,.45);fill.position.set(12,10,10);scene.add(sky,sun,fill);
  const lighting={
    morning:{bg:0xefeae2,sun:0xfff0d4,direct:1.45,sky:1.05,lamp:.22,bar:.32},
    sunset:{bg:0xe5c6b0,sun:0xffae70,direct:1.55,sky:.78,lamp:.85,bar:.95},
    night:{bg:0x121827,sun:0x7189cf,direct:.35,sky:.25,lamp:0,bar:0},
  };
  const root=canvas.parentElement!;
  const labels=Array.from(root.querySelectorAll<HTMLButtonElement>("[data-resident]"));
  const zones=Array.from(root.querySelectorAll<HTMLButtonElement>("[data-room]"));
  const bossPin=root.querySelector<HTMLButtonElement>("[data-boss]")!;
  const cafePin=root.querySelector<HTMLButtonElement>("[data-cafe]")!;
  const galleryPin=root.querySelector<HTMLButtonElement>("[data-gallery]")!;
  const motions=read().rows.map(r=>mover(r.slot));
  const grid=floorGrid(names.length,read().page),{blocked}=grid;
  const catRoot=new T.Group();
  scene.add(catRoot);
  const kitty=officeCat(catRoot,grid,names.length);
  let growth=read().growth;
  const celebrating=new Map<string,number>();
  // Keep the shader's light count stable even when the entire floor wakes up.
  const deskLights=Array.from({length:Math.min(4,actors.length)},()=>{
    const lamp=new T.PointLight(0xffcb76,0,1.36,1.6);scene.add(lamp);return lamp;
  });
  let napAngle:number|undefined;
  const orbit=new OfficeOrbit(),lastFocus=new T.Vector3();
  const reduced=matchMedia("(prefers-reduced-motion: reduce)");
  const keys=new Set<string>(),walker=new T.Vector3(),anchor=new T.Vector3(),ray=new T.Raycaster();
  const ctrl=new AbortController(),opt={signal:ctrl.signal};
  let width=0,height=0,frame=0,last=0,t=0,nearest=-1,drag:{x:number;y:number;startX:number;startY:number;pan:boolean}|undefined;
  let turn=0,pitch=-.13,mode="",zone=-1,light="";
  let cam:T.Camera=top;
  const zoomBy=(factor:number)=>orbit.zoom(factor,mode==="跟拍"||mode==="逗猫"||zone>=cafeZone);
  function reset(){
    const bay=bays[zone];
    orbit.desiredTarget.set(bay?.cx??.4,bay ? .85 : .7,bay?.cz??.2);
    orbit.desiredRadius=bay?9:22;
    orbit.desiredPhi=Math.PI*.30;
    if(zone===cafeZone){
      orbit.desiredTarget.set(cafeX,.8,5.05);
      orbit.desiredRadius=4.25;orbit.desiredTheta=.42;orbit.desiredPhi=1.19;
    }
    if(zone===galleryZone){
      orbit.desiredTarget.set(-.85,2.05,-6);
      orbit.desiredRadius=5.5;orbit.desiredTheta=.06;orbit.desiredPhi=1.4;
    }
    if(mode==="逗猫"){
      napAngle=kitty.napAngle();
      orbit.desiredRadius=napAngle===undefined?3.32:2.5;
      orbit.desiredTheta=napAngle??.31;orbit.desiredPhi=napAngle===undefined?1.16:.86;
    }
    if(zone===bossZone){
      orbit.desiredTarget.set(bossDesk.x+.56,1.14,bossDesk.z);
      orbit.desiredRadius=8.5;
      orbit.desiredTheta=1.14;
      orbit.desiredPhi=1.07;
    }
    if(mode==="跟拍"){
      const state=read();
      const i=state.rows.findIndex(r=>r.id===state.focus);
      if(i>=0){
        lastFocus.copy(actors[i]!.bot.position);
        orbit.desiredTarget.set(lastFocus.x,.92,lastFocus.z);
        orbit.desiredRadius=4.8;
        orbit.desiredTheta=Math.PI*.23+placement(state.rows[i]!.slot).turn;
      }
    }
    turn=bay&&bay.cz>0?Math.PI:0;pitch=-.13;
    walker.set(bay?.cx??-3.65,1.34,0);
    if(zone===bossZone){walker.z=bossDesk.z;turn=-Math.PI/2}
    if(zone===cafeZone){walker.set(cafeX,1.34,4.6);turn=Math.PI;pitch=-.46}
    if(zone===galleryZone){walker.set(-.85,1.34,-4.7);pitch=.38}
    keys.clear();drag=undefined;
  }
  function resize(){
    width=canvas.clientWidth;height=canvas.clientHeight;
    if(!width||!height)return;
    renderer.setPixelRatio(Math.min(devicePixelRatio||1,2));renderer.setSize(width,height,false);
    top.aspect=width/height;top.updateProjectionMatrix();eye.aspect=width/height;eye.updateProjectionMatrix();
  }
  function camera(s:SceneState,dt:number){
    if(mode!==s.mode||zone!==s.zone){
      if(mode==="跟拍"||mode==="逗猫"||zone>=bossZone)orbit.desiredTheta=Math.PI*.23;
      mode=s.mode;zone=s.zone;reset();
    }
    if(s.panel)keys.clear();
    if(mode==="入座"){
      eye.position.set(bossDesk.x-.95,1.9,bossDesk.z);
      eye.rotation.set(-.41,-Math.PI/2,0,"YXZ");cam=eye;
    }else if(mode==="漫游"){
      turn+=dt*1.9*(+keys.has("ArrowRight")- +keys.has("ArrowLeft"));
      const f=+keys.has("KeyW")+ +keys.has("ArrowUp")- +keys.has("KeyS")- +keys.has("ArrowDown");
      const r=+keys.has("KeyD")- +keys.has("KeyA");
      const step=dt*4.6/Math.max(1,Math.hypot(f,r));
      const dx=(Math.sin(turn)*f+Math.cos(turn)*r)*step,dz=(Math.sin(turn)*r-Math.cos(turn)*f)*step;
      if(!blocked(walker.x+dx,walker.z))walker.x+=dx;
      if(!blocked(walker.x,walker.z+dz))walker.z+=dz;
      eye.position.copy(walker);eye.rotation.set(pitch,-turn,0,"YXZ");cam=eye;
    }else{
      cam=top;
      if(mode==="逗猫"){
        if(napAngle!==kitty.napAngle())reset();
        orbit.desiredTarget.copy(kitty.cat.position).y+=napAngle===undefined?.56:.2;
      }
      const follow=mode==="跟拍"?actors[s.rows.findIndex(r=>r.id===s.focus)]:undefined;
      if(follow){
        orbit.desiredTarget.x+=follow.bot.position.x-lastFocus.x;
        orbit.desiredTarget.z+=follow.bot.position.z-lastFocus.z;
        lastFocus.copy(follow.bot.position);
      }
      orbit.sync(top,dt,reduced.matches);
    }
    cam.updateMatrixWorld();
  }

  const originals=reviewScreens.map(m=>m.map!.image);
  const desktops=actors.map(a=>a.screen.map!.image);
  const walls=displays.map(m=>m.map!.image);
  let picture:HTMLImageElement|undefined, owner="", signature="";
  function updateScreens(s:SceneState) {
    const key=JSON.stringify(s.rows.map(r=>[r.title,r.caption,r.project,r.review]));
    if(key===signature)return;
    signature=key;
    actors.forEach((a,i)=>{
      const row=s.rows[i]!;
      if(row.title||row.project||row.id===owner&&picture)monitor(a.screen,row,row.id===owner?picture:undefined);
      else {a.screen.map!.image=desktops[i];a.screen.map!.needsUpdate=true}
    });
    displays.forEach((m,i)=>{
      const row=s.rows.find(r=>r.id===owner&&Math.floor(r.slot/seatsPerBay)===i);
      if(row&&picture)monitor(m,row,picture);
      else {m.map!.image=walls[i];m.map!.needsUpdate=true}
    });
    reviewScreens.forEach((m,i)=>{
      const row=s.rows.find(r=>r.id===owner);
      if(row&&row.review&&picture)monitor(m,row,i===0?picture:undefined);
      else {m.map!.image=originals[i];m.map!.needsUpdate=true}
    });
  }
  function animate(s:SceneState,dt:number) {
    if(s.light!==light){
      light=s.light;
      const p=lighting[s.light];
      background.setHex(p.bg);sky.intensity=p.sky;sun.intensity=p.direct;sun.color.setHex(p.sun);
      city.visible=light==="night";
      leisure.shade.material.emissiveIntensity=city.visible?0:.85;
      fill.intensity=city.visible?.19:.45;
      officeLights.forEach(l=>l.intensity=p.lamp);
      if(city.visible)boss.light.intensity=.78;
      fixtures.forEach(m=>{m.material.emissiveIntensity=p.bar;m.material.color.setHex(city.visible?0x484e67:0xfff7e8)});
    }
    const states=motions.map((move,i)=>move(s.trips.get(s.rows[i]!.id),dt,reduced.matches));
    const visitors=states.filter(a=>a.place==="boss");
    const visitor=visitors.length?visitors[Math.floor(t/4)%visitors.length]:undefined;
    const bossState=boss.animate(t,dt,s.mode==="入座",reduced.matches,visitor?.position);
    if(canvas.dataset.owner!==bossState)canvas.dataset.owner=bossState;
    const catState=kitty.animate(s,t,dt,reduced.matches,states.some(a=>a.place==="pet"));
    if(canvas.dataset.cat!==catState)canvas.dataset.cat=catState;
    meals(t,states.some(a=>a.place==="noodles"),states.some(a=>a.place==="takeout"));
    awards(s.growth.count);
    if(growth!==s.growth){
      for(const id of newWinners(growth.completed,s.growth.completed)){
        if(s.rows.some(r=>r.id===id))celebrating.set(id,t+4);
      }
      growth=s.growth;
    }
    const chatting=states.filter(a=>a.place==="sofa").length===2;
    const playing=states.filter(a=>a.place==="pingpong").length===2;
    const speaker=chatting?(Math.floor(t/2.3)%2?1:-1):0;
    leisure.animate(t,speaker,playing,states.some(a=>a.place==="arcade"),cam);
    let lightIndex=0;
    for(const l of deskLights)l.intensity=0;
    actors.forEach((a,i)=>{
      const r=s.rows[i]!;
      const {position:p,moving,away,place}=states[i]!;
      labels[i]!.dataset.place=place;
      const step=moving?Math.sin(t*11):0;
      const couch=place==="sofa",game=place==="arcade"||place==="pingpong";
      const petting=place==="pet"&&catState==="pet",eating=place==="noodles"||place==="takeout";
      const celebrate=!reduced.matches&&place==="desk"&&r.status!=="help"&&r.status!=="paused"&&(celebrating.get(r.id)??0)>t;
      labels[i]!.toggleAttribute("data-celebrate",celebrate);
      const jump=celebrate?Math.abs(Math.sin(t*(personality(r.id)==="喜欢庆祝"?7:4))):0;
      a.cheers.visible=celebrate;
      a.cheers.scale.setScalar(.94+.15*jump);
      a.chopsticks.visible=eating;
      const lit=light==="night"&&r.status==="working"&&place==="desk";
      a.lamp(lit);
      if(lit&&lightIndex<deskLights.length){
        const deskLight=deskLights[lightIndex++]!,dir=Math.cos(placement(r.slot).turn);
        deskLight.position.set(p.x+.25*dir,1.15,p.z+.52*dir);
        deskLight.intensity=.57;
      }
      if(labels[i]!.dataset.lit!==String(lit))labels[i]!.dataset.lit=String(lit);
      const speaking=couch&&speaker===-Math.sign(p.yaw);
      const seated=couch||!away;
      a.bot.position.set(p.x,seated?(couch?.26:.18)+Math.sin(t*2.4+i)*.015:.08*Math.abs(step),p.z);a.bot.rotation.y=p.yaw;
      a.bot.position.y+=jump*.36+(petting?.06:0);
      a.rig.position.y=petting?-.24:0;
      a.legs.forEach((leg,k)=>{
        leg.position.z=petting?.21:couch?.52:seated?.252:step*(k?-.198:.198);
        leg.position.y=couch?.39:.162;
      });
      a.mug.visible=place==="coffee";a.shadeNode.visible=hovered===i;
      a.shadeNode.position.y=(.05-a.bot.position.y)*1.8;
      const paused=r.status==="paused",talk=place==="meeting"||place==="visit"||place==="social";
      a.screen.color.set(away||paused||city.visible&&!lit?0x445269:0xffffff);
      a.screen.emissiveIntensity=city.visible?(lit?.76:0):.16;
      a.head.position.y=petting?1.38:1.6326;
      a.head.rotation.y=couch?Math.sign(p.yaw)*.35:talk?.22*Math.sin(t*2+i):0;
      a.head.rotation.x=paused?.28:place==="boss"?-.21+.035*Math.sin(t*3+i):couch&&chatting&&!speaking?.13*Math.max(0,Math.sin(t*6)):.04*Math.sin(1.6*t+i);
      if(petting||eating)a.head.rotation.x=.31+.08*Math.sin(t*4);
      const blink=(t+i*1.35)%4.53<.125;
      a.face.material=paused?expressions.nap:blink?expressions.blink:talk||couch||game||petting||eating||celebrate||a.mug.visible?expressions.happy:expressions.normal;
      a.arms.forEach((arm,k)=>{
        const typing=-.58+Math.sin(t*10+i)*(k?-.1:.1);
        arm.position.y=petting?.79:.9216;
        arm.position.z=petting?.51:eating?.34:place==="pingpong"&&playing&&k?.24:.0162;
        arm.rotation.x=celebrate?-2.35-jump*.53:petting?-1.92+.38*Math.sin(t*6+k):
          eating?(k?-1.45+.74*Math.sin(t*4):-.93):moving?step*(k?.38:-.38):talk||speaking?-.64-.69*Math.max(0,Math.sin(t*4+i+2*k)):
          couch?-.32:place==="arcade"?-2.36+.22*Math.sin(t*12+k*3):
          place==="pingpong"?(playing&&k?-2.15+.13*Math.sin(t*3.71):-.37):
          place==="review"?(k?0:-1.55+.25*Math.sin(t*3)):
          place==="boss"?(k?-2.55+.32*Math.sin(t*4+i):-.24):
          a.mug.visible?(k?-1.12-.47*Math.sin(t*2):0):
          r.status==="help"&&k?-2.7+.21*Math.sin(3*t):paused?0:typing;
        if(k)a.mug.rotation.x=-arm.rotation.x;
      });
    });
  }
  // Read the visible surface under the reticle, not the projected nameplate or
  // the larger pick cylinder used for overhead clicks. Furniture can block it.
  const owners=new Map<T.Object3D,number>();
  actors.forEach(({bot},i)=>owners.set(bot,i));
  const aimPoint=new T.Vector2(0,0);
  function aimedActor(){
    scene.updateMatrixWorld();
    ray.setFromCamera(aimPoint,eye);
    for(const {object,distance} of ray.intersectObjects(scene.children,true)){
      if(distance<eye.near||!(object instanceof T.Mesh)||object.material.transparent)continue;
      let node:T.Object3D|null=object;
      while(node&&node.visible&&!owners.has(node))node=node.parent;
      if(!node)return -1;
      if(node.visible)return owners.get(node)!;
    }
    return -1;
  }
  function project(s:SceneState){
    let best=Infinity;
    nearest=mode==="漫游"&&!s.panel&&canvas.dataset.looking?aimedActor():-1;
    const used:{x:number;y:number}[]=[];
    actors.forEach(({bot},i)=>{
      const label=labels[i]!,r=s.rows[i]!;
      const trip=s.trips.get(r.id)?.kind;
      if(mode!=="漫游"&&(zone===bossZone&&trip!=="boss"||zone===galleryZone||zone===cafeZone&&trip!=="noodles"&&trip!=="takeout"||mode==="逗猫"&&trip!=="pet")){
        label.hidden=true;return;
      }
      anchor.copy(bot.position);anchor.y=mode==="入座"||zone===cafeZone?1.52:1.68+Math.max(0,bot.position.y-.18);anchor.project(cam);
      const x=(anchor.x+1)*width/2,y=(1-anchor.y)*height/2;
      const near=anchor.z>=-1&&anchor.z<=1&&x>26&&x<width-26&&y>62&&y<height-35;
      if(near&&mode!=="漫游"){
        const score=Math.hypot(anchor.x,anchor.y);
        if(score<best){nearest=i;best=score}
      }
      const full=mode!=="全景"||zone>=0||s.trips.has(r.id)||hovered===i;
      const flag=!full&&(r.status==="help"||r.status==="review");
      const overlaps=(pos:number)=>used.some(a=>Math.abs(x-a.x)<(flag?36:109)&&Math.abs(pos-a.y)<39);
      const offsetY=overlaps(y)&&y>135?y-41:y;
      const show=near&&!s.panel&&s.tags&&(full||flag)&&(!overlaps(offsetY)||mode==="漫游"&&nearest===i);
      label.hidden=!show;
      if(show){
        label.classList.toggle("compact",flag);
        label.style.left=clamp(x,64,width-64)+"px";label.style.top=offsetY+"px";used.push({x,y:offsetY});
      }
    });
    labels.forEach((b,i)=>b.classList.toggle("nearest",mode==="漫游"&&nearest===i));
    function pinAt(pin:HTMLButtonElement,x:number,y:number,z:number){
      pin.hidden=mode!=="全景"||zone>=0||s.panel;
      if(pin.hidden)return;
      anchor.set(x,y,z).project(cam);
      pin.style.left=clamp((anchor.x+1)*width/2,82,width-82)+"px";
      pin.style.top=clamp((1-anchor.y)*height/2,104,height-66)+"px";
    }
    pinAt(bossPin,bossDesk.x-.75,3.13,bossDesk.z);
    pinAt(cafePin,cafeX,1.4,5.72);
    pinAt(galleryPin,-.85,3.6,-6.05);
    zones.forEach((pin,i)=>{
      const bay=bays[i]!;
      pinAt(pin,bay.cx-2.05,1.55,bay.cz);
    });
  }
  function tick(now:number) {
    frame=requestAnimationFrame(tick);
    if(!width||!height)return;
    const dt=Math.min(.05,(now-last)/1000);last=now;
    const s=read(); if(!reduced.matches)t+=dt;
    animate(s,dt);updateScreens(s);camera(s,dt);project(s);renderer.render(scene,cam);
  }
  let intersecting=true,hovered=-1;
  function schedule(){
    cancelAnimationFrame(frame);keys.clear();drag=undefined;
    if(intersecting&&!document.hidden)frame=requestAnimationFrame(tick);
    else releaseMouse();
  }
  const visible=new IntersectionObserver(entries=>{intersecting=!!entries[0]?.isIntersecting;schedule()});
  const observer=new ResizeObserver(resize);
  observer.observe(canvas);visible.observe(canvas);resize();
  document.addEventListener("visibilitychange",schedule,opt);
  let locked=false,pending=false;
  const walking=()=>read().mode==="漫游"&&!read().panel;
  function releaseMouse(){
    keys.clear();drag=undefined;locked=false;pending=false;
    delete canvas.dataset.looking;
    clearHover();
    if(document.pointerLockElement===canvas)document.exitPointerLock();
  }
  function lockMouse(){
    if(!walking()||pending||document.pointerLockElement)return;
    clearHover();canvas.focus({preventScroll:true});
    canvas.dataset.looking="true";
    pending=true;
    // Non-focusable Electron windows can reject pointer lock. Keep mouse look
    // available within the office and retry native capture on a canvas click.
    canvas.requestPointerLock().catch(()=>{pending=false});
  }
  document.addEventListener("pointerlockchange",()=>{
    if(document.pointerLockElement===canvas){
      if(!pending||!walking()){releaseMouse();return}
      pending=false;locked=true;
    }else if(locked){
      // Chromium can consume Escape before the renderer receives keydown.
      releaseMouse();
      if(walking())leaveWalk();
    }
  },opt);
  document.addEventListener("pointerlockerror",()=>{pending=false},opt);
  window.addEventListener("blur",releaseMouse,opt);
  window.addEventListener("mousemove",e=>{
    if(!walking()||!canvas.dataset.looking)return;
    if(document.pointerLockElement!==canvas&&!root.parentElement?.contains(e.target as Node))return;
    turn+=e.movementX*.006;
    pitch=clamp(pitch-e.movementY*.005,-1,.8);
  },opt);
  root.addEventListener("keydown",e=>{
    if(read().panel||e.altKey||e.ctrlKey||e.metaKey||e.target instanceof HTMLInputElement)return;
    if(e.code==="KeyE"&&nearest>=0&&!e.repeat&&mode===read().mode)select(read().rows[nearest]!.id);
    if(e.code==="KeyR")reset();
    if(mode==="漫游"&&e.code.startsWith("Arrow"))e.preventDefault();
    keys.add(e.code);
  },opt);
  window.addEventListener("keyup",e=>keys.delete(e.code),opt);
  canvas.addEventListener("contextmenu",e=>e.preventDefault(),opt);
  canvas.addEventListener("pointerdown",e=>{
    if(read().panel)return;
    if(walking()){
      if(!canvas.dataset.looking)lockMouse();
      else if(e.button===0&&mode==="漫游"&&nearest>=0)select(read().rows[nearest]!.id);
      else if(document.pointerLockElement!==canvas)lockMouse();
      return;
    }
    canvas.focus();canvas.setPointerCapture(e.pointerId);
    drag={pan:e.button===2,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY};
  },opt);
  const hitPoint=new T.Vector2(),center=new T.Vector3();
  const pickShape=new T.CylinderGeometry(.38,.38,1.32,8);
  const pickMaterial=new T.MeshBasicMaterial({visible:false});
  const hits=actors.map((_,index)=>{
    const mesh=new T.Mesh(pickShape,pickMaterial);
    mesh.userData.index=index;
    return mesh;
  });
  function pick(e:PointerEvent){
    const rect=canvas.getBoundingClientRect();
    ray.setFromCamera(hitPoint.set(2*(e.clientX-rect.left)/width-1,1-2*(e.clientY-rect.top)/height),cam);
    hits.forEach((hit,i)=>{
      center.copy(actors[i]!.bot.position);
      hit.position.set(center.x,.66,center.z);
      hit.updateMatrixWorld();
    });
    return Number(ray.intersectObjects(hits,false)[0]?.object.userData.index??-1);
  }
  function clearHover(){hovered=-1;canvas.style.cursor=""}
  canvas.addEventListener("pointerleave",clearHover,opt);
  canvas.addEventListener("pointermove",e=>{
    if(walking())return;
    if(!drag){
      hovered=pick(e);
      canvas.style.cursor=hovered>=0?"pointer":"grab";
      return;
    }
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    drag.x=e.clientX;drag.y=e.clientY;
    if(mode==="入座")return;
    if(drag.pan)orbit.pan(dx,dy);
    else orbit.rotate(dx,dy);
  },opt);
  canvas.addEventListener("pointercancel",()=>{drag=undefined;clearHover()},opt);
  canvas.addEventListener("pointerup",e=>{
    if(!drag)return;
    const moved=Math.hypot(e.clientX-drag.startX,e.clientY-drag.startY);
    drag=undefined;
    if(moved>=5||read().panel||e.button!==0)return;
    const i=pick(e);
    if(i>=0)select(read().rows[i]!.id);
  },opt);
  canvas.addEventListener("wheel",e=>{
    e.preventDefault();
    if(mode!=="漫游"&&mode!=="入座")zoomBy(e.deltaY>0?1.09:.92);
  },{...opt,passive:false});
  canvas.addEventListener("webglcontextlost",fail,opt);
  schedule();
  return {reset,zoomBy,lockMouse,releaseMouse,preview(id:string,image?:HTMLImageElement){owner=id;picture=image;signature="";updateScreens(read())},
    dispose(){
      releaseMouse();
      ctrl.abort();cancelAnimationFrame(frame);observer.disconnect();visible.disconnect();
      const materials=new Set<T.Material>(Object.values(expressions)),geometries=new Set<T.BufferGeometry>();
      scene.traverse(item=>{
        if(item instanceof T.InstancedMesh)item.dispose();
        if(item instanceof T.Mesh){geometries.add(item.geometry);materials.add(item.material)}
      });
      geometries.forEach(g=>g.dispose());
      materials.forEach(m=>{if("map" in m&&m.map instanceof T.Texture)m.map.dispose();m.dispose()});
      pickShape.dispose();pickMaterial.dispose();sun.shadow.dispose();renderer.dispose();renderer.forceContextLoss();
    }
  };
}
