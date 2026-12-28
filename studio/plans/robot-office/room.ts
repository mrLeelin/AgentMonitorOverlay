import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { people, paint, floor, teams, life } from "./demo";

const pi=Math.PI;
type Node = T.Object3D;
type Finish = string | T.Material;
export function furnish(stage:T.Scene) {
  const solids = new T.Group(); stage.add(solids);
  const materials=new Map<string,T.Material>(), shapes=new Map<string,T.BufferGeometry>();
  const ivory="#fff9e9", wood="#e5ac72", ink="#243349", white="#ffffff", pine="#188c78", sea="#74d9c7", gold="#ffb12e";
  const texture=(canvas: HTMLCanvasElement) => {
    const tex=new T.CanvasTexture(canvas); tex.colorSpace=T.SRGBColorSpace; tex.anisotropy=4;
    return new T.MeshBasicMaterial({map:tex});
  };
  function group(root:Node,x:number,y:number,z:number,a=0) {
    const g=new T.Group();root.add(g);g.position.set(x,y,z);g.rotation.y=a;return g;
  }
  function mesh(root:Node, key:string, make:()=>T.BufferGeometry, color: Finish,x:number,y:number,z:number) {
    if(!shapes.has(key)) shapes.set(key,make());
    if(typeof color==="string"&&!materials.has(color)) materials.set(color,new T.MeshStandardMaterial({color,roughness:.75}));
    const m=new T.Mesh(shapes.get(key),typeof color==="string"?materials.get(color)!:color);
    m.position.set(x,y,z);m.castShadow=m.receiveShadow=!(m.material instanceof T.MeshBasicMaterial);root.add(m);return m;
  }
  function box(g:Node,c:Finish,x:number,y:number,z:number,w:number,h:number,d:number,r=0) {
    if(r) return mesh(g,[w,h,d,r].join(),()=>new RoundedBoxGeometry(w,h,d,2,r),c,x,y,z);
    const m=mesh(g,"cube",()=>new T.BoxGeometry(),c,x,y,z);m.scale.set(w,h,d);return m;
  }
  function ball(g:Node,c:Finish,x:number,y:number,z:number,w:number,h=w,d=w) {
    const m=mesh(g,"sphere",()=>new T.SphereGeometry(1,18,12),c,x,y,z);m.scale.set(w,h,d);return m;
  }
  function tube(g:Node,c:Finish,x:number,y:number,z:number,r:number,h:number,ratio=1) {
    const m=mesh(g,"tube"+ratio,()=>new T.CylinderGeometry(1,ratio,1,24),c,x,y,z);m.scale.set(r,h,r);return m;
  }
  function surface(g:Node,mat:Finish,x:number,y:number,z:number,w:number,h:number) {
    const m=mesh(g,"plane",()=>new T.PlaneGeometry(),mat,x,y,z); m.scale.set(w,h,1);return m;
  }
  const contact=document.createElement("canvas");contact.width=contact.height=128;
  const pen=contact.getContext("2d")!, grad=pen.createRadialGradient(64,64,0,64,64,64);
  grad.addColorStop(0,"#31234177");grad.addColorStop(.54,"#301e3729");grad.addColorStop(1,"#341e3700");
  pen.fillStyle=grad;pen.fillRect(0,0,128,128);
  const shade=texture(contact); shade.transparent=true;shade.depthWrite=false;
  function shadow(g:Node,x:number,y:number,z:number,w:number,h:number) {
    surface(g,shade,x,y,z,w,h).rotation.x=-pi/2;
  }
  function plant(root:Node,x:number,y:number,z:number,s:number,col=ivory) {
    const g=group(root,x,y,z);g.scale.setScalar(s);
    shadow(g,0,.009,0,1.45,1.45);
    tube(g,col,0,.3,0,.39,.58,.78);tube(g,col,0,.57,0,.414,.1);tube(g,"#604037",0,.623,0,.35,.02);
    for(let i=0;i<12;i++) {
      const p=group(g,0,.61,0,i*2.4);
      const leaf=ball(p,["#117866","#498f51","#5eb854","#288c69","#86c653"][i%5],0,.39+i*.028,.47-i*.033,.16,.572+i*.021,.09);
      leaf.rotation.x=1.02-i*.08;
    }
  }
  function cup(g:Node,x:number,y:number,z:number,co:Finish) {
    tube(g,co,x,y+.117,z,.105,.23);tube(g,"#713a26",x,y+.234,z,.087,.008);
    mesh(g,"handle",()=>new T.TorusGeometry(.064,.018,8,16),co,x+.104,y+.12,z);
  }
  function books(g:Node,x:number,y:number,z:number,n:number) {
    for(let i=0;i<n;i++){
      const h=.44+(i*7%4)*.06;
      box(g,[pine,ivory,"#f48557",gold,"#376796"][i%5],x+i*.155,y+h/2,z,.148,h,.31,.013);
      box(g,"#fff2c2",x+i*.155,y+h*.75,z+.157,.111,.034,.008);
    }
  }
  if(floor) {
    const palette=["#178b82","#5773bd","#d77f46"];
    const label=(g:Node,x:number,y:number,z:number,w:number,h:number,title:string,bg:string)=>{
      const sheet=document.createElement("canvas"); sheet.width=768;sheet.height=180;
      const c=sheet.getContext("2d")!;c.fillStyle=bg;c.fillRect(0,0,768,180);
      c.fillStyle="#fff";c.font="bold 96px Microsoft YaHei";c.textAlign="center";c.fillText(title,384,125);
      const board=surface(g,texture(sheet),x,y,z,w,h);
      if(life&&teams.includes(title))board.name="sign"+teams.indexOf(title);
    };
    shadow(solids,0,-.88,.4,59,32);
    box(solids,"#41637a",0,-.43,0,42.6,.72,20.3,.31);
    box(solids,ivory,0,-.17,0,42.72,.31,20.42,.14);
    for(let j=0;j<40;j++)box(solids,j%3?"#f3d4a9":"#f9dfbc",0,-.043,-9.75+j*.5,42.35,.083,.493);
    box(solids,ivory,0,2,-9.86,42.4,4.1,.33,.125);
    for(const x of [-21,-7,7,21]){
      box(solids,ivory,x,1.37,-5.34,.23,2.76,9.06,.09);
      box(solids,"#bde1ed",x,1.4,-5.34,.25,1.87,8.4);
      for(let j=0;j<5;j++)box(solids,white,x,1.4,-9.52+j*2.1,.28,2.2,.088);
    }
    for(let j=0;j<3;j++){
      const g=group(solids,(j-1)*14,0,0),color=palette[j];
      box(g,["#78beba","#93a9d7","#efb379"][j],0,.012,-4.7,13.25,.034,8.04);
      box(g,ivory,0,.032,-4.7,1.33,.008,8.05);
      box(g,color,0,2,-9.61,6.65,3.93,.21,.082);
      surface(g,texture(paint(j*8)),0,2,-9.49,6.26,3.51);
      for(const side of [-1,1]){
        box(g,wood,side*4.99,1.29,-9.32,2.97,2.55,.71,.08);
        for(const h of [.42,1.17,1.92]){
          box(g,"#925f42",side*4.99,h+.3,-8.954,2.71,.61,.04);
          books(g,side*4.99-1.14,h,-8.778,6);
          plant(g,side*4.99+.65,h,-8.77,.38,sea);
        }
        plant(g,side*6.25,0,-.97,.88);
        box(g,color,side*4.39,.398,-.57,4.03,.791,.31,.073);
        label(g,side*4.39,.43,-.404,3.11,.63,side===1?"AMO   /   0"+(j+1):teams[j],color);
      }
      box(g,color,0,.002,.11,13.95,.01,.097);
    }
    // The spine between the two rows stays open for walking.
    box(solids,"#f9f6e9",0,.004,1.88,42.25,.014,3.04);
    for(let i=-20;i<=20;i++)box(solids,"#e3c496",i,.014,1.88,.48,.012,.054);
    function sofa(g:Node,x:number,z:number,a:number,color:string) {
      const s=group(g,x,0,z,a);
      shadow(s,0,.065,0,5.1,2.8);
      box(s,color,0,.38,0,3.7,.6,1.43,.25);box(s,color,0,.89,-.54,3.72,1.42,.45,.192);
      for(const k of [-1,1]){
        box(s,color,k*1.64,.71,0,.42,.94,1.45,.19);
        box(s,ivory,k*.98,1,-.128,.68,.63,.27,.12).rotation.z=k*.22;
      }
    }
    const zones=["创意会议室","咖啡角","中央大厅","验收中心","主控办公室"];
    for(let i=0;i<5;i++){
      const g=group(solids,(i-2)*8.4,0,6.82);
      const accent=["#287f82","#c97740","#163b50","#4863ab","#257760"][i];
      box(g,["#a1d4ca","#f0c69d","#d3e6e5","#a2bbde","#a5cebc"][i],0,.019,0,8.08,.036,6.13);
      if(!life||i===2||i===4){
      box(g,accent,0,1.4,-2.88,5.65,2.82,.26,.094);
      label(g,0,2.05,-2.733,4.58,1.13,i===2?"A M O":zones[i],accent);
      const back=group(g,0,1.56,-3.022,pi);label(back,0,0,0,4.54,1.06,zones[i],accent);
      }
      box(g,accent,0,.038,2.61,4.5,.03,.89);
      const plaque=group(g,0,.068,2.61);plaque.rotation.x=-pi/2;
      label(plaque,0,0,0,4.4,.8,zones[i],accent);
      if(i!==4)box(g,ivory,4.19,.69,.21,.19,1.43,5.61,.073);
      plant(g,-3.43,0,1.54,.81);plant(g,3.38,0,-1.97,.95,gold);
      if(i===0){
        box(g,wood,0,.86,-.16,5.15,.21,1.72,.104);
        for(const sign of [-1,1]){
          box(g,ink,sign*1.95,.435,-.16,.15,.85,1.08);
          for(const x of [-1.72,0,1.72]){
            tube(g,ink,x,.34,sign*1.52-.16,.147,.64);
            box(g,accent,x,.62,sign*1.52-.16,.93,.24,.93,.101);
            box(g,accent,x,.99,sign*1.94-.16,.93,.99,.19,.081);cup(g,x,.975,sign*.51-.16,ivory);
          }
        }
      }else if(i===1){
        sofa(g,-2.01,-.07,pi/2,"#f69a47");sofa(g,2.01,-.07,-pi/2,"#ef9358");
        tube(g,wood,0,.45,0,.94,.77,.76);plant(g,0,.84,0,.55);
      }else if(i===3){
        for(const k of [-1,1]){
          box(g,ink,k*1.37,1.25,-1.33,2.72,1.65,.21,.09);
          surface(g,texture(paint(life?6:0,k===1?1:0)),k*1.37,1.25,-1.21,2.55,1.43);
          tube(g,ink,k*1.37,.32,-1.33,.14,.6);
        }
        sofa(g,0,1.25,pi,"#4667a6");
      }else{
        box(g,wood,0,.66,.25,5.33,1.2,1.34,.144);
        box(g,ivory,0,1.267,.25,5.55,.159,1.49,.075);
        label(g,0,.692,.931,3.79,.747,i===2?"AMO  STUDIO":"DIRECTOR",accent);
        plant(g,2,1.35,.2,.525);cup(g,-1.7,1.35,.25,accent);
        box(g,ink,0,1.76,.189,1.6,.79,.151,.071);
        surface(g,texture(paint(i===2?3:1)),0,1.76,.275,1.49,.697);
      }
    }
  } else {
  // The lower layer under the floor makes the cutaway readable from every side.
  shadow(solids,.05,-.8,.15,23,14);
  box(solids,"#7897ae",0,-.415,0,14.55,.54,8.72,.24);
  box(solids,ivory,0,-.199,0,14.66,.32,8.83,.15);
  for(let i=0;i<20;i++) {
    const z=-3.99+i*.42;
    box(solids,["#f0c898","#f2cf9f","#f8d5ab","#efc999"][i%4],0,-.055,z,14.23,.11,.418,.018);
    for(const x of [-5+(i%3)*1.3,.2+(i%3)*1.3,5.4+(i%3)*1.3]) if(x<7) box(solids,"#d9aa82",x,.001,z,.014,.002,.408);
  }
  box(solids,"#f7f2df",0,1.95,-4.2,14.42,4.04,.27,.09);
  box(solids,"#faf6e9",-7.08,1.95,0,.26,4.04,8.49,.09);
  for(const side of [false,true]) {
    const wall=group(solids,side?-6.92:0,0,side?0:-4.05,side?pi/2:0);
    box(wall,wood,0,.16,0,side?8.38:14.37,.3,.11,.034);
    box(wall,ivory,0,3.975,-.13,side?8.54:14.5,.14,.37,.064);
  }
  // Deep windows, with a small skyline built into the glass.
  const windowWall=group(solids,-6.89,0,-.18,pi/2);
  const glass=new T.MeshBasicMaterial({color:"#afe6ff"});
  box(windowWall,glass,0,2.23,0,7.14,2.74,.06);
  for(let i=0;i<21;i++){
    const h=.33+((i*13)%9)*.116;
    box(windowWall,new T.MeshBasicMaterial({color:i%2?"#88c9ee":"#d6f3ff"}),i*.34-3.39,.87+h/2,.042,.334,h,.015);
  }
  for(let i=-2;i<=2;i++) box(windowWall,white,i*1.785,2.22,.11,.105,2.93,.19,.021);
  for(const y of [.83,2.91,3.61]) box(windowWall,ivory,0,y,.12,7.29,.125,.21,.02);
  box(windowWall,wood,0,.79,.18,7.48,.15,.56,.05);
  for(const x of [-2.88,.33,2.34])plant(windowWall,x,.87,.24,.375,x<0?gold:ivory);
  // Projection wall and the lounge.
  const display=group(solids,-2.9,0,-3.98);
  box(display,"#1a757c",0,1.96,0,4.97,3.84,.13,.064);
  for(let i=0;i<25;i++) box(display,"#318a8c",i*.199-2.39,1.9,.078,.064,3.8,.052);
  box(display,ink,0,2.18,.223,4.31,2.49,.209,.098);
  surface(display,texture(paint(0)),0,2.18,.337,4.14,2.33);
  box(display,wood,0,.4,.46,4.52,.66,.82,.064);
  for(const x of [-1.47,0,1.47])box(display,ivory,x,.39,.878,1.446,.536,.046,.02);
  box(display,ink,0,.78,.61,1.82,.116,.19,.052);
  plant(display,1.86,.74,.61,.465);
  books(display,-1.9,.74,.55,4);
  plant(solids,-6.156,0,-3.3,1.32);
  const wallSign=group(solids,1.645,0,-3.948);
  const sign=document.createElement("canvas"); sign.width=768;sign.height=210;
  const brush=sign.getContext("2d")!;
  brush.fillStyle="#116b6d";brush.font="1000 192px Arial";brush.textAlign="center";brush.fillText("AMO",440,178);
  for(let i=0;i<3;i++){
    brush.fillStyle=["#fb9940","#28b59a","#1a757c"][i];brush.beginPath();brush.roundRect(28+i*42,75-(i%2)*47,36,100+(i%2)*47,18);brush.fill();
  }
  const mat=texture(sign);mat.transparent=true;
  surface(wallSign,mat,0,2.889,.02,3.316,.906);
  box(wallSign,wood,0,1.968,.12,3.31,.11,.4,.044);
  books(wallSign,-1.31,2.024,.13,5);plant(wallSign,1.135,2.024,.131,.44,gold);
  for(let i=0;i<2;i++){
    const shelf=group(solids,4.456+i*1.62,0,-3.65);
    box(shelf,"#cd905c",0,1.625,0,1.61,3.22,.66,.061);
    for(let j=0;j<3;j++){
      const y=1+j*.72;
      box(shelf,"#946044",0,y+.34,.336,1.43,.608,.022);
      if((i+j)%2) books(shelf,-.57,y+.04,.544,5+j);
      else plant(shelf,.11,y+.05,.51,.36,j===2?gold:sea);
      box(shelf,wood,0,y,.51,1.604,.083,.444,.024);
    }
    box(shelf,ivory,0,.55,.37,1.48,.745,.17,.041);box(shelf,ink,0,.66,.48,.34,.046,.058,.022);
  }
  const lounge=group(solids,5.775,0,.2,-pi/2);
  box(lounge,"#f6a546",0,.352,0,3.85,.623,1.427,.246);
  box(lounge,"#f39a38",0,.83,-.53,3.97,1.309,.47,.219);
  for(const x of [-1.705,1.705]) box(lounge,"#ffb748",x,.666,.07,.445,.887,1.485,.182);
  for(const x of [-.75,.75]) {
    box(lounge,"#ffca67",x,.66,.131,1.471,.308,1.062,.137);
    box(lounge,x<0?ivory:sea,x*1.38,1.024,-.135,.68,.64,.26,.124).rotation.z=x*.233;
  }
  shadow(lounge,0,.005,0,5.6,2.6);
  plant(solids,6.025,0,3.142,1.22);
  plant(solids,-5.934,0,3.323,.91,gold);
  const rug=group(solids,-.58,0,.118);
  box(rug,"#58a4ac",0,.013,0,9.5,.034,6.72,.013);
  box(rug,"#b5e1d7",0,.031,0,9.34,.012,6.56);
  box(rug,"#64b3b5",0,.04,0,9.232,.012,6.45);
  for(const x of [-4.39,4.39])for(let i=0;i<21;i++)box(rug,"#a4d5cc",x,.048,-3+i*.3,.135,.002,.05);

  }
  const base=group(stage,0,0,0);
  shadow(base,0,-.32,0,5.8,4.4);
  box(base,"#86aac0",0,-.126,0,3.53,.292,2.844,.14);
  box(base,ivory,0,-.043,0,3.55,.168,2.869,.079);
  box(base,"#85c9c0",0,.032,0,3.38,.053,2.706,.026);
  base.visible=false;
  const actors=people.map(({place:[x,z],turn,color},i)=>{
    const seat=group(stage,x,0,z,turn);
    const desk=group(seat,0,0,.85);
    shadow(desk,0,.054,-.351,4.16,3.18);
    for(const dx of [-1.04,1.04]) {
      box(desk,ivory,dx,.479,0,.117,.85,.748,.037);
      box(desk,"#8798a7",dx,.097,0,.182,.083,.887,.032);
    }
    box(desk,wood,0,.923,0,2.58,.146,1.046,.069);
    box(desk,ivory,0,.985,0,2.61,.096,1.068,.042);
    box(desk,"#364664",0,1.042,-.27,1.3,.023,.44,.011);
    box(desk,"#8798a7",-.12,1.08,-.257,.84,.064,.267,.029);
    for(let k=0;k<3;k++) for(let n=0;n<9;n++)box(desk,white,n*.088-.472,1.117,-.33+k*.073,.07,.016,.052);
    ball(desk,color,.447,1.094,-.274,.084,.059,.11);
    const panel=group(desk,turn>0?.447:-.414,1.036,.298,pi+Math.sign(turn)*.46);
    box(panel,ink,0,.036,0,.54,.07,.273,.034);box(panel,ink,0,.243,0,.13,.45,.094);
    box(panel,ink,0,.725,0,1.427,.913,.124,.059);
    box(panel,"#49576c",0,.733,-.072,.711,.404,.084,.041);
    box(panel,color,0,.741,-.121,.213,.052,.018);
    const screen=texture(paint(i));
    surface(panel,screen,0,.748,.065,1.32,.7425);
    plant(desk,-Math.sign(turn)*.959,1.036,.227,.351,color);
    cup(desk,Math.sign(turn)*.985,1.036,-.232,color);
    tube(seat,"#374862",0,.164,0,.483,.129);tube(seat,ink,0,.369,0,.145,.45);
    box(seat,"#354561",0,.566,0,1.105,.245,1.058,.12);
    box(seat,"#34485c",0,.899,-.421,1.041,.825,.235,.107);
    const bot=group(stage,x,0,z,turn);
    box(bot,color,0,1.064,0,.81,.792,.655,.249);
    box(bot,ivory,0,1.05,.272,.521,.463,.212,.1);
    const head=group(bot,0,1.772,.018);
    box(head,ivory,0,0,0,1.29,1.046,1.047,.368);
    box(head,"#14233a",0,.009,.336,1.157,.81,.533,.257);
    const light=new T.MeshBasicMaterial({color:i%4===0?"#ffdf88":i%4===2?"#7affd1":"#9eefff"});
    const eyes=[-1,1].map(dir=>{
      const pad=tube(head,color,dir*.644,-.01,0,.286,.162);pad.rotation.z=pi/2;
      tube(head,ivory,dir*.735,-.01,0,.144,.034).rotation.z=pi/2;
      ball(head,"#ed8677",dir*.332,-.157,.581,.071,.026,.029);
      return ball(head,light,dir*.212,.075,.602,.059,.12,.027);
    });
    box(head,light,0,-.105,.61,.113,.026,.023,.011);
    tube(head,ink,0,.611,0,.028,.218);
    ball(head,color,0,.737,0,.105);
    const arms=[-1,1].map(dir=>{
      const arm=group(bot,dir*.45,1.215,.139);
      box(arm,ivory,0,0,.19,.234,.255,.511,.113);
      ball(arm,color,0,0,.433,.135);
      return arm;
    });
    const legs=life?[-1,1].map(dir=>{
      const leg=group(bot,dir*.203,.78,0);
      tube(leg,ink,0,-.284,0,.106,.57);
      box(leg,ivory,0,-.55,.065,.327,.268,.46,.114);
      return leg;
    }):[];
    const mug=group(arms[1],0,.04,.49);
    if(life&&i===6)cup(mug,0,0,0,"#ffb83a");
    const shadeNode=group(bot,0,0,0);
    if(life)shadow(shadeNode,0,.082,0,1.91,1.54);
    if(life)bot.traverse(obj=>{if(obj instanceof T.Mesh)obj.castShadow=false});
    return {bot,head,eyes,arms,seat,screen,legs,mug,shadeNode};
  });
  // Repeat desktop keys, shelf boards and plants in batches. Keep articulated parts independent.
  function batchGroup(root:Node) {
    const inverse=root.matrixWorld.clone().invert();
    const batches=new Map<string,T.Mesh[]>();
    root.traverse(obj=>{
      if(!(obj instanceof T.Mesh)||obj.material.transparent)return;
      const key=obj.geometry.uuid+obj.material.uuid;
      const batch=batches.get(key)??[];batch.push(obj);batches.set(key,batch);
    });
    for(const batch of batches.values()) {
      if(batch.length<3)continue;
      const [sample]=batch, bundle=new T.InstancedMesh(sample.geometry,sample.material,batch.length);
      bundle.castShadow=sample.castShadow;bundle.receiveShadow=sample.receiveShadow;
      batch.forEach((m,i)=>{bundle.setMatrixAt(i,m.matrixWorld.clone().premultiply(inverse));m.removeFromParent()});
      root.add(bundle);
    }
  }
  stage.updateMatrixWorld(true);
  batchGroup(solids);
  actors.forEach(a=>batchGroup(a.seat));
  function focus(index:number) {
    solids.visible=index<0; base.visible=index>=0;
    actors.forEach(({bot,seat},i)=>{bot.visible=seat.visible=index<0||index===i});
    if(index>=0){
      base.position.copy(actors[index].bot.position);
      base.rotation.y=people[index].turn;
      base.translateZ(.41);
    }
  }
  return {actors,focus};
}
