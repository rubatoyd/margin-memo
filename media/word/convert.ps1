# 설치된 Word로 문서를 PDF로 내보낸다. 원본이 아닌 임시 복사본을 읽기 전용으로 연다.
param([Parameter(Mandatory)][string]$In, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);'
$word = $null; $doc = $null; $code = 0; [uint32]$id = 0
try {
    try { $word = New-Object -ComObject Word.Application }
    catch { [Console]::Out.WriteLine('NOWORD'); exit 3 }
    $word.Visible = $false
    $word.DisplayAlerts = 0
    $word.AutomationSecurity = 3      # 매크로를 실행하지 않는다
    # 암호를 미리 넘겨, 암호가 걸린 문서에서 대화상자가 뜨지 않고 오류로 끝나게 한다
    $doc = $word.Documents.Open($In, $false, $true, $false, 'x')
    # 멈추었을 때 이 Word만 끝낼 수 있도록 프로세스 번호를 알린다
    try { [void][W.U]::GetWindowThreadProcessId([IntPtr]$doc.ActiveWindow.Hwnd, [ref]$id) } catch {}
    [Console]::Out.WriteLine("PID $id")
    # 17=PDF, 0=인쇄 품질, 0=전체, 0=본문만, 1=제목으로 책갈피
    $doc.ExportAsFixedFormat($Out, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1)
    [Console]::Out.WriteLine('OK')
}
catch { [Console]::Out.WriteLine('ERR ' + $_.Exception.Message); $code = 1 }
finally {
    if ($doc) { try { $doc.Close([ref]0) } catch {}; [void][Runtime.InteropServices.Marshal]::ReleaseComObject($doc) }
    if ($word) {
        # 변환하는 사이 사용자가 연 문서가 이 Word에 들어왔으면 끄지 않고 사용자에게 넘긴다
        $shared = $true
        try { $shared = $word.Documents.Count -gt 0 } catch {}
        try {
            if ($shared) { $word.DisplayAlerts = -1; $word.AutomationSecurity = 2; $word.Visible = $true }
            else { $word.Quit([ref]0) }
        } catch {}
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($word)
    }
    $doc = $null; $word = $null
    [GC]::Collect(); [GC]::WaitForPendingFinalizers()
    # 종료 요청 뒤에도 남아 있으면 이 스크립트가 띄운 Word만 끝낸다
    if ($id -and -not $shared) {
        $p = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -eq 'WINWORD' -and -not $p.WaitForExit(8000) -and $p.MainWindowHandle -eq 0) { [Console]::Out.WriteLine('KILLED'); $p.Kill() }
    }
}
exit $code
