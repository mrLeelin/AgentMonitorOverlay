import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { sequenceTestName, validateSequenceIndex, verifySequenceResults } from "./plane-unity-sequence.js";

const method = "Game.Tests.CoinRollAndAlignment";
const header = "index\tunityFrame\tseconds\tamount\ttext";
const rows = [header, "0\t14\t0.000000\t999900\t999.9K", "1\t18\t0.066667\t1999800\t2M"];

it("recognizes the explicit PlayMode selector without changing a normal Editor entry point", () => {
  expect(sequenceTestName("UnityTests.PlayMode." + method)).toBe(method);
  expect(sequenceTestName("MagicWarrior.Editor.StealResultCoinVerification.Run")).toBeUndefined();
});

it("requires the sequence positions, Unity frames and timestamps to describe one 15 fps run", () => {
  expect(validateSequenceIndex(rows.join("\r\n") + "\r\n")).toBe(2);
  for (const last of ["3\t18\t0.066667", "1\t22\t0.066667", "1\t18\t0.6"]) {
    expect(() => validateSequenceIndex([header, rows[1], last + "\t1999800\t2M"].join("\n"))).toThrow();
  }
});

it.skipIf(process.platform !== "win32")("requires a passing NUnit case for the exact PlayMode test selected by the candidate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-sequence-"));
  try {
    const path = join(dir, "tests.xml");
    const writeResult = (name: string, result: string, platform = "PlayMode") => writeFileSync(path,
      `<test-run result="${result}" total="1" passed="${result === "Passed" ? 1 : 0}" failed="${result === "Failed" ? 1 : 0}"><test-suite result="${result}"><properties><property name="platform" value="${platform}"/></properties><test-case fullname="${name}" result="${result}" /></test-suite></test-run>`);
    writeResult(method, "Passed");
    await verifySequenceResults(path, method);
    writeResult(method + "Other", "Passed");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
    writeResult(method, "Failed");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
    writeResult(method, "Passed", "EditMode");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
  } finally { removeTempDir(dir); }
});
