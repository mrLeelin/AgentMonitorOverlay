import { expect, it } from "vitest";
import { regionCollision, type RegionNote } from "./review-board.js";

it("reports geometric overlap only, independent of the requested change or image scale", () => {
  const images = [{id:"one",title:"原图",width:100,height:100},{id:"two",title:"大图",width:200,height:200}];
  const region:RegionNote = {id:"shape",image:"one",role:"keep",x:10,y:20,width:20,height:30,note:"保持按钮形状",expected:"圆角不变",checks:{}};
  const color:RegionNote = {...region,id:"color",image:"two",x:20,y:40,role:"refer",note:"参考颜色",expected:"使用深蓝"};
  expect(regionCollision(region,color,images)).toBe(true);
  expect(regionCollision(region,{...region,id:"copy"},images)).toBe(true);
  expect(regionCollision(region,{...color,x:60},images)).toBe(false);
  expect(regionCollision(region,region,images)).toBe(false);
});
