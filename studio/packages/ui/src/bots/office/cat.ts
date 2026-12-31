import * as T from "three";
import { bays, petSpot, placement, seatsPerBay, type floorGrid } from "./floor.js";
import { furniture } from "./leisure.js";
import type { Point } from "./layout.js";
import type { SceneState } from "./scene.js";

function makeCat(root:T.Group){
  const {part,box}=furniture(root);
  const ginger=0xf3933b,cream=0xffefd2,ink=0x302735,rust=0xba5022,pink=0xff9688;
  const cat=new T.Group(),body=new T.Group(),head=new T.Group(),tail=new T.Group();
  root.add(cat);cat.add(body);body.add(head,tail);
  const sphere=new T.SphereGeometry(1,16,12);
  function oval(g:T.Group,c:number,x:number,y:number,z:number,w:number,h:number,d:number){
    const m=part(g,c,sphere,x,y,z);m.scale.set(w,h,d);return m;
  }
  oval(body,ginger,0,.25,-.05,.19,.19,.31);
  oval(body,cream,0,.24,.12,.158,.155,.145);
  for(const z of [-.19,-.07,.05])oval(body,rust,0,.403,z,.12,.035,.026);
  head.position.set(0,.45,.19);
  oval(head,ginger,0,0,0,.255,.22,.212);
  const eyes=new T.Group(),closed=new T.Group();head.add(eyes,closed);
  const legs:T.Group[]=[];
  for(const s of [-1,1]){
    const ear=part(head,ginger,new T.ConeGeometry(.12,.235,4),.165*s,.18,.008);
    ear.rotation.z=-s*.36;
    const inner=part(head,pink,new T.ConeGeometry(.075,.152,4),.165*s,.18,.055);
    inner.rotation.z=ear.rotation.z;
    oval(head,cream,.066*s,-.065,.17,.095,.08,.056);
    oval(eyes,ink,.105*s,.014,.19,.039,.052,.023);
    oval(eyes,0xffffff,.105*s-.009,.033,.211,.012,.014,.006);
    box(closed,ink,.106*s,.005,.194,.08,.014,.012,.005).rotation.z=s*.12;
    for(const dy of [-1,1])box(head,ink,s*.189,-.065+.026*dy,.17,.114,.007,.008).rotation.z=s*dy*.14;
    for(const front of [-1,1]){
      const leg=new T.Group();body.add(leg);legs.push(leg);
      leg.position.set(s*.11,.2,front*.175-.035);
      oval(leg,ginger,0,-.064,0,.061,.095,.065);
      oval(leg,cream,0,-.14,.017,.071,.057,.082);
    }
  }
  for(const i of [-1,0,1])oval(head,rust,i*.066,.161,.126,.017,.058,.019).rotation.x=-.64;
  oval(head,pink,0,-.032,.225,.03,.022,.017);
  tail.position.set(0,.245,-.29);
  const curve=new T.CatmullRomCurve3([new T.Vector3(),new T.Vector3(0,.09,-.17),new T.Vector3(0,.36,-.22),new T.Vector3(.08,.5,-.2)]);
  part(tail,ginger,new T.TubeGeometry(curve,14,.045,8,false),0,0,0);
  oval(tail,cream,.08,.5,-.2,.052,.065,.05);
  const ball=oval(root,0xf64f64,0,0,0,.095,.095,.095);
  ball.add(new T.Mesh(new T.TorusGeometry(.985,.065,8,20),new T.MeshStandardMaterial({color:0xffdf81})));
  const shadow=oval(root,0x392717,0,.054,0,.23,.005,.32);
  shadow.material.transparent=true;shadow.material.opacity=.22;
  return {cat,body,head,tail,eyes,closed,legs,ball,shadow};
}

export function officeCat(root:T.Group,grid:ReturnType<typeof floorGrid>,count:number){
  const {cat,body,head,tail,eyes,closed,legs,ball,shadow}=makeCat(root);
  const destination={...petSpot,z:.6};
  cat.position.set(-3.6,.05,2);
  let path:Point[]=[],key=-1,lastToy:number|undefined,playUntil=0,restUntil=0,nap=-1,hop=0,playing=false,throwTime=-2;
  let stage:"walk"|"sleep"|"play"|"pet"|"idle"="idle";
  let start=cat.position.clone(),end=start.clone(),jumping=false,down=false;
  function jump(to:T.Vector3,descending:boolean){
    start=cat.position.clone();end=to;hop=0;jumping=true;down=descending;
  }
  function walk(x:number,z:number){
    const steps=grid.pathFrom({x:cat.position.x,z:cat.position.z,yaw:cat.rotation.y},x,z);
    path=steps.slice(1);
    if(steps.length===1)cat.position.set(x,.05,z);
  }
  function animate(s:SceneState,t:number,dt:number,reduced:boolean,stroking:boolean){
    const wantsPet=Array.from(s.trips.values()).some(trip=>trip.kind==="pet");
    if(lastToy===undefined)lastToy=s.toy;
    if(lastToy!==s.toy){
      lastToy=s.toy;throwTime=t;playUntil=t+12;restUntil=0;
    }
    const play=wantsPet||t<playUntil&&(!reduced||s.mode==="逗猫");
    const free=(slot:number)=>!s.rows.some(r=>r.slot===slot&&(r.status!=="idle"||!s.trips.has(r.id)));
    if(!jumping&&nap>=0&&(!free(nap)||play||t>=restUntil)){
      const seat=placement(nap);
      jump(new T.Vector3(seat.x+.49,.05,seat.entryZ),true);
      nap=-1;key=-1;restUntil=0;
    }
    if(jumping){
      hop=reduced?1:Math.min(1,hop+dt*1.65);
      cat.position.lerpVectors(start,end,hop);cat.position.y+=Math.sin(hop*Math.PI)*.53;
      if(hop===1){jumping=false;if(!down){nap=key;restUntil=t+11}}
    }else if(nap<0&&!reduced){
      if(play!==playing){
        playing=play;key=-1;restUntil=0;path=[];
        if(play)walk(destination.x,destination.z);
      }
      if(!play&&!path.length&&t>=restUntil){
        if(key>=0&&free(key)){
          const seat=placement(key),bay=bays[Math.floor(key/seatsPerBay)]!;
          jump(new T.Vector3(seat.x,.914,bay.cz+Math.sign(seat.z-bay.cz)*.47),false);
        }else{
          const slots=Array.from({length:count*seatsPerBay},(_,i)=>i).filter(i=>i!==key);
          const spare=slots.filter(free);
          const choices=spare.length?spare:slots;
          key=choices[Math.floor(Math.random()*choices.length)]??-1;
          if(key>=0){
            const seat=placement(key);
            walk(seat.x+.49,seat.entryZ);
          }else walk(-3.6,cat.position.z>0?-2:2);
          restUntil=t+3;
        }
      }
      const goal=path[0];
      if(goal){
        const dx=goal.x-cat.position.x,dz=goal.z-cat.position.z,d=Math.hypot(dx,dz);
        const f=Math.min(1,dt*(play?3.3:1.55)/(d||1));
        cat.position.x+=dx*f;cat.position.z+=dz*f;
        cat.rotation.y=Math.atan2(dx,dz);
        if(d<.01||f===1){path.shift();if(!path.length)restUntil=t+1.3}
      }
    }else if(reduced&&play){
      path=[];key=-1;nap=-1;cat.position.set(destination.x,.05,destination.z);
    }
    const sleeping=nap>=0,walking=path.length>0,atBall=play&&!jumping&&!walking&&!sleeping;
    stage=sleeping?"sleep":atBall?stroking?"pet":"play":walking||jumping?"walk":"idle";
    if(sleeping)cat.rotation.y=placement(nap).turn-1.88;
    if(atBall)cat.rotation.y=.37+.34*Math.sin(t*3);
    const wave=atBall?Math.max(0,Math.sin(t*5)):0;
    body.position.y=sleeping?-.065:walking?.022*Math.abs(Math.sin(t*12)):0;
    body.scale.y=sleeping?.74+.023*Math.sin(t*3):1;
    head.position.y=sleeping?.31:.45+.013*Math.sin(t*3);
    head.rotation.x=sleeping?-.22:stroking?-.32:atBall?.17:0;
    head.rotation.z=atBall?.16*Math.sin(t*4):0;
    tail.rotation.set(sleeping?-.65:0,sleeping?-1.12:0,.36*Math.sin(t*3));
    legs.forEach((leg,i)=>leg.rotation.x=sleeping?1:walking?Math.sin(t*12)*(i===0||i===3?1:-1)*.57:atBall&&i===3?-1.6*wave:0);
    closed.visible=sleeping||stroking||t%4.2>4.05;eyes.visible=!closed.visible;
    shadow.position.set(cat.position.x,.054,cat.position.z);shadow.visible=!sleeping&&!jumping;
    ball.visible=play;
    const flight=reduced?1:Math.min(1,(t-throwTime)/.74);
    ball.position.set(destination.x+.18+.32*Math.sin(t*3),.145+.15*wave+2.6*flight*(1-flight),destination.z+.43+1.07*(1-flight));
    ball.rotation.z=t*3;
    return stage;
  }
  return {cat,animate,napAngle:()=>nap<0?undefined:placement(nap).turn-2.55};
}
