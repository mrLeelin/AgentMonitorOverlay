import * as T from "three";
import { bossDesk } from "./floor.js";
import { furniture } from "./leisure.js";

export function furnishBoss(root:T.Group,glass:T.Material) {
  const {box,cylinder,group,part}=furniture(root);
  const room=group(bossDesk);
  room.rotation.y=Math.PI/2;
  const walnut=0x854936,oak=0xce8751,brass=0xffc566,green=0x16544f,leather=0x25716a,ink=0x163136,ivory=0xffedc8;
  // Local +Z opens towards the aisle. Low glass keeps the meeting visible from above.
  box(room,walnut,0,.05,.57,3.76,.04,4.22);
  box(room,brass,0,.077,.61,3.36,.014,3.66);
  box(room,green,0,.088,.61,3.29,.014,3.59);
  function pane(x:number,z:number,w:number,d:number){
    const window=new T.Mesh(new T.BoxGeometry(w,1.44,d),glass);
    window.position.set(x,.79,z);room.add(window);
    box(room,ink,x,.12,z,w,.1,d);
    box(room,brass,x,1.52,z,w,.035,d);
  }
  pane(-1.92,.59,.05,4.27);
  for(const s of [-1,1]){
    pane(s*1.34,2.73,1.18,.05);
    for(const x of [.75,1.92])box(room,ink,s*x,.8,2.73,.055,1.5,.055);
  }
  // Walnut bookcases flank the upholstered wall panel.
  box(room,ink,0,1.29,-1.52,3.73,2.45,.16);
  box(room,green,0,1.31,-1.42,2.02,2.39,.06);
  for(const s of [-1,1]){
    const x=s*1.4;
    box(room,walnut,x,.43,-1.25,.83,.71,.46,.03);
    box(room,brass,x,.59,-1.01,.23,.025,.03);
    for(const edge of [-.4,.4])box(room,walnut,x+edge,1.64,-1.25,.08,1.8,.42);
    for(const y of [.8,1.36,1.92,2.49])box(room,oak,x,y,-1.25,.88,.065,.46);
    for(const [i,c] of [ivory,0xb94c34,brass,leather,ivory].entries()){
      const h=.3+(i%3)*.055;
      box(room,c,x+s*(i-2)*.116,.84+h/2,-1.19,.104,h,.25);
    }
    cylinder(room,brass,x,1.44,-1.21,.17,.08);
    part(room,s>0?ivory:leather,new T.IcosahedronGeometry(.19,1),x,1.67,-1.21);
    for(let i=0;i<3;i++)box(room,[leather,ivory,walnut][i]!,x,2.01+i*.09,-1.19,.46-i*.03,.08,.26);
  }
  const c=document.createElement("canvas");c.width=768;c.height=256;
  const g=c.getContext("2d")!;
  g.textAlign="center";g.fillStyle="#ffdc92";g.font="bold 115px Microsoft YaHei";
  g.fillText("老板办公室",384,130);g.font="bold 45px sans-serif";g.fillText("A M O   ·   S T U D I O",384,217);
  const tex=new T.CanvasTexture(c);tex.colorSpace=T.SRGBColorSpace;
  const sign=new T.Mesh(new T.PlaneGeometry(1.86,.62),new T.MeshBasicMaterial({map:tex,transparent:true}));
  sign.position.set(0,2.05,-1.379);room.add(sign);
  // Empty high-back chair, desk blotter and a brass banker's lamp.
  cylinder(room,ink,0,.16,-.88,.39,.09);
  cylinder(room,brass,0,.32,-.88,.08,.26);
  box(room,leather,0,.53,-.88,.83,.19,.71,.09);
  box(room,leather,0,1.03,-1.18,.79,1.13,.19,.09).rotation.x=-.08;
  box(room,green,0,1.38,-1.08,.57,.23,.09,.04);
  for(const s of [-1,1]){
    box(room,walnut,s*.43,.64,-.88,.08,.31,.45);
    box(room,brass,s*.43,.81,-.88,.1,.055,.53,.025);
    box(room,walnut,s*1.02,.49,0,.55,.81,.85,.035);
    box(room,brass,s*1.02,.18,0,.56,.035,.86);
  }
  box(room,green,0,.56,.34,1.53,.6,.1);
  box(room,brass,0,.55,.4,.39,.04,.015);
  box(room,oak,0,.93,0,2.8,.14,1,.06);
  box(room,green,0,1.01,0,1.29,.02,.72,.01);
  const note=new T.Group();
  note.position.set(-.08,1.027,0);note.rotation.y=.12;room.add(note);
  box(note,ivory,0,0,0,.38,.012,.5);
  box(note,green,.085,.007,.18,.13,.002,.029);
  for(let i=0;i<4;i++){
    const width=i===3?.16:.3;
    box(note,0xb5a58d,.15-width/2,.007,.09-.05*i,width,.002,.012);
  }
  cylinder(note,0xc45239,-.1,.007,-.155,.044,.002);
  box(room,ink,.22,1.04,0,.024,.022,.34).rotation.y=-.16;
  box(room,brass,.238,1.04,-.11,.026,.024,.024).rotation.y=-.16;
  cylinder(room,brass,-1,1.03,0,.16,.06);
  cylinder(room,brass,-1,1.24,0,.024,.4);
  const lamp=box(room,0x18a480,-1,1.47,0,.51,.18,.24,.08);
  lamp.material.emissive.setHex(0x006643);
  box(room,ivory,-1,1.38,0,.42,.025,.17).material.emissive.setHex(0xffcd75);
  cylinder(room,ivory,.91,1.12,-.06,.091,.24,.115);
  cylinder(room,walnut,.91,1.244,-.06,.098,.01);
  const light=new T.PointLight(0xffd599,.25,5,1.6);
  light.position.set(-.55,2.32,.23);room.add(light);
  return light;
}
