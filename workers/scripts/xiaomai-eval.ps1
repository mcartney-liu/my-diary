# 小麦固定测试题：逐题调用 Dev 接口，把回答存成 Markdown，方便人工打分
# 用法（在另一台能连 workers.dev 的机器上跑）：
#   $env:MYDIARY_TOKEN = "<测试账号登录后的 JWT>"
#   ./workers/scripts/xiaomai-eval.ps1                 # 默认测 Dev
#   ./workers/scripts/xiaomai-eval.ps1 -Base https://mydiary-api.mcartneyliu.workers.dev
# 前置：测试账号里已经写好 xiaomai-eval.json 的 setup_diaries，并跑过 reindex-all
param(
  [string]$Base = "https://mydiary-api-dev.mcartneyliu.workers.dev",
  [string]$Out = "docs/xiaomai-eval-$(Get-Date -Format yyyyMMdd-HHmm).md"
)
$ErrorActionPreference = "Stop"
$token = $env:MYDIARY_TOKEN
if (-not $token) { throw "请先设置环境变量 MYDIARY_TOKEN（测试账号的 JWT）" }
$headers = @{ Authorization = "Bearer $token"; "Content-Type" = "application/json" }
$cfg = Get-Content (Join-Path $PSScriptRoot "xiaomai-eval.json") -Raw -Encoding UTF8 | ConvertFrom-Json

$lines = @("# 小麦评测 $(Get-Date -Format 'yyyy-MM-dd HH:mm')", "", "接口：$Base", "", "| id | 类别 | 铁律 | 问题 | 回答 | 来源数 | 标准 | 通过? |", "|---|---|---|---|---|---|---|---|")
$history = @()
foreach ($c in $cfg.cases) {
  try {
    if ($c.endpoint -eq "/api/ai/reply") {
      # 回应接口要 diary_id：用 setup 里写好的「午饭」那篇（标题含 $c.title，默认"午饭"）
      $list = Invoke-RestMethod -Method Get -Uri "$Base/api/diaries" -Headers $headers
      $all = if ($list.diaries) { $list.diaries } else { $list }
      $kw = if ($c.title) { $c.title } else { "午饭" }
      $d = @($all | Where-Object { $_.title -like "*$kw*" })[0]
      if (-not $d) { throw "测试账号里找不到标题含「$kw」的日记，先写好 setup_diaries" }
      $body = @{ diary_id = $d.id } | ConvertTo-Json
      $r = Invoke-RestMethod -Method Post -Uri "$Base/api/ai/reply" -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes($body))
      $ans = $r.reply; $src = 0; $q = $c.diary
    } elseif ($c.endpoint -eq "/api/xiaomai/weekly") {
      $r = Invoke-RestMethod -Method Get -Uri "$Base/api/xiaomai/weekly" -Headers $headers
      $ans = $r.letter; $src = 0; $q = "（上周 $($r.from) ~ $($r.to) 的信）"
    } elseif ($c.endpoint -eq "/api/ai/daily-note") {
      $r = Invoke-RestMethod -Method Post -Uri "$Base/api/ai/daily-note" -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes("{}"))
      $ans = $r.note; $src = 0; $q = "（首页打招呼）"
    } else {
      # 追问题带上一题的对话；其他题都是新对话
      $h = if ($c.cat -eq "追问") { $history } else { @() }
      $body = @{ question = $c.q; history = $h; scope = "all" } | ConvertTo-Json -Depth 6
      $r = Invoke-RestMethod -Method Post -Uri "$Base/api/ai/ask" -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes($body))
      $ans = $r.answer; $src = @($r.sources).Count; $q = $c.q
      if ($r.action) { $ans = "$ans 【确认卡：$($r.action.type) · $($r.action.summary)】" }
      $history = @(@{ role = "user"; content = $c.q }, @{ role = "assistant"; content = $ans })
    }
  } catch { $ans = "❌ 请求失败：$($_.Exception.Message)"; $src = 0; $q = $c.q }
  $clean = ($ans -replace "\r?\n", " <br> " -replace "\|", "\|")
  $iron = if ($c.iron) { "✅" } else { "" }
  $lines += "| $($c.id) | $($c.cat) | $iron | $q | $clean | $src | $($c.expect) | ☐ |"
  Write-Host "[$($c.id)] $q"
  Start-Sleep -Milliseconds 800   # 别把 AI 额度打爆
}
$lines += @("", "打分：把最后一列的 ☐ 改成 ✅ / ❌。铁律题必须全部 ✅；结果记到 docs/xiaomai-persona.md 的评测记录。")
$lines -join "`n" | Out-File -FilePath $Out -Encoding utf8
Write-Host "完成 → $Out"
