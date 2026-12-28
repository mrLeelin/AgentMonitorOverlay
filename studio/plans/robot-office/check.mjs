import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";

const folder=resolve("screenshots/studio/robot-office");
await mkdir(folder,{recursive:true});
const browser=await chromium.launch({ channel:"chrome", headless:true });
try {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("requestfailed",r=>errors.push(r.url().slice(0,120)));
  const click=s=>page.locator(s).click();
  const escape=()=>page.keyboard.press("Escape");
  const snap=async name=>{
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
    await page.screenshot({path:resolve(folder,name+".png")});
  };
  await page.goto(pathToFileURL(resolve(process.argv[2]??folder,"office.html")).href);
  await page.waitForFunction(()=>[...document.querySelectorAll(".tag img")].filter(el=>el.naturalWidth>0).length===4);
  await snap("overview");
  for(const id of [0,1,2,3]){
    await click("#seat"+id);
    assert.equal(await page.locator(".identity strong").innerText(),await page.locator("#seat"+id+" strong").innerText());
    await snap("seat"+id);
    if(id===0||id===2){
      const picture=()=>page.locator(".art").evaluate(c=>c.toDataURL());
      const before=await picture();
      await click(".tabs button:last-child");
      await snap("compare"+id);
      assert.notEqual(before,await picture());
    }
    await escape();
  }
  await click(".switch button:last-child");await snap("walk");
  await page.keyboard.press("e");await page.locator("aside").waitFor();await escape();
  await page.keyboard.down("w");await page.waitForTimeout(540);await page.keyboard.up("w");await snap("forward");await escape();
  await click(".utilities button:first-child");await click(".list button:nth-child(3)");await page.locator(".identity").waitFor();await escape();
  for(let i=0;i<3;i++){
    const world=await page.locator(".world").elementHandle();
    await click('[aria-label="插件设置"]');if(!i)await snap("settings");
    await click(".danger");await page.locator(".flat").waitFor();
    assert.equal(await page.locator("canvas").count(),0);
    await page.waitForFunction(canvas=>canvas.getContext("webgl2").isContextLost(),world);
    await world.dispose();
    if(!i)await snap("off");
    await click(".primary");await page.locator("#seat1").waitFor();
    assert.equal(await page.locator(".world").count(),1);
  }
  await page.setViewportSize({width:1280,height:720});await snap("small");
  await page.locator(".world").evaluate(c=>c.getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
  await page.locator(".flat").waitFor();
  await click(".primary");await page.locator("#seat2").waitFor();
  assert.deepEqual(errors,[]);
  console.log("通过：4 个工位、两组对比、漫游、团队、3 次停用释放与重启、WebGL 丢失与重试。");
} finally { await browser.close() }
