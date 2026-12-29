import { execFileSync } from "node:child_process";
import { mkdtempSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { maintenanceScript } from "./refs-maintenance.js";

// Never attach or format this tiny dynamically expanding test file. No registry or elevated operations.
it.skipIf(process.platform !== "win32").each(["compact", "expand"] as const)("%s on an isolated, never-mounted Windows VHDX through the production API", action => {
  const root = mkdtempSync(join(tmpdir(), "amo-compact-test-"));
  const file = join(root, "unused.vhdx");
  const api = maintenanceScript(action, "").match(/Add-Type -TypeDefinition @'\n([\s\S]+?)\n'@/)![1]!;
  const source = api.slice(0, -1) + String.raw`
 [StructLayout(LayoutKind.Explicit, Size=160)] struct Params {
   [FieldOffset(0)] public int Version;
   [FieldOffset(8)] public Guid Id;
   [FieldOffset(24)] public long Size;
 }
 [DllImport("virtdisk.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
 static extern int CreateVirtualDisk(ref Storage type,string path,int access,IntPtr sd,int flags,int specific,ref Params options,IntPtr asyncPtr,out SafeFileHandle h);
 [StructLayout(LayoutKind.Explicit, Size=64)] struct Info {
   [FieldOffset(0)] public int Version;
   [FieldOffset(8)] public long Bytes;
 }
 [DllImport("virtdisk.dll")]
 static extern int GetVirtualDiskInformation(SafeFileHandle h,ref int len,ref Info info,IntPtr used);
 public static void Test(string path) {
   var opt=new Params{Version=2,Size=67108864,Id=Guid.NewGuid()};
   var type=new Storage{Device=3,Vendor=new Guid("EC984AEC-A0F9-47E9-901F-71415A66345B")};
   SafeFileHandle h;
   int err=CreateVirtualDisk(ref type,path,0,IntPtr.Zero,0,0,ref opt,IntPtr.Zero,out h);
   if(err!=0) throw new Exception("Create fixture "+err);
   h.Dispose();
   using(var pin=Pin(path)){
     string id=Id(pin);
     ${action === "expand" ? "Expand(path,134217728);" : "Compact(path);"}
     using(var check=Open(path)){
       var size=new Info{Version=1};
       int len=64;
       int rc=GetVirtualDiskInformation(check,ref len,ref size,IntPtr.Zero);
       if(rc!=0 || size.Bytes!=${action === "expand" ? 134217728 : 67108864}) throw new Exception("Unexpected virtual size "+size.Bytes+" code "+rc);
     }
     if(Id(pin)!=id) throw new Exception("changed");
   }
 }
}
`;
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';Add-Type -TypeDefinition ([Console]::In.ReadToEnd());[AmoVolume]::Test($env:AMO_TEST_VHDX)"], {
      input: source, windowsHide: true, env: { ...process.env, AMO_TEST_VHDX: file },
    });
    expect(statSync(file).size).toBeGreaterThan(0);
  } finally { removeTempDir(root); }
});
