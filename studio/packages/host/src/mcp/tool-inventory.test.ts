import { expect, it } from "vitest";
import type { AmoTool } from "./tool-contract.js";
import { withToolInventory } from "./tool-inventory.js";
import { fail, json } from "./tool-kit.js";

it("limits a cached catalog to the tools both advertised and still granted, checking identity on every call", async () => {
  let active=true;
  const identity:AmoTool={name:"amo_whoami",title:"身份",description:"角色卡",inputSchema:{},readOnly:true,autoApprove:true,
    run:()=>active?json({role:"执行"}):fail("身份过期")};
  const prior=[identity,{...identity,name:"removed"},{...identity,name:"changed",readOnly:false}];
  const live=[identity,{...identity,name:"granted"},{...identity,name:"changed",readOnly:false,autoApprove:false}];
  const [tool]=withToolInventory(prior,()=>live);
  const response=await tool!.run({view:"tools"});
  expect(JSON.parse(response.content[0]!.text).tools).toEqual([
    {name:"amo_whoami",title:"身份",readOnly:true,autoApprove:true},
    {name:"changed",title:"身份",readOnly:false,autoApprove:false},
  ]);
  active=false;
  expect(await tool!.run({view:"tools"})).toEqual(fail("身份过期"));
});
