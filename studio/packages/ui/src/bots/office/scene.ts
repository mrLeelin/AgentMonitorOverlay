import * as T from "three";
import { furnish, placement } from "./room.js";
import type { Point, Resident, Trip } from "./layout.js";

export interface SceneState {
  mode: "全景" | "跟拍" | "漫游";
  zone: number;
  focus?: string;
  night: boolean;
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
    const step = Math.min(1,dt*3.65/(d || 1));
    const moving = d>.01;
    const yaw = moving ? Math.atan2(goal.x-position.x,goal.z-position.z) : goal.yaw;
    position.yaw += Math.atan2(Math.sin(yaw-position.yaw),Math.cos(yaw-position.yaw))*Math.min(1,dt*13);
    position.x += (goal.x-position.x)*step;
    position.z += (goal.z-position.z)*step;
    if (!moving) index = returning ? Math.max(0,index-1) : Math.min(path.length-1,index+1);
    return {position,moving,away:distance(position,home)>.13};
  };
}

function obstructed(x:number,z:number,desks:ReturnType<typeof placement>[]) {
  const local = Math.abs(x-14*Math.round(x/14));
  if (Math.abs(x)>20.45 || z< -8.13 || z>9.62 || z<-.5 && local>6.43 || Math.abs(z+.57)<.45 && local>2) return true;
  if (z>3.5) {
    const room=Math.round(x/8.4),side=Math.abs(x-room*8.4);
    if (side>3.94 || (room===0||room===2)&&side<3.1&&z<4.4) return true;
    if (room===-2) return side<2.88&&z>4.52&&z<9.03;
    if (room===-1) return side<3.07&&z>4.6&&z<8.97;
    if (room===1) return side<3&&Math.abs(z-5.49)<.5||side<2.2&&Math.abs(z-8.07)<1;
    return side<3.1&&Math.abs(z-7.07)<1;
  }
  return desks.some(p=>{
    const dx=x-p.x,dz=z-p.z,a=Math.cos(p.turn),b=Math.sin(p.turn);
    return dx*dx+dz*dz<.93||Math.abs(dx*a-dz*b)<1.54&&Math.abs(dx*b+dz*a-.85)<.84;
  });
}

function monitor(screen:T.MeshBasicMaterial, row:Resident, picture?:HTMLImageElement) {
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

export function mountScene(canvas:HTMLCanvasElement,names:string[],read:()=>SceneState,select:(id:string)=>void,fail:()=>void) {
  const scene=new T.Scene();
  const {actors,displays,reviewScreens}=furnish(scene,names,read().rows);
  const renderer=new T.WebGLRenderer({canvas,antialias:true,alpha:true,powerPreference:"low-power"});
  renderer.shadowMap.enabled=true; renderer.shadowMap.autoUpdate=false; renderer.shadowMap.needsUpdate=true;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  const top=new T.OrthographicCamera(-1,1,1,-1,.1,105),eye=new T.PerspectiveCamera(64,1,.04,66);
  const sky=new T.HemisphereLight(0xfffaff,0xe3dbff,1.65),sun=new T.DirectionalLight(0xffedd5,1.97);
  sun.position.set(-12,33,21);sun.castShadow=true;
  sun.shadow.mapSize.set(2048,2048);
  Object.assign(sun.shadow.camera,{left:-25,right:25,top:22,bottom:-22,far:80});
  sun.shadow.normalBias=.025;sun.shadow.bias=-.00022;
  const fill=new T.DirectionalLight(0xc5eaff,.8);fill.position.set(7,5,-6);scene.add(sky,sun,fill);
  const lamps=[-14,0,14].map(x=>{const light=new T.PointLight(0xffc386,0,13);light.position.set(x,5,-4);scene.add(light);return light});
  const root=canvas.parentElement!;
  const labels=Array.from(root.querySelectorAll<HTMLButtonElement>("[data-resident]"));
  const zones=Array.from(root.querySelectorAll<HTMLButtonElement>("[data-room]"));
  const motions=read().rows.map(r=>mover(r.slot));
  const desks=read().rows.map(r=>placement(r.slot));
  const reduced=matchMedia("(prefers-reduced-motion: reduce)");
  const keys=new Set<string>(),walker=new T.Vector3(),anchor=new T.Vector3(),target=new T.Vector3(),ray=new T.Raycaster();
  const ctrl=new AbortController(),opt={signal:ctrl.signal};
  let width=0,height=0,frame=0,last=0,t=0,nearest=-1,drag:{x:number;y:number;yaw:number;tilt:number}|undefined;
  let angle=.16,tilt=.79,zoom=1,turn=0,pitch=-.13,mode="",zone=-1,night=false;
  let cam:T.Camera=top;
  const zoomBy=(delta:number)=>{zoom=clamp(zoom+delta,.74,2.1)};
  function reset(){
    angle=.16;tilt=.79;zoom=1;turn=0;pitch=-.13;
    walker.set((zone>=0?zone-1:0)*14,1.84,2.83);keys.clear();drag=undefined;
  }
  function resize(){
    width=canvas.clientWidth;height=canvas.clientHeight;
    if(!width||!height)return;
    renderer.setPixelRatio(Math.min(devicePixelRatio,1.55));renderer.setSize(width,height,false);
    eye.aspect=width/height;eye.updateProjectionMatrix();
  }
  function camera(s:SceneState,dt:number){
    if(mode!==s.mode||zone!==s.zone){mode=s.mode;zone=s.zone;reset()}
    if(s.panel)keys.clear();
    if(mode==="漫游"){
      turn+=dt*1.9*(+keys.has("ArrowRight")- +keys.has("ArrowLeft"));
      const f=+keys.has("KeyW")+ +keys.has("ArrowUp")- +keys.has("KeyS")- +keys.has("ArrowDown");
      const r=+keys.has("KeyD")- +keys.has("KeyA");
      const dx=(Math.sin(turn)*f+Math.cos(turn)*r)*dt*4.6,dz=(Math.sin(turn)*r-Math.cos(turn)*f)*dt*4.6;
      if(!obstructed(walker.x+dx,walker.z,desks))walker.x+=dx;
      if(!obstructed(walker.x,walker.z+dz,desks))walker.z+=dz;
      eye.position.copy(walker);eye.rotation.set(pitch,-turn,0,"YXZ");cam=eye;
    }else{
      cam=top;
      const follow=mode==="跟拍"?actors[s.rows.findIndex(r=>r.id===s.focus)]:undefined;
      const elev=follow?clamp(tilt-.18,.28,1.2):tilt;
      const all=zone<0,w=all?43:14.7,d=all?20.45:10.3;
      const across=w*Math.cos(angle)+d*Math.abs(Math.sin(angle)),deep=d*Math.cos(angle)+w*Math.abs(Math.sin(angle));
      target.set(all?0:(zone-1)*14,1.45,all?0:-4.74);
      if(follow)target.set(follow.bot.position.x,1.4,follow.bot.position.z);
      const span=(follow?Math.max(7.8,12*height/width):Math.max(across*height/width*1.065,(4.65*Math.cos(elev)+deep*Math.sin(elev))*height/Math.max(160,height-154)))/zoom;
      const half=span*width/height/2;
      Object.assign(top,{left:-half,right:half,top:span/2,bottom:-span/2});top.updateProjectionMatrix();
      top.position.set(Math.sin(angle)*Math.cos(elev),Math.sin(elev),Math.cos(angle)*Math.cos(elev)).multiplyScalar(52).add(target);
      top.lookAt(target);
    }
    cam.updateMatrixWorld();
  }

  const originals=reviewScreens.map(m=>m.map!.image);
  const walls=displays.map(m=>m.map!.image);
  let picture:HTMLImageElement|undefined, owner="", signature="";
  function updateScreens(s:SceneState) {
    const key=JSON.stringify(s.rows.map(r=>[r.title,r.caption,r.project,r.review]));
    if(key===signature)return;
    signature=key;
    actors.forEach((a,i)=>{
      const row=s.rows[i]!;
      monitor(a.screen,row,row.id===owner?picture:undefined);
    });
    displays.forEach((m,i)=>{
      const row=s.rows.find(r=>r.id===owner&&Math.floor(r.slot/8)===i);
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
    if(s.night!==night){
      night=s.night;sky.intensity=night?.45:1.65;sun.intensity=night?.19:1.97;
      fill.color.set(night?0x659aff:0xc5eaff);
      lamps.forEach(l=>l.intensity=night?57:0);
    }
    actors.forEach((a,i)=>{
      const r=s.rows[i]!,trip=s.trips.get(r.id);
      const {position:p,moving,away}=motions[i]!(trip,dt,reduced.matches);
      const place=moving?"walk":trip?.kind??"desk";
      labels[i]!.dataset.place=place;
      const step=moving?Math.sin(t*13):0;
      a.bot.position.set(p.x,moving?.04+.062*Math.abs(step):0,p.z);a.bot.rotation.y=p.yaw;
      a.legs.forEach((leg,k)=>{leg.visible=away&&place!=="meeting";leg.rotation.x=step*(k?.52:-.52)});
      a.mug.visible=place==="coffee";a.shadeNode.visible=away;
      const idle=r.status==="idle",paused=r.status==="paused",talk=place==="meeting"||place==="visit";
      a.screen.color.set(away||paused?0x445269:0xffffff);
      a.head.position.y=1.79+(paused?-.09:.027*Math.sin(2*t+i));
      a.head.rotation.y=away?.22*Math.sin(t*2+i):-Math.sign(p.yaw)*.33+.126*Math.sin(t+i);
      a.head.rotation.x=paused?.32:.08+.07*Math.sin((talk?4:2)*t+i);
      a.eyes.forEach(eye=>eye.scale.y=paused||(t+i*1.35)%4.53<.125?.016:.116);
      a.arms.forEach((arm,k)=>{
        const typing=r.status==="working"?.105*Math.sin(11*t+k*3+i):0;
        arm.rotation.x=moving?1.35+step*(k?-.55:.55):talk?.32-.69*Math.max(0,Math.sin(t*4+i+2*k)):
          place==="review"?(k?1.18:-.38+.25*Math.sin(t*3)):
          a.mug.visible?(k?-.35-.47*Math.sin(t*2):1.24):
          r.status==="help"&&k?-1.52+.21*Math.sin(3*t):idle||paused?.9:.206+typing;
        if(k)a.mug.rotation.x=-arm.rotation.x;
      });
    });
  }
  function project(s:SceneState){
    let best=Infinity;nearest=-1;
    const used:{x:number;y:number}[]=[];
    actors.forEach(({bot},i)=>{
      const label=labels[i]!,r=s.rows[i]!;
      anchor.copy(bot.position);anchor.y=2.72;anchor.project(cam);
      const x=(anchor.x+1)*width/2,y=(1-anchor.y)*height/2;
      const near=anchor.z>=-1&&anchor.z<=1&&x>26&&x<width-26&&y>62&&y<height-35;
      if(near){
        const score=mode==="漫游"?walker.distanceTo(bot.position)+Math.abs(anchor.x)*1.8:Math.hypot(anchor.x,anchor.y);
        if(score<best&&(mode!=="漫游"||score<6.5)){nearest=i;best=score}
      }
      const full=mode!=="全景"||zone>=0||actors.length<=8||s.trips.has(r.id);
      const flag=!full&&(r.status==="help"||r.status==="review");
      const overlaps=(pos:number)=>used.some(a=>Math.abs(x-a.x)<(flag?36:109)&&Math.abs(pos-a.y)<39);
      const offsetY=overlaps(y)&&y>135?y-41:y;
      const show=near&&!s.panel&&s.tags&&(full||flag)&&!overlaps(offsetY);
      label.hidden=!show;
      if(show){
        label.classList.toggle("compact",flag);
        label.style.left=clamp(x,64,width-64)+"px";label.style.top=offsetY+"px";used.push({x,y:offsetY});
      }
    });
    labels.forEach((b,i)=>b.classList.toggle("nearest",mode==="漫游"&&nearest===i));
    zones.forEach((pin,i)=>{
      pin.hidden=mode!=="全景"||zone>=0||s.panel;
      if(pin.hidden)return;
      anchor.set((i-1)*14,4.33,-9.42).project(cam);
      pin.style.left=clamp((anchor.x+1)*width/2,82,width-82)+"px";
      pin.style.top=clamp((1-anchor.y)*height/2,104,height-66)+"px";
    });
  }
  function tick(now:number) {
    frame=requestAnimationFrame(tick);
    if(!width||!height||now-last<32)return;
    const dt=Math.min(.09,(now-last)/1000);last=now;
    const s=read(); if(!reduced.matches)t+=dt;
    animate(s,dt);updateScreens(s);camera(s,dt);project(s);renderer.render(scene,cam);
  }
  let intersecting=true,moved=false;
  function schedule(){
    cancelAnimationFrame(frame);keys.clear();drag=undefined;
    if(intersecting&&!document.hidden)frame=requestAnimationFrame(tick);
  }
  const visible=new IntersectionObserver(entries=>{intersecting=!!entries[0]?.isIntersecting;schedule()});
  const observer=new ResizeObserver(resize);
  observer.observe(canvas);visible.observe(canvas);resize();
  document.addEventListener("visibilitychange",schedule,opt);
  window.addEventListener("blur",()=>keys.clear(),opt);
  root.addEventListener("keydown",e=>{
    if(read().panel||e.altKey||e.ctrlKey||e.metaKey||e.target instanceof HTMLInputElement)return;
    if(e.code==="KeyE"&&nearest>=0&&!e.repeat)select(read().rows[nearest]!.id);
    if(e.code==="KeyR")reset();
    if(mode==="漫游"&&e.code.startsWith("Arrow"))e.preventDefault();
    keys.add(e.code);
  },opt);
  window.addEventListener("keyup",e=>keys.delete(e.code),opt);
  canvas.addEventListener("pointerdown",e=>{
    if(read().panel)return;
    canvas.focus();canvas.setPointerCapture(e.pointerId);moved=false;
    drag={x:e.clientX,y:e.clientY,yaw:mode==="漫游"?turn:angle,tilt:mode==="漫游"?pitch:tilt};
  },opt);
  canvas.addEventListener("pointermove",e=>{
    if(!drag)return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(Math.abs(dx)+Math.abs(dy)>4)moved=true;
    if(mode==="漫游"){turn=drag.yaw-dx*.006;pitch=clamp(drag.tilt+dy*.005,-1,.8)}
    else {angle=clamp(drag.yaw-dx*.005,-.9,.9);tilt=clamp(drag.tilt+dy*.004,.36,1.23)}
  },opt);
  canvas.addEventListener("pointercancel",()=>{drag=undefined},opt);
  canvas.addEventListener("pointerup",e=>{
    if(!drag)return;
    drag=undefined;if(moved||read().panel)return;
    const rect=canvas.getBoundingClientRect();
    ray.setFromCamera(new T.Vector2(2*(e.clientX-rect.left)/width-1,1-2*(e.clientY-rect.top)/height),cam);
    const hit=ray.intersectObjects(actors.map(a=>a.bot),true)[0];
    if(hit){
      const i=actors.findIndex(a=>a.bot.getObjectById(hit.object.id));
      if(i>=0)select(read().rows[i]!.id);
    }
  },opt);
  canvas.addEventListener("wheel",e=>{if(mode!=="漫游")zoomBy(-Math.sign(e.deltaY)*.11)},opt);
  canvas.addEventListener("webglcontextlost",fail,opt);
  schedule();
  return {reset,zoomBy,preview(id:string,image?:HTMLImageElement){owner=id;picture=image;signature="";updateScreens(read())},
    dispose(){
      ctrl.abort();cancelAnimationFrame(frame);observer.disconnect();visible.disconnect();
      const materials=new Set<T.Material>(),geometries=new Set<T.BufferGeometry>();
      scene.traverse(item=>{
        if(item instanceof T.InstancedMesh)item.dispose();
        if(item instanceof T.Mesh){geometries.add(item.geometry);materials.add(item.material)}
      });
      geometries.forEach(g=>g.dispose());
      materials.forEach(m=>{if("map" in m&&m.map instanceof T.Texture)m.map.dispose();m.dispose()});
      sun.shadow.dispose();renderer.dispose();renderer.forceContextLoss();
    }
  };
}
