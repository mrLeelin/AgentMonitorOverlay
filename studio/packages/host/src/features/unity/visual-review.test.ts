import { expect, it } from "vitest";
import { VisualScan } from "./visual-review.js";

it("locates sustained bright panels and plain frames, preserving short transitions and silent holds", () => {
  const s = new VisualScan(12);
  const frame = Buffer.alloc(36*64, 100);
  frame.fill(190,0,512);
  for (let i=0; i<12; i++) {
    if (i===4) frame.fill(255,0,512);
    if (i===8) frame.fill(14);
    s.frame(frame);
  }
  const a = s.finish();
  expect(a.warnings).toEqual([{ first: 4, last: 7, issue: "white" }, { first: 8, last: 11, issue: "flat" }]);
  expect([...Buffer.from(a.changes,"base64")]).toEqual([16,1]);
  const brief = new VisualScan(3);
  for (let i=0; i<3; i++) brief.frame(Buffer.alloc(36*64,255));
  expect(brief.finish().warnings).toEqual([]);
  expect(() => new VisualScan(5).finish()).toThrow(/帧数/);
  expect(() => brief.frame(frame)).toThrow(/帧数/);
});
