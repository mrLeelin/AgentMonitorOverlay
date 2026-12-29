import { PerspectiveCamera } from "three";
import { expect, it } from "vitest";
import { OfficeOrbit } from "./orbit.js";

it("原型初始机位和同一段拖动的目标角度、方向、缓动一致", () => {
  const orbit=new OfficeOrbit();
  const camera=new PerspectiveCamera(35,1440/846,.1,160);
  orbit.sync(camera,1/60);
  const reference=[12.17027582782988,13.631275550434408,13.55075726599585];
  camera.position.toArray().forEach((v,i)=>expect(v).toBeCloseTo(reference[i]!,10));
  orbit.rotate(100,24);
  expect(orbit.desiredTheta).toBeCloseTo(.022566310325652372,10);
  expect(orbit.desiredPhi).toBeCloseTo(.7984777960769379,10);
  orbit.sync(camera,1/60);
  expect(orbit.theta).toBeCloseTo(.6350663103256524,10);
  expect(orbit.phi).toBeCloseTo(.9244777960769379,10);
  orbit.sync(camera,1,true);
  orbit.pan(100,24);
  expect(orbit.desiredTarget.x).toBeCloseTo(-2.6958954070621153,10);
  expect(orbit.desiredTarget.z).toBeCloseTo(-.4695134565725325,10);
  expect(orbit.target.toArray()).toEqual([.4,.7,.2]);
  orbit.sync(camera,.2);
  expect(orbit.target.z).toBeCloseTo(.2+(-.4695134565725325-.2)*.375,10);
});

it("滚轮、缩放按钮和俯仰使用原型边界", () => {
  const orbit=new OfficeOrbit();
  orbit.zoom(.92);
  expect(orbit.desiredRadius).toBeCloseTo(20.24);
  orbit.zoom(1.09);
  expect(orbit.desiredRadius).toBeCloseTo(22.0616);
  orbit.zoom(.85);
  orbit.zoom(1.18);
  expect(orbit.desiredRadius).toBeCloseTo(22.0616*.85*1.18);
  orbit.zoom(.01);
  orbit.rotate(0,1000);
  expect([orbit.desiredRadius,orbit.desiredPhi]).toEqual([7.5,.24]);
  orbit.zoom(100);
  orbit.rotate(0,-1000);
  expect([orbit.desiredRadius,orbit.desiredPhi]).toEqual([38,Math.PI*.46]);
});
