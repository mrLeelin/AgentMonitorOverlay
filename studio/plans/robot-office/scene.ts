import * as T from "three";
import { floor, people, situation } from "./demo";
import { pose, cast, type Day } from "./day";
import { furnish } from "./room";

export type View = { day?:Day; zone:number; walk:boolean; selected:number; panel:boolean; tags:boolean };
const clamp=T.MathUtils.clamp;
export function start(canvas: HTMLCanvasElement, view: View, select:(i:number)=>void, fail:()=>void) {
  const renderer=new T.WebGLRenderer({canvas,antialias:true,alpha:true,powerPreference:"low-power"});
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate=false;
  renderer.shadowMap.needsUpdate=true;
  const scene=new T.Scene(), top=new T.OrthographicCamera(-1,1,1,-1,.1,80), eye=new T.PerspectiveCamera(61,1,.04,65);
  const sky=new T.HemisphereLight(0xfffaff,0xe3dbff,1.65);
  const sun=new T.DirectionalLight(0xffedd5,1.97);
  sun.position.set(-4,11,7).multiplyScalar(floor?3:1); sun.castShadow=true;
  sun.shadow.mapSize.set(2048,2048);
  Object.assign(sun.shadow.camera,{left:-10,right:10,bottom:-9,top:9,near:1,far:30});
  if(floor)Object.assign(sun.shadow.camera,{left:-25,right:25,top:22,bottom:-22,far:80});
  sun.shadow.normalBias=.024; sun.shadow.bias=-.00024;
  const fill=new T.DirectionalLight(0xc5eaff,.8);fill.position.set(7,5,-6);scene.add(sky,sun,fill);
  const {actors,focus}=furnish(scene);
  const lamps=floor?[-14,0,14].map(x=>{
    const lamp=new T.PointLight(0xffbf77,0,12);lamp.position.set(x,5,-4);scene.add(lamp);return lamp;
  }):[];
  const screens:T.MeshBasicMaterial[]=[];
  scene.traverse(o=>{if(o instanceof T.Mesh&&o.material instanceof T.MeshBasicMaterial&&o.material.map&&!o.material.transparent)screens.push(o.material)});
  let previous=-1;
  const signs=[0,1,2].map(i=>scene.getObjectByName("sign"+i) as T.Mesh<T.PlaneGeometry,T.MeshBasicMaterial>|undefined);
  let signKey="";
  let isolated=-1;
  const labels=people.map((_,i)=>document.getElementById("seat"+i)!);
  const anchor=new T.Vector3(),target=new T.Vector3();
  const keys=new Set<string>(), ray=new T.Raycaster();
  let width=0,height=0,frame=0,last=0,t=0,nearest=-1,moved=false;
  let drag:{x:number;y:number;turn:number;pitch:number}|null=null;
  let angle=floor?.16:.443,tilt=floor?.79:.55,zoom=1,turn=0,pitch=-.13;
  let camera:T.Camera=top;
  const walker = new T.Vector3(-.55,1.84,3.85);
  const motion=matchMedia("(prefers-reduced-motion: reduce)");
  function reset(){
    angle=floor?.16:.443;tilt=floor?.79:.55;zoom=1;turn=0;pitch=-.13;walker.set(floor&&view.zone>=0?(view.zone-1)*14:floor?0:-.55,1.84,floor?2.77:3.85);keys.clear();
  }
  function resize(){
    width=canvas.clientWidth;height=canvas.clientHeight;
    if(width*height<1)return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio,1.65));renderer.setSize(width,height,false);
    eye.aspect=width/height;eye.updateProjectionMatrix();
  }
  const observer=new ResizeObserver(resize);observer.observe(canvas);resize();
  function collide(x:number,z:number) {
    if(floor) {
      const local=Math.abs(x-14*Math.round(x/14));
      if(Math.abs(x)>20.51||z< -8.21||z>9.61||z<-.53&&local>6.47||Math.abs(z+.57)<.45&&local>2)return true;
      if(z>3.52){
        const room=Math.round(x/8.4),side=Math.abs(x-room*8.4);
        if(side>3.96||(!view.day||room===0||room===2)&&z<4.3&&side<3.08)return true;
        if(room===-2&&side<2.89&&z>4.53&&z<9.04)return true;
        if(room===-1&&side<3.07&&z>4.58&&z<8.98)return true;
        if(room===1&&((side<3&&Math.abs(z-5.49)<.47)||(side<2.17&&Math.abs(z-8.07)<1)))return true;
        if((room===0||room===2)&&side<3.07&&Math.abs(z-7.07)<1)return true;
      }
    } else if(x< -6.32||x>4.42||z< -2.74||z>3.94)return true;
    return people.some((p,i)=>{
      if(view.day&&i>=view.day.size)return false;
      const dx=x-p.place[0], dz=z-p.place[1], a=Math.cos(p.turn),b=Math.sin(p.turn);
      return dx*dx+dz*dz<.9||Math.abs(dx*a-dz*b)<1.55 && Math.abs(dx*b+dz*a-.85)<.824;
    });
  }
  function setCamera(dt:number) {
    const wide=width>=800, panelWidth=view.panel&&wide?Math.min(390,width*.34)+44:0;
    const focused=view.selected>=0&&wide;
    if(isolated!==(focused?view.selected:-1)){
      isolated=focused?view.selected:-1;focus(isolated);renderer.shadowMap.needsUpdate=true;
    }
    if(view.walk&&!focused) {
      if(!view.panel) {
        turn+=dt*1.7*(+keys.has("ArrowRight")- +keys.has("ArrowLeft"));
        const f=+keys.has("KeyW") + +keys.has("ArrowUp")- +keys.has("KeyS")- +keys.has("ArrowDown");
        const r=+keys.has("KeyD")- +keys.has("KeyA");
        const dx=(Math.sin(turn)*f+Math.cos(turn)*r)*dt*3.1, dz=(Math.sin(turn)*r-Math.cos(turn)*f)*dt*3.1;
        if(!collide(walker.x+dx,walker.z))walker.x+=dx;
        if(!collide(walker.x,walker.z+dz))walker.z+=dz;
      }
      eye.position.copy(walker); eye.rotation.set(pitch,-turn,0,"YXZ");camera=eye;
    } else {
      camera=top;
      let yaw=angle,elev=tilt;
      target.set(0,1.55,0);
      let span=Math.max((14.9*Math.abs(Math.cos(angle))+9*Math.abs(Math.sin(angle)))*height/Math.max(1,width-panelWidth)*1.09,
        (4.85*Math.cos(tilt)+(8.9*Math.abs(Math.cos(angle))+14.6*Math.abs(Math.sin(angle)))*Math.sin(tilt))*height/Math.max(175,height-158));
      if(floor) {
        const all=view.zone<0;
        const w=all?43:14.5,d=all?20.45:10;
        target.set(all?0:(view.zone-1)*14,1.4,all?0:-4.65);
        const across=w*Math.cos(angle)+d*Math.abs(Math.sin(angle));
        const deep=d*Math.cos(angle)+w*Math.abs(Math.sin(angle));
        span=Math.max(across*height/Math.max(1,width-panelWidth)*1.06,(4.7*Math.cos(tilt)+deep*Math.sin(tilt))*height/Math.max(180,height-164));
      }
      if(view.day?.follow){
        const p=pose(6,view.day.time);
        target.set(p.x,1.36,p.z);
        yaw=angle;elev=clamp(tilt-.18,.34,1.15);span=Math.max(8.7,14*height/width);
      }
      span/=zoom;
      if(focused){
        const p=people[view.selected];yaw=p.turn-Math.sign(p.turn)*1.86;elev=.42;
        target.set(p.place[0]+Math.sin(p.turn)*.44,1.31,p.place[1]+Math.cos(p.turn)*.44);
        span=Math.max(5.05,5.26*height/(width-panelWidth));
      }
      const half=span*width/height/2;
      const shift=half*panelWidth/width;
      Object.assign(top,{left:-half+shift,right:half+shift,top:span/2,bottom:-span/2});
      top.updateProjectionMatrix();
      top.position.set(Math.sin(yaw)*Math.cos(elev),Math.sin(elev),Math.cos(yaw)*Math.cos(elev)).multiplyScalar(30).add(target);
      top.lookAt(target);
    }
    camera.updateMatrixWorld();
  }
  function tick(now:number) {
    frame=requestAnimationFrame(tick);
    if(!width||!height||now-last<1000/32)return;
    const dt=Math.min(.075,(now-last)/1000);last=now;
    const day=view.day;
    if(day&&signKey!==day.names.join("|")+day.size){
      signKey=day.names.join("|")+day.size;
      signs.forEach((s,i)=>{
        if(!s)return;
        const map=s.material.map!,c=(map.image as HTMLCanvasElement).getContext("2d")!;
        c.fillStyle=["#178b82","#5773bd","#d77f46"][i];c.fillRect(0,0,768,180);
        c.fillStyle="white";c.fillText(day.names[i],384,125,710);map.needsUpdate=true;
      });
      renderer.shadowMap.needsUpdate=true;
    }
    if(day)t=day.time;else t+=motion.matches?0:dt;
    setCamera(dt);
    const lighting=day?.night?4:situation;
    if(previous!==lighting){
      previous=lighting;
      const night=lighting===4,lost=situation===5;
      sky.intensity=night?.30:lost?.88:1.65; sun.intensity=night?.16:lost?.38:1.97;
      fill.intensity=night?.55:.8;fill.color.set(night?0x659aff:0xc5eaff);
      lamps.forEach(lamp=>lamp.intensity=night?59:0);
      screens.forEach(m=>m.color.set(lost?0x162437:night?0x9ab4e1:0xffffff));
      renderer.shadowMap.needsUpdate=true;
    }
    let best=Infinity;nearest=-1;
    const placed:{x:number;y:number}[]=[];
    actors.forEach(({bot,head,eyes,arms,screen,seat,legs,mug,shadeNode},i)=>{
      if(day){
        const present=i<day.size, p=pose(i,t);
        seat.visible=present;bot.visible=present;
        if(!present){labels[i].hidden=true;return}
        const step=p.moving?Math.sin(t*14):0;
        bot.position.set(p.x,p.moving?.05+.067*Math.abs(step):0,p.z);
        bot.rotation.y=p.yaw;
        shadeNode.visible=p.away;
        legs.forEach((leg,j)=>{leg.visible=p.away&&!(p.z===5.14);leg.rotation.x=(j?1:-1)*step*.56});
        mug.visible=i===6&&t>=56&&t<62;
        screen.color.set(p.away?0x394454:0xffffff);
      }
      const status=people[i].status, vacant=status==="空位", stopped=status==="未同步";
      if(!day)bot.visible=!vacant&&(isolated<0||isolated===i);
      if(!day)screen.color.set(vacant||stopped?0x101728:0xffffff);
      if(vacant){labels[i].hidden=true;return}
      head.position.y=1.792+.026*Math.sin(t*2+i);
      head.rotation.y=view.selected===i?-Math.sign(people[i].turn)*.92:-Math.sign(people[i].turn)*.32+.12*Math.sin(.93*t+i*4);
      head.rotation.x=.083+.062*Math.sin(2.23*t+i);
      eyes.forEach(eye=>eye.scale.y=((t+i*1.3)%4.48<.11&&t>0)?.018:.12);
      arms.forEach((arm,k)=>arm.rotation.x=status==="需要你"&&k===1?-1.48+.22*Math.sin(3*t):.21+(status==="工作中"?.12:0)*Math.sin(t*11.22+k*pi+i));
      if(day&&cast.includes(i)){
        const p=pose(i,t);
        if(p.away||i===13&&t>=11&&t<16){
          head.rotation.y=Math.sin(t*2+i)*.23;
          head.rotation.x=.1*Math.cos(t*4+i);
          const talk=p.z===5.14||t>=11&&t<16;
          arms.forEach((arm,k)=>{
            arm.rotation.x=p.moving?1.39+(k?-1:1)*.55*Math.sin(t*14):talk?.24-.55*Math.max(0,Math.sin(t*4+i+k)):1.18;
            if(k===1&&mug.visible){arm.rotation.x=-.3-.49*Math.sin(t*3);mug.rotation.x=-arm.rotation.x}
            if(k===0&&t>=43&&t<48)arm.rotation.x=-.4+.23*Math.sin(t*3);
          });
        }
      }
      anchor.copy(bot.position);anchor.y=view.walk?2.62:2.76;anchor.project(camera);
      const x=(anchor.x+1)*width/2,y=(1-anchor.y)*height/2;
      const label=labels[i];
      const visible=(view.walk||view.zone<0||view.zone===Math.floor(i/8))&&anchor.z<1&&anchor.z>-1&&x>47&&x<width-47&&y>81&&y<height-40;
      if(visible) {
        const score=view.walk?walker.distanceTo(bot.position)+Math.abs(anchor.x)*1.7:Math.hypot(anchor.x,anchor.y);
        if(score<best&&(!view.walk||score<8.1)){best=score;nearest=i}
      }
      const flag=floor&&!view.walk&&view.zone<0&&((situation===2&&status==="需要你")||(situation===3&&status==="待验收"));
      label.classList.toggle("flag",flag);
      const show=(!day||view.walk||view.zone>=0||i===6||cast.includes(i)&&pose(i,t).away||i===13&&t>=11&&t<16)&&(flag||!!day||!floor||view.walk||view.zone===Math.floor(i/8))&&visible&&view.tags&&!view.panel&&!placed.some(other=>Math.abs(x-other.x)<(flag?29:129)&&Math.abs(y-other.y)<(flag?27:46));
      label.hidden=!show;
      if(show){label.style.left=x+"px";label.style.top=y+"px";placed.push({x,y})}
    });
    labels.forEach((label,i)=>label.classList.toggle("near",view.walk&&i===nearest));
    if(floor)for(let j=0;j<3;j++){
      const pin=document.getElementById("zone"+j);
      if(!pin)continue;
      anchor.set((j-1)*14,4.55,-9.6).project(camera);
      pin.style.left=(anchor.x+1)*width/2+"px";
      pin.style.top=Math.max(123,(1-anchor.y)*height/2)+"px";
    }
    renderer.render(scene,camera);
  }
  const pi=Math.PI;
  function key(e:KeyboardEvent) {
    if(view.panel||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.code==="KeyE"&&nearest>=0&&!e.repeat)select(nearest);
    if(e.code==="KeyR")reset();
    keys.add(e.code);
  }
  function move(e:PointerEvent){
    if(!drag)return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(Math.abs(dx)+Math.abs(dy)>4)moved=true;
    if(view.walk){turn=drag.turn-dx*.006;pitch=clamp(drag.pitch+dy*.005,-1,.85)}
    else {angle=clamp(drag.turn-dx*.005,-.07,1.39);tilt=clamp(drag.pitch+dy*.004,.28,1.17)}
  }
  function down(e:PointerEvent){
    if(view.panel)return;
    moved=false;drag={x:e.clientX,y:e.clientY,turn:view.walk?turn:angle,pitch:view.walk?pitch:tilt};canvas.setPointerCapture(e.pointerId);
  }
  function up(e:PointerEvent) {
    if(!drag)return;
    drag=null;
    if(moved||view.panel)return;
    ray.setFromCamera(new T.Vector2(2*e.clientX/width-1,1-2*e.clientY/height),camera);
    const hit=ray.intersectObjects(actors.filter(a=>a.bot.visible).map(a=>a.bot),true)[0];
    if(hit) select(actors.findIndex(a=>a.bot.getObjectById(hit.object.id)));
  }
  function adjust(f:number){zoom=clamp(zoom+f,.78,1.94)}
  const controller=new AbortController(),options={signal:controller.signal};
  function suspend(){
    cancelAnimationFrame(frame);
    if(!document.hidden)frame=requestAnimationFrame(tick);
    keys.clear();drag=null;
  }
  window.addEventListener("keydown",key,options);
  window.addEventListener("keyup",e=>keys.delete(e.code),options);
  window.addEventListener("blur",()=>{keys.clear();drag=null},options);
  document.addEventListener("visibilitychange",suspend,options);
  canvas.addEventListener("pointerdown",down,options);
  canvas.addEventListener("pointermove",move,options);
  canvas.addEventListener("pointerup",up,options);
  canvas.addEventListener("pointercancel",()=>{drag=null},options);
  canvas.addEventListener("wheel",e=>{if(!view.panel&&!view.walk)adjust(-Math.sign(e.deltaY)*.1)},options);
  canvas.addEventListener("webglcontextlost",fail,options);
  suspend();
  function preview(index:number,content:HTMLCanvasElement){
    const map=actors[index].screen.map!;
    map.image=content;
    map.needsUpdate=true;
  }
  return {reset,adjust,preview,dispose(){
    controller.abort();observer.disconnect();cancelAnimationFrame(frame);
    const materials=new Set<T.Material>(),geometries=new Set<T.BufferGeometry>();
    scene.traverse(item=>{
      if(item instanceof T.InstancedMesh)item.dispose();
      if(item instanceof T.Mesh){geometries.add(item.geometry);materials.add(item.material)}
    });
    geometries.forEach(g=>g.dispose());
    materials.forEach(m=>{if("map" in m&&m.map instanceof T.Texture)m.map.dispose();m.dispose()});
    sun.shadow.dispose(); renderer.dispose();renderer.forceContextLoss();
  }};
}
