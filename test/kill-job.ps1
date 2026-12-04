# Test harness (Windows): runs a command inside a new job object with KILL_ON_JOB_CLOSE, as a host that
# ends a background command does. Killing this PowerShell process closes the job and ends every process in it.
# Usage: powershell -File kill-job.ps1 <exe> [args...]
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class KillOnCloseJob {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attrs, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64: 144 bytes, LimitFlags at offset 16.
  public static void JoinSelf() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject: " + Marshal.GetLastWin32Error());
    IntPtr info = Marshal.AllocHGlobal(144);
    for (int i = 0; i < 144; i++) Marshal.WriteByte(info, i, 0);
    Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, info, 144)) throw new Exception("SetInformationJobObject: " + Marshal.GetLastWin32Error());
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Exception("AssignProcessToJobObject: " + Marshal.GetLastWin32Error());
  }
}
'@
[KillOnCloseJob]::JoinSelf()
[Console]::Out.WriteLine('in-job')
& $args[0] $args[1..($args.Length - 1)]
exit $LASTEXITCODE
