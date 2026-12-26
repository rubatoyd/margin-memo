# 설치된 한글로 문서를 PDF로 내보낸다. 원본이 아닌 임시 복사본을 연다.
# 한글은 숨겨 띄워도 쓰던 창의 입력을 빼앗으므로, 화면과 분리된 데스크톱에서 띄운다.
param([Parameter(Mandatory)][string]$In, [Parameter(Mandatory)][string]$Out, [string]$Log)
$ErrorActionPreference = 'Stop'
$In = [IO.Path]::GetFullPath($In); $Out = [IO.Path]::GetFullPath($Out)   # 한글은 / 가 든 경로에서 멈춘다

function Test-BoldOnly {
    Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices;
public static class Face {
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr h);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr h);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr h, IntPtr o);
  [DllImport("gdi32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateFontW(int h,int w,int e,int o,int weight,uint i,uint u,uint s,uint cs,uint op,uint cp,uint q,uint pf,string face);
  [DllImport("gdi32.dll")] static extern uint GetFontData(IntPtr h, uint t, uint o, byte[] b, uint n);
  // 보통체를 달라고 했을 때 굵은체 파일을 받으면 참
  public static bool Bold(string face, string file) {
    file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Fonts), file);
    if (!File.Exists(file)) return false;
    IntPtr dc = CreateCompatibleDC(IntPtr.Zero), f = CreateFontW(-100,0,0,0,400,0,0,0,1,0,0,0,0,face), was = SelectObject(dc, f);
    uint n = GetFontData(dc, 0, 0, null, 0);
    SelectObject(dc, was); DeleteObject(f); DeleteDC(dc);
    return n == new FileInfo(file).Length;
  }
}
'@
    [Face]::Bold('HCR Batang', 'HANBatangB.TTF') -or [Face]::Bold('HCR Dotum', 'HANDotumB.TTF')
}

function Set-BoldMark([string]$File) {
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::Open($File, 'Update')
    try {
        $entry = $zip.GetEntry('Contents/header.xml')
        $r = New-Object IO.StreamReader($entry.Open(), [Text.Encoding]::UTF8); $xml = $r.ReadToEnd(); $r.Close()
        $xml = [regex]::Replace($xml, '(?s)<hh:charPr\b.*?</hh:charPr>', {
            param($m)
            $bold = [int]$m.Value.Contains('<hh:bold')
            [regex]::Replace($m.Value, '(?<=^<hh:charPr\b[^>]*\btextColor=")(#[0-9A-Fa-f]{4})([0-9A-Fa-f]{2})(?=")', {
                param($c)
                $c.Groups[1].Value + (([Convert]::ToInt32($c.Groups[2].Value, 16) -band 254) -bor $bold).ToString('X2')
            }.GetNewClosure())
        })
        $s = $entry.Open(); $s.SetLength(0)
        $b = (New-Object Text.UTF8Encoding($false)).GetBytes($xml); $s.Write($b, 0, $b.Length); $s.Close()
    } finally { $zip.Dispose() }
}

if ($Log) {
    $code = 0; $hwp = $null
    try {
        try { $hwp = New-Object -ComObject HWPFrame.HwpObject } catch { [IO.File]::WriteAllText($Log, 'NOAPP'); exit 3 }
        try { [void]$hwp.RegisterModule('FilePathCheckDLL', 'FilePathCheckerModule') } catch {}
        try { [void]$hwp.SetMessageBoxMode(0x00224121) } catch {}   # 물음 상자를 취소·아니요로 닫는다
        if (-not $hwp.Open($In, '', 'suspendpassword:true;forceopen:true;versionwarning:false')) { throw 'Hancom Hwp could not open the file.' }
        # 이 PC의 Windows가 함초롬 보통체를 굵은체로 내주면 한글도 둘을 한 글꼴로 내보낸다.
        # 임시 복사본의 굵은 글씨에 표시(파랑 값이 홀수)를 해 두고 splitBold가 PDF에서 되돌린다.
        if (Test-BoldOnly) {
            try {
                $copy = "$Out.hwpx"
                if ($In -match '\.hwpx$') { [IO.File]::Copy($In, $copy, $true) } elseif (-not $hwp.SaveAs($copy, 'HWPX', '')) { throw 'copy' }
                [void]$hwp.Clear(1)   # 저장한 파일을 놓게 한다
                Set-BoldMark $copy
                if (-not $hwp.Open($copy, '', 'suspendpassword:true;forceopen:true;versionwarning:false')) { throw 'open' }
                [IO.File]::WriteAllText("$Out.marked", '')
            } catch {
                [void]$hwp.Clear(1)
                if (-not $hwp.Open($In, '', 'suspendpassword:true;forceopen:true;versionwarning:false')) { throw 'Hancom Hwp could not open the file.' }
            }
        }
        if (-not $hwp.SaveAs($Out, 'PDF', '')) { throw 'Hancom Hwp could not export the file.' }
        [IO.File]::WriteAllText($Log, 'OK')
    }
    catch { [IO.File]::WriteAllText($Log, 'ERR ' + $_.Exception.Message); $code = 1 }
    finally { if ($hwp) { try { [void]$hwp.Clear(1); [void]$hwp.Quit() } catch {} } }
    exit $code
}

[Console]::OutputEncoding = [Text.Encoding]::UTF8
if (-not (Test-Path 'Registry::HKEY_CLASSES_ROOT\HWPFrame.HwpObject')) { 'NOAPP'; exit 3 }
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Desk {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string r, desktop, title; public int x,y,xs,ys,xc,yc,fill,flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr p, t; public int pid, tid; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateDesktopW(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr d, Each f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int p);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string a, string c, IntPtr p, IntPtr t, bool i, uint f, IntPtr e, string d, ref SI s, out PI o);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint c);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  // 새 데스크톱에서 실행하고, 끝나면 그 데스크톱에 남은 프로세스 번호를 돌려준다. 시간이 넘으면 -1이 앞에 온다.
  public static int[] Run(string cmd, uint ms) {
    string name = "margin_memo_" + System.Diagnostics.Process.GetCurrentProcess().Id;
    IntPtr d = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (d == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    try {
      var s = new SI(); s.cb = Marshal.SizeOf(typeof(SI)); s.desktop = "WinSta0\\" + name; PI p;
      if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref s, out p)) throw new System.ComponentModel.Win32Exception();
      var left = new List<int>();
      if (WaitForSingleObject(p.p, ms) != 0) { TerminateProcess(p.p, 1); left.Add(-1); }
      CloseHandle(p.p); CloseHandle(p.t);
      EnumDesktopWindows(d, (h, l) => { int id; GetWindowThreadProcessId(h, out id); if (!left.Contains(id)) left.Add(id); return true; }, IntPtr.Zero);
      return left.ToArray();
    } finally { CloseDesktop(d); }
  }
}
'@
$log = "$Out.log"
$left = [Desk]::Run("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$PSCommandPath`" -In `"$In`" -Out `"$Out`" -Log `"$log`"", 70000)
# 이 데스크톱은 이 실행 전용이다. 사용자가 띄운 한글은 여기 없다.
foreach ($id in $left) {
    $p = if ($id -gt 0) { Get-Process -Id $id -ErrorAction SilentlyContinue }
    if ($p -and $p.ProcessName -match '^(Hwp|HwpApi|HimTrayIcon)$' -and -not $p.WaitForExit(3000)) { try { $p.Kill() } catch {} }
}
$text = if (Test-Path $log) { [IO.File]::ReadAllText($log) } else { '' }
if ($left -contains -1 -and $text -ne 'OK') { 'TIMEOUT'; exit 4 }
$text
if ($text -eq 'OK') { exit 0 } elseif ($text -eq 'NOAPP') { exit 3 } else { exit 1 }
