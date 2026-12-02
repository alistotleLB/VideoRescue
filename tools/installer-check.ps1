# Runs an installer on a hidden Windows desktop, so no window ever appears on Ali's screen,
# saves a picture of each page, clicks through, and reports what it saw.
#   powershell -NoProfile -File tools/installer-check.ps1 -Installer <exe> -Out <folder>
# Use it with the test build ("VideoRescue Install Test", see docs/DEVELOPING.md), never the
# real installer: it really installs, and the caller removes it afterwards.
param([Parameter(Mandatory)][string]$Installer, [Parameter(Mandatory)][string]$Out)

New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System; using System.Text; using System.Drawing; using System.Drawing.Imaging;
using System.Collections.Generic; using System.Runtime.InteropServices;
public static class HiddenDesk {
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr CreateDesktop(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr d, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string r, desk, title; public int x,y,w,h,cx,cy,fill,flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp, ht; public uint pid, tid; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string a, string c, IntPtr pa, IntPtr ta, bool inh, uint f, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);

  public static IntPtr Desk; static PI proc;
  public static uint Start(string exe) {
    Desk = CreateDesktop("VideoRescueInstallCheck", IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    var si = new SI(); si.cb = Marshal.SizeOf(si); si.desk = "WinSta0\\VideoRescueInstallCheck";
    if (!CreateProcess(null, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out proc)) throw new Exception("start failed " + Marshal.GetLastWin32Error());
    return proc.pid;
  }
  public static bool Exited(uint ms) { return WaitForSingleObject(proc.hp, ms) == 0; }
  public static void Close() { CloseDesktop(Desk); }
  public static IntPtr MainWindow() {
    IntPtr found = IntPtr.Zero;
    EnumDesktopWindows(Desk, (h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (IsWindowVisible(h) && c.ToString() == "#32770") { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
  public static List<string> Texts(IntPtr win) {
    var all = new List<string>();
    EnumChildWindows(win, (h, l) => { if (IsWindowVisible(h)) { var s = new StringBuilder(512); GetWindowText(h, s, 512); if (s.Length > 0) all.Add(s.ToString()); } return true; }, IntPtr.Zero);
    return all;
  }
  public static IntPtr Child(IntPtr win, string text) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(win, (h, l) => { var s = new StringBuilder(512); GetWindowText(h, s, 512); if (s.ToString() == text) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
  public static void Click(IntPtr win, int id) { PostMessage(GetDlgItem(win, id), 0x00F5, IntPtr.Zero, IntPtr.Zero); }
  [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr d);
  // Pictures must be taken from a thread on the hidden desktop, or Windows returns black.
  public static string Shot(IntPtr win, string file) {
    string err = null;
    var t = new System.Threading.Thread(() => {
      try {
        if (!SetThreadDesktop(Desk)) { err = "SetThreadDesktop failed"; return; }
        RECT r; GetWindowRect(win, out r);
        using (var bmp = new Bitmap(r.R - r.L, r.B - r.T)) {
          using (var g = Graphics.FromImage(bmp)) { var dc = g.GetHdc(); PrintWindow(win, dc, 2); g.ReleaseHdc(dc); }
          bmp.Save(file, ImageFormat.Png);
        }
      } catch (Exception e) { err = e.Message; }
    });
    t.Start(); t.Join();
    return err;
  }
}
"@

function Wait-For([scriptblock]$cond, [int]$ms = 30000) {
  $end = (Get-Date).AddMilliseconds($ms)
  while ((Get-Date) -lt $end) { $v = & $cond; if ($v) { return $v }; Start-Sleep -Milliseconds 200 }
  throw "timed out"
}

$report = @()
[void][HiddenDesk]::Start($Installer)
try {
  $w = Wait-For { $h = [HiddenDesk]::MainWindow(); if ($h -ne [IntPtr]::Zero) { $h } }
  Start-Sleep -Milliseconds 900
  [HiddenDesk]::Shot($w, "$Out\1-welcome.png"); $report += "welcome: " + ([HiddenDesk]::Texts($w) -join ' | ')
  [HiddenDesk]::Click($w, 1)
  Start-Sleep -Milliseconds 700
  [HiddenDesk]::Shot($w, "$Out\2-installing.png"); $report += "installing: " + ([HiddenDesk]::Texts($w) -join ' | ')
  $run = Wait-For { $c = [HiddenDesk]::Child($w, 'Open VideoRescue'); if ($c -ne [IntPtr]::Zero) { $c } } 90000
  Start-Sleep -Milliseconds 900
  [HiddenDesk]::Shot($w, "$Out\3-finish.png"); $report += "finish: " + ([HiddenDesk]::Texts($w) -join ' | ')
  [void][HiddenDesk]::SendMessage($run, 0x00F1, [IntPtr]::Zero, [IntPtr]::Zero)  # untick "Open VideoRescue"
  [HiddenDesk]::Click($w, 1)
  if (-not [HiddenDesk]::Exited(15000)) { throw 'installer did not close' }
  $report += 'closed'
} finally {
  [HiddenDesk]::Close()
}
$report
