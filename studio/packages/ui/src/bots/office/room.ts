import * as T from "three";
import { robotFactory } from "./robot.js";
import { furnishLeisure } from "./leisure.js";
import { furnishBoss } from "./boss.js";
import { awardsWall, cityWindow, deskLamp, dining } from "./amenities.js";
import { bays, placement, seatsPerBay } from "./floor.js";

type Bay = typeof bays[number];
const FLOOR_W=18, FLOOR_D=12.6, FLOOR_H=4.2;

function makeOfficeFloorTex() {
  const c = document.createElement('canvas'); c.width = 512; c.height = 512;
  const g = c.getContext('2d')!;
  g.fillStyle = '#E6DFD5'; g.fillRect(0, 0, 512, 512);
  const step = 64;
  for (let x = 0; x < 512; x += step) {
    for (let y = 0; y < 512; y += step) {
      const alt = ((x / step) + (y / step)) % 2 === 0;
      g.fillStyle = alt ? '#EAE3D9' : '#E2DBD0';
      g.fillRect(x, y, step - 1, step - 1);
      g.fillStyle = 'rgba(130, 118, 104, 0.05)';
      for (let i = 0; i < step; i += 6) {
        if (alt) g.fillRect(x + i, y, 1, step);
        else g.fillRect(x, y + i, step, 1);
      }
    }
  }
  const tex = new T.CanvasTexture(c);
  tex.wrapS = tex.wrapT = T.RepeatWrapping; tex.repeat.set(3.2, 2.4);
  tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

function makeWoodCorridorTex() {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  const g = c.getContext('2d')!;
  for (let i = 0; i < 8; i++) {
    g.fillStyle = i % 2 === 0 ? '#E2C59F' : '#D8B991';
    g.fillRect(0, i * 32, 256, 30);
  }
  const tex = new T.CanvasTexture(c);
  tex.wrapS = tex.wrapT = T.RepeatWrapping; tex.repeat.set(1.5, 4);
  tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

function makeMonitorTex(accentHex:string) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 144;
  const g = c.getContext('2d')!;
  g.fillStyle = '#242936'; g.fillRect(0, 0, 256, 144);
  g.fillStyle = '#2F3647'; g.fillRect(0, 0, 48, 144);
  g.fillStyle = accentHex; g.fillRect(10, 14, 28, 8);
  g.fillStyle = '#89B4FA'; g.fillRect(62, 18, 115, 8);
  g.fillStyle = '#F9E2AF'; g.fillRect(62, 36, 152, 8);
  g.fillStyle = '#A6E3A1'; g.fillRect(62, 54, 96, 8);
  g.fillStyle = '#F5C2E7'; g.fillRect(62, 72, 134, 8);
  g.fillStyle = '#94E2D5'; g.fillRect(62, 90, 120, 8);
  g.fillStyle = '#585B70'; g.fillRect(62, 112, 170, 18);
  const tex = new T.CanvasTexture(c); tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

function makeMeetingScreenTex() {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  const g = c.getContext('2d')!;
  g.fillStyle = '#FAF8F4'; g.fillRect(0, 0, 320, 180);
  g.fillStyle = '#3F5D78'; g.fillRect(0, 0, 320, 30);
  g.fillStyle = '#FFFFFF'; g.font = 'bold 14px sans-serif';
  g.fillText('AMO Weekly Sync · 进度同步', 14, 20);
  ([['#6E9BC2', 140], ['#E6A15C', 195], ['#7CB490', 165], ['#D88DA3', 110]] as const).forEach(([col, w], i) => {
    g.fillStyle = col; g.fillRect(28, 48 + i * 28, w, 16);
  });
  const tex = new T.CanvasTexture(c); tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

function makeBrandSignTex(text:string, sub:string) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 192;
  const g = c.getContext('2d')!;
  g.fillStyle = '#3B4D5E'; g.fillRect(0, 0, 512, 192);
  g.fillStyle = '#FFF9F0'; g.font = '700 68px -apple-system, BlinkMacSystemFont, sans-serif';
  g.textAlign = 'center'; g.fillText(text, 256, 102, 490);
  g.fillStyle = '#C9D8E6'; g.font = '500 22px -apple-system, BlinkMacSystemFont, sans-serif';
  g.fillText(sub, 256, 145, 486);
  const tex = new T.CanvasTexture(c); tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

export function furnish(scene:T.Scene, names:readonly string[], members:readonly { id:string; slot:number; color:string }[], page=0) {
    const displays:T.MeshBasicMaterial[]=[];
    const review=new T.MeshStandardMaterial({map:makeMeetingScreenTex(),roughness:.3});
    const officeLights:T.PointLight[]=[];
    const sharedFloorTex = makeOfficeFloorTex();
    const sharedWoodTex = makeWoodCorridorTex();

    const wallMat = new T.MeshStandardMaterial({ color: 0xF5F1EA, roughness: 0.88 });
    const trimMat = new T.MeshStandardMaterial({ color: 0xCBB195, roughness: 0.72 });
    const oakMat = new T.MeshStandardMaterial({ color: 0xE2C199, roughness: 0.62 });
    const deskWhiteMat = new T.MeshStandardMaterial({ color: 0xFAF7F2, roughness: 0.55 });
    const metalMat = new T.MeshStandardMaterial({ color: 0x5A616E, roughness: 0.42, metalness: 0.35 });
    const glassMat = new T.MeshPhysicalMaterial({ color: 0xE6F4FA, transparent: true, opacity: 0.24, roughness: 0.1 });
    const fixtures:T.Mesh<T.BoxGeometry,T.MeshStandardMaterial>[] = [];

    function buildWorkstationBay(cfg: Bay, index: number) {
      const bayGroup = new T.Group();
      const screens: T.MeshStandardMaterial[] = [];

      const deskTop = new T.Mesh(new T.BoxGeometry(3.65, 0.09, 1.56), deskWhiteMat);
      deskTop.position.set(0, 0.84, 0); deskTop.castShadow = true; deskTop.receiveShadow = true;
      bayGroup.add(deskTop);

      [-1.72, 0, 1.72].forEach(lx => {
        const legL = new T.Mesh(new T.BoxGeometry(0.07, 0.82, 0.07), oakMat);
        legL.position.set(lx, 0.41, -0.7); legL.castShadow = true;
        const legR = legL.clone(); legR.position.z = 0.7;
        bayGroup.add(legL, legR);
      });

      const display = new T.MeshBasicMaterial({map:makeBrandSignTex(names[index]!, "AMO STUDIO")});
      displays.push(display);
      const sign = new T.Mesh(new T.PlaneGeometry(1.34,.5),display);
      sign.position.set(0,.46,0);
      sign.position.x = -2.285;
      sign.rotation.y = -Math.PI/2;
      bayGroup.add(sign);
      const screenMat = new T.MeshStandardMaterial({ color: cfg.color, roughness: 0.92 });
      const centerDiv = new T.Mesh(new T.BoxGeometry(3.58, 0.42, 0.06), screenMat);
      centerDiv.position.set(0, 1.09, 0); centerDiv.castShadow = true;
      bayGroup.add(centerDiv);
      [-0.6, 0.6].forEach(dx => {
        const subDiv = new T.Mesh(new T.BoxGeometry(0.05, 0.30, 1.48), screenMat);
        subDiv.position.set(dx, 1.03, 0);
        bayGroup.add(subDiv);
      });

      const chairMat = new T.MeshStandardMaterial({ color: 0x4A5260, roughness: 0.8 });
      const xs = [-1.2, 0, 1.2];
      const rows = [
        { z: -0.34, chairZ: -1.08, sitZ: -1.04, entryZ: -1.78, rotY: 0, monRot: Math.PI },
        { z:  0.34, chairZ:  1.08, sitZ:  1.04, entryZ:  1.78, rotY: Math.PI, monRot: 0 }
      ];

      rows.forEach(row => {
        xs.forEach(ox => {
          const mon = new T.Group();
          const stand = new T.Mesh(new T.BoxGeometry(0.06, 0.2, 0.06), metalMat);
          stand.position.y = 0.1;
          const panel = new T.Mesh(new T.BoxGeometry(0.64, 0.36, 0.04), metalMat);
          panel.position.y = 0.34; panel.castShadow = true;
          const monMat = new T.MeshStandardMaterial({ map: makeMonitorTex("#"+cfg.color.toString(16).padStart(6,"0")), emissive:cfg.color, emissiveIntensity:.16, roughness:.25 });
          screens.push(monMat);
          const scr = new T.Mesh(new T.PlaneGeometry(0.58, 0.31), monMat);
          scr.position.set(0, 0.34, 0.025);
          const kb = new T.Mesh(new T.BoxGeometry(0.34, 0.02, 0.12), new T.MeshStandardMaterial({ color: 0xEFECE6 }));
          kb.position.set(0, 0.015, 0.24);
          mon.add(stand, panel, scr, kb);
          mon.position.set(ox, 0.885, row.z * 0.45);
          mon.rotation.y = row.monRot;
          bayGroup.add(mon);

          // 人体工学椅（椅背在身外侧，确保员工坐进坐垫不穿椅背）
          const ch = new T.Group();
          const cSeat = new T.Mesh(new T.BoxGeometry(0.46, 0.07, 0.44), chairMat);
          cSeat.position.y = 0.44; cSeat.castShadow = true;
          const cBack = new T.Mesh(new T.BoxGeometry(0.42, 0.48, 0.06), chairMat);
          cBack.position.set(0, 0.72, -0.23); cBack.castShadow = true;
          const cPost = new T.Mesh(new T.CylinderGeometry(0.035, 0.035, 0.40, 8), metalMat);
          cPost.position.y = 0.22;
          const cBase = new T.Mesh(new T.CylinderGeometry(0.22, 0.24, 0.05, 10), metalMat);
          cBase.position.y = 0.04;
          ch.add(cSeat, cBack, cPost, cBase);
          ch.position.set(ox, 0, row.chairZ);
          ch.rotation.y = row.rotY;
          bayGroup.add(ch);

        });
      });

      // 端头矮柜 + 绿植软隔断
      const cab = new T.Mesh(new T.BoxGeometry(0.44, 0.84, 1.46), oakMat);
      cab.position.set(-2.06, 0.42, 0); cab.castShadow = true;
      bayGroup.add(cab);
      for (let i = 0; i < 3; i++) {
        const bush = new T.Mesh(
          new T.DodecahedronGeometry(0.17, 1),
          new T.MeshStandardMaterial({ color: i % 2 === 0 ? 0x6CA874 : 0x84BF88, roughness: 0.78 })
        );
        bush.position.set(-2.06, 0.98, -0.44 + i * 0.44);
        bayGroup.add(bush);
      }

      // 头顶暖白长条吊灯
      const lampBarMat = new T.MeshStandardMaterial({ color: 0xFFF7E8, emissive: 0xFFD99E, emissiveIntensity: 0.35 });

      const bar = new T.Mesh(new T.BoxGeometry(3.1, 0.06, 0.14), lampBarMat);
      bar.position.set(0, 3.15, 0);
      fixtures.push(bar);
      bayGroup.add(bar);
      const pt = new T.PointLight(0xFFD79A, 0.2, 6.4, 1.6);
      pt.position.set(cfg.cx, 3.0, cfg.cz);

      bayGroup.position.set(cfg.cx, 0, cfg.cz);
      return { group: bayGroup, screens, light: pt, cfg };
    }

    function buildReservedPad(cfg: Bay) {
      const g = new T.Group();
      const pad = new T.Mesh(
        new T.PlaneGeometry(3.8, 2.4),
        new T.MeshBasicMaterial({ color: 0xD5CCC0, transparent: true, opacity: 0.35 })
      );
      pad.rotation.x = -Math.PI / 2;
      pad.position.set(cfg.cx, 0.055, cfg.cz);
      g.add(pad);
      return g;
    }

    function buildFloorStructure(floorNum: number) {
      const root = new T.Group();

      const slab = new T.Mesh(
        new T.BoxGeometry(FLOOR_W + 0.5, 0.45, FLOOR_D + 0.5),
        new T.MeshStandardMaterial({ color: 0x7A746C, roughness: 0.85 })
      );
      slab.position.set(0, -0.23, 0); slab.receiveShadow = true;
      root.add(slab);

      const floorMesh = new T.Mesh(
        new T.BoxGeometry(FLOOR_W, 0.06, FLOOR_D),
        new T.MeshStandardMaterial({ map: sharedFloorTex, roughness: 0.85 })
      );
      floorMesh.receiveShadow = true;
      root.add(floorMesh);

      // 主通道原木动线
      const corridor = new T.Mesh(
        new T.BoxGeometry(1.55, 0.07, FLOOR_D - 0.2),
        new T.MeshStandardMaterial({ map: sharedWoodTex, roughness: 0.65 })
      );
      corridor.position.set(-3.65, 0.01, 0); corridor.receiveShadow = true;
      root.add(corridor);

      // 后墙 + 左墙落地幕墙窗
      const backWall = new T.Mesh(new T.BoxGeometry(FLOOR_W + 0.3, FLOOR_H, 0.3), wallMat);
      backWall.position.set(-0.15, FLOOR_H / 2, -FLOOR_D / 2 - 0.15);
      backWall.receiveShadow = true; backWall.castShadow = true;
      root.add(backWall);

      const leftBottom = new T.Mesh(new T.BoxGeometry(0.3, 0.55, FLOOR_D), wallMat);
      leftBottom.position.set(-FLOOR_W / 2 - 0.15, 0.275, 0);
      const leftTop = new T.Mesh(new T.BoxGeometry(0.3, 0.45, FLOOR_D), wallMat);
      leftTop.position.set(-FLOOR_W / 2 - 0.15, FLOOR_H - 0.225, 0);
      root.add(leftBottom, leftTop);
      [-6.0, -2.0, 2.0, 6.0].forEach(pz => {
        const mullion = new T.Mesh(new T.BoxGeometry(0.28, FLOOR_H, 0.18), trimMat);
        mullion.position.set(-FLOOR_W / 2 - 0.15, FLOOR_H / 2, pz);
        root.add(mullion);
      });
      const leftGlass = new T.Mesh(new T.PlaneGeometry(FLOOR_D, FLOOR_H - 1.0), glassMat);
      leftGlass.rotation.y = Math.PI / 2;
      leftGlass.position.set(-FLOOR_W / 2 - 0.15, FLOOR_H / 2 + 0.05, 0);
      root.add(leftGlass);

      const mrGroup = new T.Group();
      const mrGlassFront = new T.Mesh(new T.BoxGeometry(4.2, 2.9, 0.06), glassMat);
      mrGlassFront.position.set(-6.75, 1.45, -0.85);
      // 右侧玻璃墙只铺 z ∈ [-6.2, -2.2]，留出 1.35m 宽的真实门洞
      const mrGlassRight = new T.Mesh(new T.BoxGeometry(0.06, 2.9, 4.0), glassMat);
      mrGlassRight.position.set(-4.62, 1.45, -4.25);
      // 门扇沿内墙打开，和寻路网格保留同一条通道。
      const mrDoor = new T.Mesh(new T.BoxGeometry(0.05, 2.4, 1.05), glassMat);
      mrDoor.position.set(-5.15, 1.2, -2.27);
      mrDoor.rotation.y = Math.PI / 2;
      const mrFrameTop1 = new T.Mesh(new T.BoxGeometry(4.25, 0.08, 0.09), metalMat);
      mrFrameTop1.position.set(-6.75, 2.9, -0.85);
      const mrFrameTop2 = new T.Mesh(new T.BoxGeometry(0.09, 0.08, 5.4), metalMat);
      mrFrameTop2.position.set(-4.62, 2.9, -3.55);

      const mTable = new T.Mesh(new T.BoxGeometry(2.3, 0.09, 1.15), oakMat);
      mTable.position.set(-6.65, 0.82, -3.5); mTable.castShadow = true;
      const mLeg = new T.Mesh(new T.BoxGeometry(1.5, 0.8, 0.28), metalMat);
      mLeg.position.set(-6.65, 0.4, -3.5);
      const mScreen = new T.Mesh(new T.BoxGeometry(2.1, 1.25, 0.06), review);
      mScreen.position.set(-6.65, 2.05, -FLOOR_D / 2 + 0.05);
      mrGroup.add(mrGlassFront, mrGlassRight, mrDoor, mrFrameTop1, mrFrameTop2, mTable, mLeg, mScreen);
      root.add(mrGroup);

      if (floorNum === 1) {
        const gateL = new T.Mesh(new T.BoxGeometry(0.18, 0.9, 0.65), metalMat);
        gateL.position.set(-4.75, 0.45, 4.4);
        root.add(gateL);
      } else {
        const elevWall = new T.Mesh(new T.BoxGeometry(2.7, 3.1, 0.3), new T.MeshStandardMaterial({ color: 0xE7DFD3, roughness: 0.75 }));
        elevWall.position.set(-6.2, 1.55, -.67);
        const goldMat = new T.MeshStandardMaterial({ color: 0xC9B08A, roughness: 0.35, metalness: 0.55 });
        const doorL = new T.Mesh(new T.BoxGeometry(0.95, 2.35, 0.06), goldMat);
        doorL.position.set(-6.75, 1.18, -.5);
        const doorR = doorL.clone(); doorR.position.x = -5.65;
        const sign2F = new T.Mesh(new T.PlaneGeometry(0.95, 0.36), new T.MeshBasicMaterial({ map: makeBrandSignTex(floorNum+'F', 'AMO STUDIO') }));
        sign2F.position.set(-6.2, 2.65, -.5);
        root.add(elevWall, doorL, doorR, sign2F);
      }

      // 茶水间与打印机
      const pantryCounter = new T.Mesh(new T.BoxGeometry(2.8, 0.92, 0.72), oakMat);
      pantryCounter.position.set(7.0, 0.46, -5.65); pantryCounter.castShadow = true;
      const coffeeMach = new T.Mesh(new T.BoxGeometry(0.46, 0.48, 0.48), new T.MeshStandardMaterial({ color: 0x3D404A, roughness: 0.4 }));
      coffeeMach.position.set(6.3, 1.16, -5.65);
      const waterDisp = new T.Mesh(new T.BoxGeometry(0.45, 0.95, 0.45), deskWhiteMat);
      waterDisp.position.set(8.15, 0.48, -5.65);
      const waterJug = new T.Mesh(new T.CylinderGeometry(0.18, 0.18, 0.46, 14), new T.MeshPhysicalMaterial({ color: 0x99D6F7, transparent: true, opacity: 0.72 }));
      waterJug.position.set(8.15, 1.18, -5.65);

      const printer = new T.Mesh(new T.BoxGeometry(0.76, 0.96, 0.68), new T.MeshStandardMaterial({ color: 0xEAECEF, roughness: 0.45 }));
      printer.position.set(8.1, 0.48, 0.0); printer.castShadow = true;
      const printerTop = new T.Mesh(new T.BoxGeometry(0.72, 0.14, 0.62), metalMat);
      printerTop.position.set(8.1, 1.02, 0.0);

      root.add(pantryCounter, coffeeMach, waterDisp, waterJug, printer, printerTop);

      const islands = bays.map((cfg,index) => {
        if(index>=names.length) {
          if(index<2)root.add(buildReservedPad(cfg));
          return;
        }
        const built = buildWorkstationBay(cfg,index);
        root.add(built.group,built.light);
        officeLights.push(built.light);
        return built;
      });

      const mrLight = new T.PointLight(0xFFE1B0, 0.25, 6.5, 1.6);
      mrLight.position.set(-6.5, 2.8, -3.4);
      root.add(mrLight);
      officeLights.push(mrLight);

      return { root, islands };
    }

    const {root,islands}=buildFloorStructure(page+1);
    const leisure=furnishLeisure(root,names.length);
    const city=cityWindow(root),awards=awardsWall(root),meals=dining(root);
    officeLights.push(leisure.light);
    scene.add(root);
    const robots=robotFactory();
    const boss=furnishBoss(root,glassMat,robots);
    officeLights.push(boss.light);
    const actors=members.map(({id,slot,color})=>{
      const seat=placement(slot);
      const bot=new T.Group();
      bot.scale.setScalar(1/1.8);
      bot.position.set(seat.x,.18,seat.z);
      bot.rotation.y=seat.turn;
      scene.add(bot);
      const model=robots.build(bot,id,color);
      const chopsticks=new T.Group();
      model.arms[1]!.add(chopsticks);
      for(const side of [-1,1]){
        const stick=new T.Mesh(new T.CylinderGeometry(.009,.006,.36,6),oakMat);
        stick.position.set(-.055,-.26+side*.017,.103);stick.rotation.z=1.2+side*.08;
        chopsticks.add(stick);
      }
      const cheers=new T.Group();
      bot.add(cheers);
      const sparkle=new T.OctahedronGeometry(.074);
      const gold=new T.MeshBasicMaterial({color:0xffbb37});
      for(let i=0;i<7;i++){
        const star=new T.Mesh(sparkle,gold);
        star.position.set(Math.cos(Math.PI*i/6)*1.04,1.6+Math.sin(Math.PI*i/6)*.94,.15);
        star.scale.y=1.78;cheers.add(star);
      }
      const screen=islands[Math.floor(slot/seatsPerBay)]!.screens[slot%seatsPerBay]!;
      const mug=new T.Group();
      model.arms[1]!.add(mug);
      mug.position.set(0,-.16,.156);
      const cup=new T.Mesh(new T.CylinderGeometry(.063,.048,.143,16),deskWhiteMat);
      const coffee=new T.Mesh(new T.CircleGeometry(.054,16),new T.MeshStandardMaterial({color:0x65412b}));
      coffee.rotation.x=-Math.PI/2;
      coffee.position.y=.072;
      mug.add(cup,coffee);
      const shadeNode=new T.Mesh(new T.RingGeometry(.63,.792,32),new T.MeshBasicMaterial({color:0x5c7c99,side:T.DoubleSide,transparent:true,opacity:.85}));
      shadeNode.rotation.x=-Math.PI/2;
      shadeNode.position.y=.09;
      bot.add(shadeNode);
      return { ...model,bot,screen,mug,shadeNode,lamp:deskLamp(root,slot),chopsticks,cheers };
    });
    return {actors,boss,displays,reviewScreens:[review],expressions:robots.expressions,officeLights,fixtures,leisure,city,awards,meals};
}
