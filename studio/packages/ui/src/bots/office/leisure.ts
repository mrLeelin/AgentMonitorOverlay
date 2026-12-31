import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { leisureAreas } from "./floor.js";

export function furniture(root:T.Group) {
  const materials=new Map<number,T.MeshStandardMaterial>();
  function part(parent:T.Group,color:number,shape:T.BufferGeometry,x:number,y:number,z:number) {
    if(!materials.has(color))materials.set(color,new T.MeshStandardMaterial({color,roughness:.72}));
    const mesh=new T.Mesh(shape,materials.get(color)!);
    mesh.position.set(x,y,z);
    mesh.castShadow=y>.1;
    mesh.receiveShadow=true;
    parent.add(mesh);
    return mesh;
  }
  function box(g:T.Group,c:number,x:number,y:number,z:number,w:number,h:number,d:number,r=0) {
    return part(g,c,r?new RoundedBoxGeometry(w,h,d,2,r):new T.BoxGeometry(w,h,d),x,y,z);
  }
  function cylinder(g:T.Group,c:number,x:number,y:number,z:number,r:number,h:number,top=r) {
    return part(g,c,new T.CylinderGeometry(top,r,h,24),x,y,z);
  }
  function group({x,z}:{x:number;z:number}) {
    const g=new T.Group();
    g.position.set(x,0,z);
    root.add(g);
    return g;
  }
  return {box,cylinder,group,part};
}

export function furnishLeisure(root:T.Group,count:number) {
  const {sofa,table,arcade}=leisureAreas(count);
  const cream=0xffefcd, wood=0xda995d, navy=0x283c55, jade=0x39998e, coral=0xea6844, gold=0xffbb46;
  const {box,cylinder,group,part}=furniture(root);
  const lounge=group(sofa);
  const rug=cylinder(lounge,0x377d80,0,.045,.78,1,.02);
  rug.scale.set(1.97,1,count===4?1.51:1.88);
  const border=part(lounge,0xf0d6a2,new T.RingGeometry(.91,.93,64),0,.058,.78);
  border.rotation.x=-Math.PI/2;
  border.scale.set(rug.scale.x,rug.scale.z,1);
  for(const side of [-1,1]){
    const chair=new T.Group();
    chair.position.x=side*.8;
    chair.rotation.y=-side*.38;
    lounge.add(chair);
    box(chair,wood,0,.15,0,1.15,.18,.82,.075);
    box(chair,0xd76341,0,.27,0,1.38,.22,.96,.1);
    box(chair,0xf9945d,0,.39,.08,1.08,.17,.76,.08);
    box(chair,0xe77950,0,.61,-.4,1.38,.83,.27,.13).rotation.x=-.1;
    for(const dir of [-1,1])box(chair,0xf18857,dir*.59,.45,.06,.21,.49,.9,.1);
    const pillow=box(chair,side<0?gold:0x75c6b7,side*.425,.67,-.12,.33,.39,.22,.095);
    pillow.rotation.z=side*-.22;
    pillow.rotation.x=-.3;
  }
  // Low pedestal table, two cups and a warm reading lamp.
  cylinder(lounge,navy,0,.12,1.86,.29,.09);
  cylinder(lounge,wood,0,.26,1.86,.095,.26);
  cylinder(lounge,0xf3cb92,0,.43,1.86,.46,.1);
  for(const s of [-1,1]){
    cylinder(lounge,s<0?cream:jade,.19*s,.56,1.86+.06*s,.068,.16,.09);
    cylinder(lounge,0x69442f,.19*s,.64,1.86+.06*s,.072,.005);
  }
  cylinder(lounge,navy,-1.49,.1,-.42,.16,.08);
  cylinder(lounge,wood,-1.49,.89,-.42,.028,1.6);
  const shade=cylinder(lounge,0xffdd87,-1.49,1.67,-.42,.3,.4,.19);
  shade.material.emissive.setHex(0xffba54);
  shade.material.emissiveIntensity=.85;
  const light=new T.PointLight(0xffb86b,.22,5,1.6);
  light.position.set(-1.45,1.46,-.18);
  lounge.add(light);
  cylinder(lounge,cream,1.5,.29,-.48,.16,.49,.22);
  for(let i=0;i<7;i++){
    const a=i*2.4;
    const leaf=part(lounge,i%2?0x509967:0x82bd64,new T.SphereGeometry(1,8,6),1.5+.14*Math.cos(a),.8+i*.035,-.48+.14*Math.sin(a));
    leaf.scale.set(.11,.42,.1);
    leaf.rotation.set(.57*Math.sin(a),0,-.57*Math.cos(a));
  }

  const cabinet=group(arcade);
  box(cabinet,navy,0,.87,0,.93,1.67,.72,.08);
  for(const side of [-1,1])box(cabinet,coral,side*.45,.94,0,.105,1.77,.84,.05);
  box(cabinet,gold,0,1.73,.06,1.02,.27,.88,.06);
  box(cabinet,navy,0,1.73,.508,.82,.19,.025);
  box(cabinet,0x142536,0,1.13,.371,.8,.75,.08);
  box(cabinet,jade,0,.705,.355,.91,.14,.29,.045);
  cylinder(cabinet,navy,.21,.833,.4,.022,.13);
  part(cabinet,coral,new T.SphereGeometry(.064,12,8),.21,.92,.4);
  for(const x of [-.28,-.13])cylinder(cabinet,gold,x,.795,.4,.052,.04);
  const screen=document.createElement("canvas");
  screen.width=screen.height=128;
  const ctx=screen.getContext("2d")!;
  ctx.fillStyle="#17233a";ctx.fillRect(0,0,128,128);
  for(let y=0;y<3;y++)for(let x=0;x<6;x++){
    ctx.fillStyle=["#ff765b","#ffce4d","#66dfd0"][y]!;
    ctx.fillRect(5+x*20,12+y*13,17,10);
  }
  const pixels=new T.CanvasTexture(screen);
  pixels.colorSpace=T.SRGBColorSpace;
  const display=new T.Mesh(new T.PlaneGeometry(.72,.62),new T.MeshBasicMaterial({map:pixels}));
  display.position.set(0,1.14,.415);
  cabinet.add(display);
  const slider=box(cabinet,0x7ffff4,0,.89,.425,.21,.038,.02);
  const pixel=box(cabinet,0xfff9ea,0,1,.425,.048,.048,.02);
  for(let i=-2;i<=2;i++)box(cabinet,i%2?gold:cream,.14*i,1.73,.53,.08,.08,.02).rotation.z=Math.PI/4;
  for(const item of [slider,pixel])item.material.emissive.copy(item.material.color);

  const pong=table&&group(table);
  if(pong){
    for(const s of [-1,1]){
      for(const end of [-1,1])box(pong,navy,.98*s,.365,.52*end,.095,.69,.095);
      box(pong,navy,.98*s,.23,0,.09,.08,1.08);
      box(pong,cream,s*1.2,.817,0,.036,.012,1.35);
      box(pong,cream,0,.817,s*.65,2.42,.012,.036);
      box(pong,navy,0,.91,s*.72,.05,.25,.055);
    }
    box(pong,0x2679af,0,.75,0,2.5,.12,1.4,.025);
    box(pong,cream,0,.817,0,2.42,.012,.02);
    box(pong,0x294765,0,.92,0,.025,.21,1.43);
    box(pong,cream,0,1.03,0,.035,.023,1.45);
  }
  const ball=pong&&part(pong,0xff9c1f,new T.SphereGeometry(.065,12,8),0,1.3,0);
  if(ball)ball.material.emissive.setHex(0xbb4a00);
  const bats=pong&&[-1,1].map(side=>{
    const bat=new T.Group();
    pong.add(bat);
    box(bat,wood,0,.1,0,.053,.27,.065,.02);
    cylinder(bat,side===1?0x26569e:coral,0,.38,0,.155,.05).rotation.z=Math.PI/2;
    bat.position.set(side*1.495,.65,.24*side);
    bat.rotation.set(0,-.36,0,"ZYX");
    return bat;
  });

  const bubble=new T.Group();
  lounge.add(bubble);
  box(bubble,0xfffffc,0,0,0,.61,.33,.09,.08);
  const tail=box(bubble,0xfffffc,0,-.15,0,.12,.12,.06,.02);
  tail.rotation.z=Math.PI/4;
  const dots=[-1,0,1].map(i=>part(bubble,navy,new T.SphereGeometry(.039,8,6),i*.143,0,.056));
  function animate(time:number,speaker:number,playing:boolean,gaming:boolean,camera:T.Camera){
    bubble.visible=speaker!==0;
    if(bubble.visible){
      bubble.quaternion.copy(camera.quaternion);
      bubble.position.set(.06*speaker,1.52,.32);
      tail.position.x=.17*speaker;
      dots.forEach((dot,i)=>dot.position.y=.045*Math.max(0,Math.sin(time*8-i*1.3)));
    }
    slider.position.x=gaming?.22*Math.sin(time*3):0;
    pixel.position.set(gaming?.3*Math.sin(time*3):.12,.95+.32*(gaming?Math.abs(Math.sin(time*4.5)):.55),.43);
    if(!ball||!bats)return;
    ball.visible=playing;
    const phase=time*1.18+.34;
    const u=phase%1, travel=(Math.floor(phase)%2?1:-1)*(2*u-1);
    // A low return bounces once on the far half of the table.
    const bounce=Math.min(1,u/.72);
    ball.position.set(travel*1.13,.88+(1-bounce)*(.04+1.64*bounce)+Math.max(0,u-.72)*.143,.24*travel);
    bats.forEach((bat,i)=>{
      const side=i?1:-1;
      bat.visible=playing;
      bat.rotation.z=side*(.72+.35*Math.max(0,side*travel-.5));
    });
  }
  return {animate,light,shade};
}
