# Starts a program on a hidden Windows desktop, so its windows never appear on screen, and waits until it
# closes (or -Seconds pass). Used by tools/portable-check.cjs to try the portable exe exactly as shipped.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/hidden-run.ps1 -Exe <exe> -Arguments "<args>" -Seconds 120
param([Parameter(Mandatory)][string]$Exe, [string]$Arguments = '', [int]$Seconds = 120)

Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class HiddenRun {
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr CreateDesktop(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string r, desk, title; public int x,y,w,h,cx,cy,fill,flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp, ht; public uint pid, tid; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string a, string c, IntPtr pa, IntPtr ta, bool inh, uint f, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  static IntPtr desk; static PI proc;
  public static uint Start(string cmd) {
    desk = CreateDesktop("VideoRescueHiddenRun", IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    var si = new SI(); si.cb = Marshal.SizeOf(si); si.desk = "WinSta0\\VideoRescueHiddenRun";
    if (!CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out proc)) throw new Exception("start failed " + Marshal.GetLastWin32Error());
    return proc.pid;
  }
  public static bool Exited(uint ms) { return WaitForSingleObject(proc.hp, ms) == 0; }
  public static void Close() { CloseDesktop(desk); }
}
"@

$started = [HiddenRun]::Start("`"$Exe`" $Arguments")
"started $started"
if ([HiddenRun]::Exited($Seconds * 1000)) { 'closed' } else { 'still running' }
[HiddenRun]::Close()
