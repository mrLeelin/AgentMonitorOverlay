import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);
export class InvalidBaselineLayout extends Error {}
const result = z.strictObject({ bytes: z.number().int().nonnegative(), shared: z.number().int().nonnegative(), stamp: z.string().regex(/^[A-F0-9]{64}$/) });

// One process per tree. Copying by filename alone does not establish that ReFS shared any blocks.
// Pass paths as data, never interpolate them into PowerShell or C#.
const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
public class AmoGitBlocks {
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool GetDiskFreeSpace(string root, out uint sectors, out uint bytes, out uint free, out uint total);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] input, int length, byte[] output, int size, out int used, IntPtr overlap);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileTime(SafeFileHandle file, ref long created, IntPtr accessed, ref long written);
    static long logical, shared, cluster;
    [ThreadStatic] static byte[] buffer;
    static List<Action> jobs = new List<Action>();
    static List<byte[]> hashes = new List<byte[]>();
    static void Measure(FileStream file) {
        if (buffer == null) buffer = new byte[65536];
        long start = 0;
        while (true) {
            int used;
            bool done = DeviceIoControl(file.SafeFileHandle, 0x903d3, BitConverter.GetBytes(start), 8, buffer, buffer.Length, out used, IntPtr.Zero);
            int error = Marshal.GetLastWin32Error();
            if (!done && error == 38) return; // Resident data has no runs.
            if (!done && error != 234) throw new System.ComponentModel.Win32Exception(error);
            int count = BitConverter.ToInt32(buffer, 0);
            if (used < 16 || count <= 0 || count > (used-16)/24 || BitConverter.ToInt64(buffer,8) != start) throw new IOException();
            for (int i=16; i<16+count*24; i+=24) {
                long end = BitConverter.ToInt64(buffer,i);
                if (end <= start) throw new IOException();
                if (BitConverter.ToInt64(buffer,i+8) >= 0 && BitConverter.ToUInt32(buffer,i+16) > 1) Interlocked.Add(ref shared,(end-start)*cluster);
                start = end;
            }
            if (done) return;
        }
    }
    static void Clone(FileStream input, string path, bool measure, long created, long written) {
        using (FileStream output = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None)) {
            if (input.Length < 2048) { input.CopyTo(output,2048); output.Flush(); }
            else Duplicate(input,output,measure);
            if (!SetFileTime(output.SafeFileHandle,ref created,IntPtr.Zero,ref written)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
    }
    static void Duplicate(FileStream input, FileStream output, bool measure) {
        long size = ((input.Length+cluster-1)/cluster)*cluster;
        output.SetLength(size);
        // DUPLICATE_EXTENTS_DATA, 64-bit Windows. Each range must be smaller than 4 GiB.
        byte[] data = new byte[32];
        BitConverter.GetBytes(input.SafeFileHandle.DangerousGetHandle().ToInt64()).CopyTo(data,0);
        for (long offset=0; offset<size;) {
            long length = Math.Min(size-offset, 1L<<30);
            BitConverter.GetBytes(offset).CopyTo(data,8);
            BitConverter.GetBytes(offset).CopyTo(data,16);
            BitConverter.GetBytes(length).CopyTo(data,24);
            int used;
            if (!DeviceIoControl(output.SafeFileHandle,0x98344,data,32,null,0,out used,IntPtr.Zero)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            offset += length;
        }
        output.SetLength(input.Length);
        if (measure) Measure(output);
    }
    static void Walk(DirectoryInfo dir, string dest, string prefix, BinaryWriter manifest, bool measure) {
        if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        FileSystemInfo[] entries = dir.GetFileSystemInfos();
        Array.Sort(entries, (a,b) => String.CompareOrdinal(a.Name,b.Name));
        foreach (FileSystemInfo item in entries) {
            if ((item.Attributes & FileAttributes.ReparsePoint) != 0 || String.Equals(item.Name,".git",StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            string target = dest == null ? null : Path.Combine(dest,item.Name);
            string name = prefix + item.Name;
            manifest.Write(name);
            if (item is DirectoryInfo) {
                manifest.Write(-1L);
                if (target != null) Directory.CreateDirectory(target);
                Walk((DirectoryInfo)item, target, name+"/", manifest, measure);
            } else {
                long length = ((FileInfo)item).Length;
                manifest.Write(length);
                manifest.Write(item.LastWriteTimeUtc.Ticks);
                logical += length;
                long created = item.CreationTimeUtc.ToFileTimeUtc(), written = item.LastWriteTimeUtc.ToFileTimeUtc();
                string path = item.FullName;
                int slot = hashes.Count;
                hashes.Add(new byte[32]);
                jobs.Add(() => {
                    using (FileStream file = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read,65536)) {
                        using (var digest = new SHA256Cng()) digest.ComputeHash(file).CopyTo(hashes[slot],0);
                        if (target != null) { file.Position = 0; Clone(file,target,measure,created,written); }
                        else if (measure && length != 0) Measure(file);
                    }
                });
            }
        }
    }
    public static string Run(string source, string dest, bool measure) {
        uint sectors, bytes, free, total;
        if (IntPtr.Size != 8 || !GetDiskFreeSpace(Path.GetPathRoot(source),out sectors,out bytes,out free,out total)) throw new IOException();
        cluster = sectors*bytes;
        using (SHA256 hash = SHA256.Create())
        using (BinaryWriter manifest = new BinaryWriter(new CryptoStream(Stream.Null,hash,CryptoStreamMode.Write))) {
            try { Walk(new DirectoryInfo(source),String.IsNullOrEmpty(dest) ? null : dest,"",manifest,measure); }
            catch (InvalidDataException) { return "invalid-layout"; }
            Parallel.ForEach(jobs, new ParallelOptions { MaxDegreeOfParallelism = 6 }, job => job());
            foreach (byte[] digest in hashes) manifest.Write(digest);
            manifest.Close();
            return String.Format("{{\"bytes\":{0},\"shared\":{1},\"stamp\":\"{2}\"}}",logical,shared,BitConverter.ToString(hash.Hash).Replace("-",""));
        }
    }
}
'@
[AmoGitBlocks]::Run($env:AMO_CLONE_SOURCE,$env:AMO_CLONE_DEST,$env:AMO_CLONE_MEASURE -eq '1')
`;

export async function refsBlocks(source: string, dest?: string, measure = false) {
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 600_000, encoding: "utf8",
    env: { ...process.env, AMO_CLONE_SOURCE: source, AMO_CLONE_DEST: dest ?? "", AMO_CLONE_MEASURE: measure ? "1" : "0" },
  });
  if (stdout.trim() === "invalid-layout") throw new InvalidBaselineLayout();
  return result.parse(JSON.parse(stdout));
}
