import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { editModeCommands } from "./unity-editmode.js";

it.runIf(process.platform === "win32")("executes the PowerShell recipe against a fake Pipeline, never spawning or driving an Editor", () => {
  const runId = "512cc9be-87ce-479b-9f99-c1d560c7b70e";
  const { powershell } = editModeCommands("E:\\Game's $shared & Test", "Example.EditMode.Check", undefined, runId);
  expect(powershell.match(/unity @target test run/g)).toHaveLength(1);
  expect(powershell).toContain("--mode editmode");
  expect(powershell).not.toMatch(/--mode playmode|-batchmode|test cancel|editor[ .]play|SaveScene|EnterPlayMode|\beval\b/i);
  // Replace every invocation before starting Windows PowerShell. The fake refuses a second start.
  const script = powershell.replaceAll("unity @target", "Invoke-FixturePipeline @target");
  expect(script).not.toMatch(/\bunity\b/i);
  const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    function Invoke-FixturePipeline {
      $global:LASTEXITCODE = 0
      if ($args[2] -cne 'E:\\Game''s $shared & Test') { throw 'wrong target' }
      if ($args[3] -eq 'editor') {
        'status: ready'
        if ($case -eq 'compiling' -and !$script:waited) { 'compiling: true'; $script:waited = $true }
        else { 'compiling: false' }
        if ($case -eq 'playing' -or ($case -eq 'notRestored' -and $script:starts)) { 'playMode: playing' }
        else { 'playMode: stopped' }
        if ($case -eq 'wrong') { 'projectPath: E:\\Other' } else { 'projectPath: ' + $args[2] }
      } elseif ($args[4] -eq 'run') {
        $script:starts++
        if ($args[6] -cne 'editmode' -or $args[8] -cne 'Example.EditMode.Check' -or $script:starts -ne 1) { throw 'wrong mode, filter or repeated start' }
        if ($case -ne 'stale') { 'status: running' }
      } else {
        'status: completed'
        if ($case -eq 'fail') {
          'summary: {"total":1,"passed":0,"failed":1}'
          'results: [{"fullName":"Example.EditMode.Check","status":"Failed"}]'
        } elseif ($case -eq 'empty') {
          'summary: {"total":0}'
          'results: []'
        } else {
          'summary: {"total":1,"passed":1,"failed":0}'
          'results: [{"fullName":"Example.EditMode.Check","status":"Passed"}]'
        }
      }
    }
    foreach ($case in @('pass','fail','wrong','empty','stale','compiling','playing','notRestored')) {
      $script:starts = 0
      try {
        $output = ${script}
        "$case $script:starts " + $output[-1]
        $output | Where-Object { $_.StartsWith('{') }
      } catch { "$case $script:starts blocked " + $_.Exception.Message }
    }
  `], { windowsHide: true, encoding: "utf8", timeout: 10_000 });
  expect(result).toContain("pass 1 EditMode 用例通过");
  expect(result).toContain("fail 1 EditMode 测试失败");
  expect(result).toContain("compiling 1 EditMode 用例通过");
  const receipts = result.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  const passed = { action: "result", testMethod: "Example.EditMode.Check", outcome: "passed", runId };
  expect(receipts).toEqual([passed, passed]);
  for (const text of ["wrong 0 blocked", "empty 1 blocked", "stale 1 blocked", "playing 0 blocked", "notRestored 1 blocked"]) expect(result).toContain(text);
}, 15_000);
