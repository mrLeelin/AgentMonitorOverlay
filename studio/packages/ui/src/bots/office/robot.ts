import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

type Mood = "normal" | "happy" | "blink" | "nap";
const styles = ["beret", "glasses", "headphones", "bowtie", "beanie", "scarf", "sprout", "cap"] as const;

const palette = ["#f2c56b","#89b3d9","#eea0b3","#efa06b","#92ceb2","#bfa8db","#eedfc7","#7cad96"];
const accents = [0xe65136,0x285794,0xb7345d,0xc64027,0x167b75,0x704795,0x349453,0x21606a];
export function shellColor(id:string) {
  return palette[styles.indexOf(outfit(id))]!;
}

// Keep the same outfit when a member moves between groups or floors.
export function outfit(id: string) {
  let hash = 2166136261;
  for (const ch of id) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return styles[(hash >>> 0) % styles.length]!;
}

function expression(mood: Mood) {
  const canvas=document.createElement('canvas');
  canvas.width=512; canvas.height=320;
  const c=canvas.getContext('2d')!;
  c.scale(4,4);
  const glass=c.createLinearGradient(0,0,14,80);
  glass.addColorStop(0,'#355072'); glass.addColorStop(.48,'#101f39'); glass.addColorStop(1,'#20324b');
  c.fillStyle=glass; c.fillRect(0,0,128,80);
  c.lineCap='round';
  function line(x:number,y:number,m:number,n:number,u:number,v:number,width:number,color:string){
    c.strokeStyle=color; c.lineWidth=width;
    c.beginPath();c.moveTo(x,y);c.quadraticCurveTo(m,n,u,v);c.stroke();
  }
  for(const x of [39,89]){
    c.shadowBlur=24;c.shadowColor='#22daff';
    const ice='#99fffa';
    if(mood==='normal')line(x,31,x,38,x,44,12,ice);
    else line(x-9,41,x,mood==='happy'?21:mood==='nap'?51:41,x+9,41,6,ice);
    c.shadowBlur=0;
    const cheek=x<64?25:103;
    line(cheek-4,52,cheek,52,cheek+4,52,5,'#ff9388');
  }
  if(mood!=='nap')line(57,48,64,mood==='happy'?61:56,71,48,3.5,'#bdffff');
  line(18,16,24,10,40,10,2.5,'#ffffff38');
  const map=new T.CanvasTexture(canvas);map.colorSpace=T.SRGBColorSpace;
  const mat=new T.MeshBasicMaterial({map,toneMapped:false});
  return mat;
}
// A glass lens with a rounded outline, fitted into the helmet rim.
function makeLens() {
  const g=new T.PlaneGeometry(.592,.37,32,20),p=g.getAttribute("position");
  for(let i=0;i<p.count;i++){
    let x=p.getX(i),y=p.getY(i);
    const dx=Math.max(0,Math.abs(x)-.169),dy=Math.max(0,Math.abs(y)-.058);
    const length=Math.hypot(dx,dy);
    if(length>.127){
      x-=Math.sign(x)*dx*(1-.127/length);
      y-=Math.sign(y)*dy*(1-.127/length);
    }
    p.setXYZ(i,x,y,.337-.37*x*x-.52*y*y);
    g.getAttribute("uv").setXY(i,.5+x/.592,.5+y/.37);
  }
  g.computeVertexNormals();return g;
}


export function robotFactory() {
  const expressions = { normal: expression("normal"), happy: expression("happy"), blink: expression("blink"), nap: expression("nap") };
  const lens = makeLens();
  const orb = new T.SphereGeometry(1, 20, 14);
  const enamel = new T.MeshStandardMaterial({ roughness: .46, metalness:.04, vertexColors: true });
  const shapes = new Map<string, T.BufferGeometry>();
  const assemblies = new Map<string, T.BufferGeometry>();
  const white = 0xfff9ec, ink = 0x23344b, jade = 0x38ddd2;
  type Color = T.ColorRepresentation;
  function joint(parent:T.Group, x:number, y:number, z:number) {
    const group = new T.Group();
    group.position.set(x,y,z);
    parent.add(group);
    return group;
  }
  function part(parent:T.Group, geo:T.BufferGeometry, color:Color, x:number, y:number, z:number) {
    const mesh = new T.Mesh(geo,enamel);
    mesh.userData.paint = color;
    mesh.position.set(x,y,z);
    parent.add(mesh);
    return mesh;
  }
  function box(parent:T.Group, c:Color, x:number,y:number,z:number,w:number,h:number,d:number,r:number) {
    const key = [w,h,d,r].join();
    if (!shapes.has(key)) shapes.set(key,new RoundedBoxGeometry(w,h,d,2,r));
    return part(parent,shapes.get(key)!,c,x,y,z);
  }
  function oval(parent:T.Group,c:Color,x:number,y:number,z:number,w:number,h:number,d:number) {
    const m = part(parent,orb,c,x,y,z);
    m.scale.set(w,h,d);
    return m;
  }
  // Merge rigid parts in joint-local space. The screen and animated joints stay independent.
  function bake(root:T.Group,key:string) {
    let geometry = assemblies.get(key);
    if (!geometry) {
      const parts:T.BufferGeometry[] = [];
      root.updateWorldMatrix(true,true);
      const inverse = root.matrixWorld.clone().invert();
      root.traverse(node => {
        if (!(node instanceof T.Mesh)) return;
        const g:T.BufferGeometry = node.geometry.index ? node.geometry.toNonIndexed() : node.geometry.clone();
        g.applyMatrix4(inverse.clone().multiply(node.matrixWorld));
        const color = new T.Color(node.userData.paint);
        const colors = new T.BufferAttribute(new Float32Array(g.getAttribute("position").count*3),3);
        for (let i=0;i<colors.count;i++) color.toArray(colors.array,i*3);
        parts.push(g.setAttribute("color",colors));
      });
      geometry = mergeGeometries(parts);
      assemblies.set(key,geometry);
    }
    root.clear();
    const mesh = new T.Mesh(geometry,enamel);
    mesh.castShadow = true;
    root.add(mesh);
  }

  function assemble(bot:T.Group,hat:typeof styles[number] | "boss",paint:string) {
    const boss=hat==="boss";
    const accent = boss ? 0xf4b54b : accents[styles.indexOf(hat)]!;
    const rig = joint(bot,0,0,0);
    rig.scale.setScalar(1.8);
    box(rig,paint,0,.425,0,.428,.423,.357,.155);
    if(boss){
      box(rig,white,0,.49,.15,.225,.255,.082,.037);
      for(const s of [-1,1]){
        box(rig,0x375374,s*.119,.455,.179,.105,.296,.045,.018).rotation.z=-s*.39;
        box(rig,white,s*.067,.575,.204,.082,.078,.025,.01).rotation.z=s*.63;
      }
      box(rig,accent,0,.552,.221,.078,.075,.038,.016).rotation.z=Math.PI/4;
      box(rig,accent,0,.447,.22,.069,.16,.034,.015);
      box(rig,accent,0,.374,.22,.057,.057,.032,.01).rotation.z=Math.PI/4;
    }else{
      box(rig,white,0,.415,.119,.322,.285,.149,.069);
      box(rig,ink,0,.445,.194,.136,.068,.019,.009);
      box(rig,jade,0,.445,.205,.082,.022,.008,.004);
    }
    box(rig,accent,0,.419,-.161,.29,.263,.117,.057);
    box(rig,ink,0,.608,0,.285,.114,.259,.043);
    const head = joint(bot,0,1.6326,0);
    head.scale.setScalar(1.8);
    box(head,white,0,0,0,.734,.566,.59,.208);
    box(head,paint,0,.001,-.079,.743,.568,.426,.197);
    box(head,ink,0,-.006,.204,.603,.386,.198,.098);
    const rim=part(head,lens,ink,0,-.006,-.006);
    rim.scale.set(1.072,1.116,1);
    box(head,accent,0,-.039,-.29,.234,.084,.024,.011);
    box(head,jade,0,-.039,-.304,.142,.024,.009,.004);
    for (const s of [-1,1]) {
      const ear=joint(head,s*.358,-.012,-.008);
      if (hat === 'headphones')ear.scale.setScalar(1.24);
      oval(ear,ink,0,0,0,.07,.144,.144);
      oval(ear,accent,s*.032,0,0,.062,.123,.123);
      oval(ear,white,s*.078,0,0,.022,.075,.075);
      oval(ear,jade,s*.098,0,0,.009,.038,.038);
    }
    if (boss) {
      for(const s of [-1,1]){
        const frame=part(head,new T.TorusGeometry(.102,.011,8,36),accent,s*.123,.006,.344);
        frame.scale.set(1.06,.84,1);
        frame.rotation.y=s*.08;
        box(head,accent,s*.123,.084,.342,.144,.019,.022,.008);
        box(head,accent,s*.278,.041,.282,.019,.022,.15,.008).rotation.y=-s*.57;
      }
      box(head,accent,0,.025,.354,.05,.018,.02,.008);
    } else if (hat === 'beret') {
      const cap=joint(head,-.025,.279,0);cap.rotation.z=.18;
      oval(cap,accent,0,0,0,.334,.112,.287);
      oval(cap,ink,0,.111,0,.024,.033,.024);
      oval(cap,paint,.144,.025,.238,.041,.041,.014);
    } else  if (hat === 'headphones') {
      const band=part(head,new T.TorusGeometry(.372,.032,8,32,Math.PI),accent,0,0,0);
      band.scale.y=.86;
    } else  if (hat === 'sprout') {
      for (const s of [-1,1])oval(head,s<0?0x55a632:0x8dcc39,s*.079,.354,0,.058,.14,.036).rotation.z=-s*.94;
    } else  if (hat === 'beanie') {
      oval(head,accent,0,.225,0,.313,.184,.272);
      oval(head,paint,0,.257,0,.353,.079,.298);
      oval(head,white,0,.425,0,.077,.077,.077);
    } else  if (hat === 'cap') {
      oval(head,accent,0,.247,0,.337,.158,.284);
      oval(head,accent,0,.248,.219,.305,.031,.183);
      oval(head,white,0,.399,0,.037,.021,.037);
    } else {
      const antenna=joint(head,.17,.234,-.044);antenna.rotation.z=-.39;
      box(antenna,ink,0,.08,0,.03,.16,.03,.014);
      oval(antenna,accent,0,.166,0,.063,.063,.063);
      if (hat === 'glasses') {
        for (const s of [-1,1])part(head,new T.TorusGeometry(.101,.012,8,28),0xffb952,s*.118,.005,.342);
        box(head,0xffb952,0,.008,.342,.047,.021,.022,.009);
      } else  if (hat === 'bowtie') {
        for (const s of [-1,1])oval(rig,accent,s*.065,.565,.191,.067,.056,.034);
        oval(rig,paint,0,.566,.218,.032,.032,.022);
      } else {
        oval(rig,accent,0,.582,0,.25,.062,.22);
        box(rig,accent,.133,.463,.194,.083,.247,.047,.023).rotation.z=.21;
      }
    }

    bake(rig,"body/"+paint+"/"+hat);
    bake(head,"head/"+paint+"/"+hat);
    const face = new T.Mesh(lens,expressions.normal);
    face.position.y = -.006;
    head.add(face);
    const arms = [-1,1].map(dir => {
      const arm = joint(bot,dir*.3942,.9216,.0162);
      arm.scale.setScalar(1.8);
      arm.rotation.z=dir*.15;
      oval(arm,ink,0,0,0,.077,.077,.077);
      box(arm,boss?paint:white,0,-.079,.013,.15,.207,.164,.073);
      oval(arm,accent,0,-.154,.018,.078,.045,.077);
      oval(arm,boss?white:paint,0,-.211,.044,.076,.078,.081);
      bake(arm,"arm/"+paint+"/"+hat);
      return arm;
    });
    const legs = [-1,1].map(dir => {
      const leg = joint(bot,dir*.1926,.162,0);
      leg.scale.setScalar(1.8);
      oval(leg,ink,0,.094,0,.071,.115,.07);
      box(leg,white,0,.007,.027,.185,.148,.245,.066);
      box(leg,accent,0,-.057,.03,.175,.055,.237,.026);
      bake(leg,"leg/"+paint+"/"+hat);
      return leg;
    });
    return { rig, head, arms, legs, face };
  }
  return {
    build:(bot:T.Group,id:string,paint:string)=>assemble(bot,outfit(id),paint),
    buildBoss:(bot:T.Group)=>assemble(bot,"boss","#172b45"),
    expressions
  };
}
