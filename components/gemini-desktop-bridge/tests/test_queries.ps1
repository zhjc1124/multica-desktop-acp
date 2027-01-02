# Exercise the real matching functions against synthetic UI Automation nodes.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$types = [System.Windows.Automation.ControlType]
$path = Join-Path $PSScriptRoot '../plugins/gemini-desktop-bridge/desktop.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
if ($errors) { throw $errors[0] }
$functions = @('Get-NodeProps', 'Get-DescendantCount', 'Get-LatestQuery', 'Normalize-Query', 'Clean-QueryPatternText', 'Query-Matches', 'Conversation-Url',
               'Find-Named', 'Find-AllNamed', 'Get-Confirmation', 'Find-CancelResponseConfirm', 'Get-Login', 'Get-LoginPending', 'Wait-AuthSettled', 'Get-Busy', 'Get-JobView',
               'Get-FinalBody', 'Detach-JobView', 'Stop-JobView', 'Read-BridgeRequest', 'Get-WindowSummary',
               'Test-MessageElement', 'Get-LatestBodyIndex', 'Save-SendCheckpoint', 'Try-GetPattern', 'Test-ToggleOn', 'Get-Value', 'Is-Blank')
$functions += @('Get-FolderNames', 'Find-FolderRemoveButtons', 'Test-FolderAttached',
                'Test-TaskModeOn', 'Get-FolderAttachDiagnostics', 'Find-RecentFolderMenuItem')
$functions += @('Get-ElementChildren', 'Get-ElementValue', 'Get-ElementFontWeight', 'Get-ElementHeadingLevel',
                'Clean-InlineMarkdown', 'Wrap-InlineCode', 'Format-InlineNode', 'Format-CodeBlock', 'Format-Table',
                'Format-List', 'Convert-BodyToMarkdown', 'Get-Response')
$script:folderRemoveNames = @('移除附加的文件夹', '移除', 'Remove attached folder', 'Remove folder', 'Remove')
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $statement.Name -in $functions) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}
# Script-level default that the extracted poll budget reads (set at the top of desktop.ps1).
$script:jobViewTimeoutSeconds = 6

function New-TestNode($type, $class, $name, $children = @()) {
    $node = [pscustomobject]@{ Current = @{ControlType=$type; ClassName=$class; Name=$name; IsEnabled=$true}; Children=$children }
    $node | Add-Member -MemberType ScriptMethod -Name FindAll -Value { return $this.Children }
    return $node
}

$prefix = '长文本 sample ' * 18
$prompt = $prefix + "`r`n`r`nCase A + β"
$label = New-TestNode $types::Text 'screen-reader-user-query-label' ('你说 ' + $prefix.Substring(0, 99) + '…')
$bubble = New-TestNode $types::Group 'user-query-bubble-with-background luminous-collapsed' '' @(
    $label
    New-TestNode $types::Text '' $prefix.Trim()
    New-TestNode $types::Text '' 'Case A + β'
    New-TestNode $types::Button '' '展开'
)
$query = @($bubble, $label)
if (!(Query-Matches $query $prompt)) { throw 'Collapsed multiline prompt was lost.' }
if (Query-Matches $query ($prefix + 'Case B + β')) { throw 'Common prefix matched a different suffix.' }
if (Query-Matches $query ($prefix + 'case A + β')) { throw 'Case-sensitive content was ignored.' }
if (Query-Matches @($label) $prompt) { throw 'Incomplete preview was accepted.' }
$short = New-TestNode $types::Text 'screen-reader-user-query-label' 'You said: next'
if (!(Query-Matches @($short) 'next')) { throw 'Short label fallback failed.' }
if (Query-Matches @($bubble, $label, $short) $prompt) { throw 'Earlier turn matched a later reply.' }
if ((Conversation-Url 'https://gemini.google.com/u/1/app/abc_42?x=1') -cne 'https://gemini.google.com/u/1/app/abc_42') {
    throw 'The account-specific conversation URL was lost.'
}
if (Conversation-Url 'https://example.org/app/abc_42') { throw 'Unexpected conversation host.' }

$copy = New-TestNode $types::Button '' 'Copy'
$old = New-TestNode $types::Group '' ''
$old.Current.AutomationId = 'model-response-message-content-1'
$next = New-TestNode $types::Group '' '' @($copy)
$next.Current.AutomationId = 'model-response-message-content-2'
$turns = @($bubble, $label, $old, $copy, $short)
if (Get-FinalBody $turns) { throw 'A previous answer leaked into a new turn.' }
if (Get-FinalBody ($turns + @($next, $copy))) { throw 'Code block copy control counted as completion.' }
if ((Get-FinalBody ($turns + @($next, $copy, $copy))) -ne $next) { throw 'Latest answer was lost.' }
if (Get-Busy @((New-TestNode $types::Text '' 'Stop response'))) { throw 'Answer text mistaken for stop control.' }
foreach ($phrase in @('Task is running', 'Gemini 正在输入', 'Signing in...', 'Delegate tasks to Gemini')) {
    $printed = New-TestNode $types::Text '' $phrase
    $reply = New-TestNode $types::Group '' '' @($printed)
    $reply.Current.AutomationId = 'model-response-message-content-test'
    $tree = @($short, $reply, $printed, $copy)
    if ((Get-Busy $tree) -or (Get-LoginPending $tree) -or (Get-Confirmation $tree)) {
        throw "Assistant text was treated as bridge state: $phrase"
    }
    $question = New-TestNode $types::Group 'query-content' '' @($printed)
    $tree = @($question, $printed)
    if ((Get-Busy $tree) -or (Get-LoginPending $tree) -or (Get-Confirmation $tree)) {
        throw "User question was treated as bridge state: $phrase"
    }
}
if (!(Get-Busy @((New-TestNode $types::Text '' 'Task is running')))) { throw 'Real busy indicator ignored.' }
if (!(Get-Confirmation @((New-TestNode $types::Button '' 'Allow once')))) { throw 'Permission control ignored.' }
if (!(Get-LoginPending @((New-TestNode $types::Text '' 'Signing in...')))) { throw 'Sign-in notice ignored.' }
if ((Get-LatestBodyIndex $turns) -ne -1) { throw 'Old body counted as progress.' }
$folderPath = 'C:\work\演示'
if (@(Get-FolderNames $folderPath) -join '|' -cne '演示') { throw 'The selected folder name did not match the Gemini chip.' }
if (!(Test-FolderAttached @((New-TestNode $types::Button '' '演示'), (New-TestNode $types::Button '' '移除')) $folderPath)) {
    throw 'Gemini folder attachment was not recognized.'
}
if (!(Test-FolderAttached @((New-TestNode $types::Button 'folder-chip has-selection' '演示'), (New-TestNode $types::Button 'clear-folder-button' '移除附加的文件夹')) $folderPath)) {
    throw 'Gemini 1.29.3 folder attachment was not recognized.'
}
if (Test-FolderAttached @((New-TestNode $types::Button '' '演示')) $folderPath) {
    throw 'A folder name without Gemini remove control was treated as attached.'
}
$json = '{"action":"submit","mode":"chat","prompt":"2026-07-13T04:02:03Z"}'
$request = Read-BridgeRequest $json
if ($request.prompt -isnot [string] -or $request.prompt -cne '2026-07-13T04:02:03Z') { throw 'ISO timestamp silently changed.' }
if ((Detach-JobView 'test').status -ne 'detached') { throw 'Local detach failed.' }

# Test structured UIA-to-Markdown extraction before mock overrides.
function New-RichNode($type, $class, $name, $children = @(), $extra = @{}) {
    $current = @{ ControlType = $type; ClassName = $class; Name = $name; IsEnabled = $true; AutomationId = '' }
    foreach ($k in $extra.Keys) { $current[$k] = $extra[$k] }
    $node = [pscustomobject]@{ Current = $current; Children = $children }
    $node | Add-Member -MemberType ScriptMethod -Name FindAll -Value { return $this.Children }
    return $node
}

# 1. Exact "今天是什么日子？" structure with bold spans, citation chips, and mid-sentence superscript.
$sup = New-RichNode $types::Group '' '' @((New-RichNode $types::Text 'superscript' '')) @{ FontWeight = 370 }
$cite = { param($src) New-RichNode $types::Group 'ng-star-inserted' '' @((New-RichNode $types::Button 'button multiple-button ng-star-inserted' "查看来自`"$src`"的引用内容的来源详情。")) }
$todayBody = New-RichNode $types::Group 'markdown' '' @(
    (New-RichNode $types::Group '' '' @(
        (New-RichNode $types::Text '' '今天是' @() @{ FontWeight = 400 })
        (New-RichNode $types::Text '' '2026年12月27日，星期日' @() @{ FontWeight = 700 })
        (New-RichNode $types::Text '' '。' @() @{ FontWeight = 400 })
        $sup
        (New-RichNode $types::Text '' '   ' @() @{ FontWeight = 400 })
        (& $cite 'wannianlipro.com')
    ) @{ AutomationId = 'p-1' })
    (New-RichNode $types::List '' '' @(
        (New-RichNode $types::ListItem '' '农历：丙午年（马年）冬月十九（十一月十九）   通勝萬年曆' @(
            (New-RichNode $types::Group '' '' @(
                (New-RichNode $types::Text '' '农历' @() @{ FontWeight = 700 })
                (New-RichNode $types::Text '' '：丙午年（马年）冬月十九（十一月十九）' @() @{ FontWeight = 400 })
                $sup
                (New-RichNode $types::Text '' '   ' @() @{ FontWeight = 400 })
                (& $cite '通勝萬年曆')
            ))
        ))
        (New-RichNode $types::ListItem '' '节气：冬至第6天，距离小寒还有9天   日历网' @(
            (New-RichNode $types::Group '' '' @(
                (New-RichNode $types::Text '' '节气' @() @{ FontWeight = 700 })
                (New-RichNode $types::Text '' '：冬至第6天，距离小寒还有9天' @() @{ FontWeight = 400 })
                $sup
                (New-RichNode $types::Text '' '   ' @() @{ FontWeight = 400 })
                (& $cite '日历网')
            ))
        ))
        (New-RichNode $types::ListItem '' '假期：今天是普通的星期日，紧接着香港的圣诞节假期（12月25日、26日）之后，本身没有其他额外的公众假期。   GovHK' @(
            (New-RichNode $types::Group '' '' @(
                (New-RichNode $types::Text '' '假期' @() @{ FontWeight = 700 })
                (New-RichNode $types::Text '' '：今天是普通的星期日，紧接着香港的圣诞节假期（12月25日、26日）之后' @() @{ FontWeight = 400 })
                (New-RichNode $types::Text '' '，' @() @{ FontWeight = 400 })
                $sup
                (New-RichNode $types::Text '' '本身没有其他额外的公众假期。' @() @{ FontWeight = 400 })
                (New-RichNode $types::Text '' '   ' @() @{ FontWeight = 400 })
                (& $cite 'GovHK')
            ))
        ))
    ))
    (New-RichNode $types::Group '' '' @(
        (New-RichNode $types::Text '' '另外，现在距离2027年元旦还有5天。' @() @{ FontWeight = 400 })
    ))
) @{ AutomationId = 'model-response-message-content-today' }
$todayMd = Get-Response (@($short, $todayBody) + $todayBody.Children + @($copy))
$expectedToday = @(
    '今天是**2026年12月27日，星期日**。'
    ''
    '- **农历**：丙午年（马年）冬月十九（十一月十九）'
    '- **节气**：冬至第6天，距离小寒还有9天'
    '- **假期**：今天是普通的星期日，紧接着香港的圣诞节假期（12月25日、26日）之后，本身没有其他额外的公众假期。'
    ''
    '另外，现在距离2027年元旦还有5天。'
) -join "`n"
if ($todayMd -cne $expectedToday) {
    throw "Today Markdown mismatch.`nGot:`n$todayMd`nExpected:`n$expectedToday"
}
if ($todayMd -match '\uFFFC|wannianlipro|GovHK') {
    throw "Citation artifact leaked into Markdown: $todayMd"
}

# 2. Ordered list + nested list preserve numbering and indentation.
$nestedList = New-RichNode $types::List '' '' @(
    (New-RichNode $types::ListItem '' '子项 A' @((New-RichNode $types::Text '' '子项 A')))
)
$orderedList = New-RichNode $types::List '' '' @(
    (New-RichNode $types::ListItem '' '1. 第一步' @((New-RichNode $types::Text '' '第一步'), $nestedList))
    (New-RichNode $types::ListItem '' '2. 第二步' @((New-RichNode $types::Text '' '第二步')))
)
$orderedMd = Convert-BodyToMarkdown (New-RichNode $types::Group 'markdown' '' @($orderedList)) $null
$expectedOrdered = "1. 第一步`n  - 子项 A`n2. 第二步"
if ($orderedMd -cne $expectedOrdered) {
    throw "Ordered/nested list mismatch.`nGot:`n$orderedMd"
}

# 3. Real hyperlink with URL renders [label](https://...).
$linkBody = New-RichNode $types::Group 'markdown' '' @(
    (New-RichNode $types::Group '' '' @(
        (New-RichNode $types::Text '' '参考 ')
        (New-RichNode $types::Hyperlink '' '官方文档' @((New-RichNode $types::Text '' '官方文档')) @{ Value = 'https://example.com/docs' })
        (New-RichNode $types::Text '' '。')
    ))
)
$linkMd = Convert-BodyToMarkdown $linkBody $null
if ($linkMd -cne '参考 [官方文档](https://example.com/docs)。') {
    throw "Hyperlink Markdown mismatch: $linkMd"
}

# 4. Heading, code block (stripping copy button), and table.
$richComplex = New-RichNode $types::Group 'markdown' '' @(
    (New-RichNode $types::Group '' '' @((New-RichNode $types::Text '' '小节')) @{ HeadingLevel = 2 })
    (New-RichNode $types::Group 'code-block' '' @(
        (New-RichNode $types::Group 'code-block-decoration' '' @(
            (New-RichNode $types::Text '' 'Python')
            (New-RichNode $types::Button '' '复制代码')
        ))
        (New-RichNode $types::Group 'code-container' '' @(
            (New-RichNode $types::Text '' "print('hi')")
        ))
    ))
    (New-RichNode $types::Table '' '' @(
        (New-RichNode $types::Header '' '' @(
            (New-RichNode $types::HeaderItem '' 'A' @((New-RichNode $types::Text '' 'A')))
            (New-RichNode $types::HeaderItem '' 'B' @((New-RichNode $types::Text '' 'B')))
        ))
        (New-RichNode $types::DataItem '' '' @(
            (New-RichNode $types::DataItem '' '1' @((New-RichNode $types::Text '' '1')))
            (New-RichNode $types::DataItem '' '2|3' @((New-RichNode $types::Text '' '2|3')))
        ))
    ))
)
$complexMd = Convert-BodyToMarkdown $richComplex $null
$fence = '```'
$expectedComplex = @(
    '## 小节'
    ''
    "${fence}python`nprint('hi')`n${fence}"
    ''
    "| A | B |`n| --- | --- |`n| 1 | 2\|3 |"
) -join "`n"
if ($complexMd -cne $expectedComplex) {
    throw "Complex Markdown mismatch.`nGot:`n$complexMd`nExpected:`n$expectedComplex"
}

# 5. Live Gemini Desktop structures: inline code Text(loc='代码', name='') with child Text,
#    double-wrapped table-block-component, DataItem cells with inline code/bold, and blockquotes.
$inlineCodeNode = { param($text, $loc = '代码') New-RichNode $types::Text '' '' @((New-RichNode $types::Text '' $text)) @{ LocalizedControlType = $loc } }
$geminiRichBody = New-RichNode $types::Group 'markdown' '' @(
    (New-RichNode $types::Text '' '4.1 阶段 1a：kvcache.py' @(
        (New-RichNode $types::Text '' '4.1 阶段 1a：' @() @{ FontWeight = 700 })
        (& $inlineCodeNode 'kvcache.py')
    ) @{ HeadingLevel = 3; LocalizedControlType = '标题' })
    (New-RichNode $types::Group '' '' @(
        (New-RichNode $types::Text '' '任务 ')
        (& $inlineCodeNode '01a2c4e5')
        (New-RichNode $types::Text '' ' 使用 ')
        (& $inlineCodeNode 'a`b' 'code')
    ))
    (New-RichNode $types::List '' '' @(
        (New-RichNode $types::ListItem '' '身份：GeminiApp-Neon' @(
            (New-RichNode $types::Group '' '' @(
                (New-RichNode $types::Text '' '身份' @() @{ FontWeight = 700 })
                (New-RichNode $types::Text '' '：')
                (& $inlineCodeNode 'GeminiApp-Neon')
            ))
        ))
    ))
    (New-RichNode $types::Group 'table-block-component' '' @(
        (New-RichNode $types::Group 'table-content md-content' '' @(
            (New-RichNode $types::Table '' '' @(
                (New-RichNode $types::DataItem '' '' @(
                    (New-RichNode $types::DataItem '' '里程碑' @((New-RichNode $types::Text '' '里程碑' @() @{ FontWeight = 700 })))
                    (New-RichNode $types::DataItem '' '交付物' @((New-RichNode $types::Text '' '交付物' @() @{ FontWeight = 700 })))
                ))
                (New-RichNode $types::DataItem '' '' @(
                    (New-RichNode $types::DataItem '' 'M1' @((New-RichNode $types::Text '' 'M1' @() @{ FontWeight = 700 })))
                    (New-RichNode $types::DataItem '' 'rise.kvcache SDK' @(
                        (& $inlineCodeNode 'rise.kvcache')
                        (New-RichNode $types::Text '' ' SDK')
                    ))
                ))
            ))
        ))
        (New-RichNode $types::Group 'overflow-menu-button' '' @((New-RichNode $types::Button '' '更多选项')))
    ))
    (New-RichNode $types::Group '' '' @(
        (New-RichNode $types::Group '' '' @(
            (New-RichNode $types::Text '' '建议' @() @{ FontWeight = 700 })
            (New-RichNode $types::Text '' '：优先打通 ')
            (& $inlineCodeNode 'D2D')
        ))
    ) @{ LocalizedControlType = '引用标记' })
)
$geminiRichMd = Convert-BodyToMarkdown $geminiRichBody $null
$bt = '`'
$bt2 = '``'
$expectedGeminiRich = @(
    "### 4.1 阶段 1a：${bt}kvcache.py${bt}"
    "任务 ${bt}01a2c4e5${bt} 使用 ${bt2}a${bt}b${bt2}"
    "- **身份**：${bt}GeminiApp-Neon${bt}"
    "| 里程碑 | 交付物 |`n| --- | --- |`n| **M1** | ${bt}rise.kvcache${bt} SDK |"
    "> **建议**：优先打通 ${bt}D2D${bt}"
) -join "`n`n"
if ($geminiRichMd -cne $expectedGeminiRich) {
    throw "Live Gemini UIA structure Markdown mismatch.`nGot:`n$geminiRichMd`nExpected:`n$expectedGeminiRich"
}

# During navigation the first snapshot can be empty, or show the same text under another ID.
$script:reads = 0
$url = 'https://gemini.google.com/app/test'
function Get-Nodes {
    $script:reads++
    if ($script:reads -gt 1) { return $query }
}
function Get-Conversation($nodes) {
    if ($script:reads -lt 3) { return @{conversation='https://gemini.google.com/app/other'} }
    return @{conversation=$url}
}
function Find-Composer($nodes) { return $null }
function Get-Response($nodes) {
    if ($script:reads -lt 3) { throw 'Read a response from the wrong conversation.' }
    return ''
}
$view = Get-JobView $prompt 'chat' $url
if ($view.status -ne 'running' -or $view.conversation -cne $url -or $script:reads -ne 3) {
    throw 'Navigation retry failed.'
}

function Get-Nodes { return $query + @($old, $copy, (New-TestNode $types::Button '' 'Stop response')) }
function Get-Response { throw 'Read a partial response while Gemini was still generating.' }
if ((Get-JobView $prompt 'chat' $url).status -ne 'running') { throw 'Premature completion.' }

$jobId = 'gd-' + [guid]::NewGuid().ToString('N')
$RequestFile = Join-Path ([IO.Path]::GetTempPath()) 'synthetic-request.json'
$checkpoint = Join-Path ([IO.Path]::GetTempPath()) "send-$jobId.json"
try {
    Save-SendCheckpoint $jobId $url
    if ((Get-Content -LiteralPath $checkpoint -Raw | ConvertFrom-Json).previous -cne $url) {
        throw 'Previous conversation was lost.'
    }
    $duplicate = $false
    try { Save-SendCheckpoint $jobId 'another' } catch { $duplicate = $true }
    if (!$duplicate) { throw 'A repeated send replaced the first checkpoint.' }
} finally {
    if (Test-Path -LiteralPath $checkpoint) { Remove-Item -LiteralPath $checkpoint }
}

function Get-JobView { return @{status='running';conversation=$url} }
function Get-Conversation { return @{conversation='https://gemini.google.com/app/other'} }
function Invoke-Control { throw 'Stop invoked on an unrelated conversation.' }
if ((Stop-JobView $prompt 'chat' '').status -ne 'unavailable') { throw 'Stopped an unbound conversation.' }
if ((Stop-JobView $prompt 'chat' $url).status -ne 'unavailable') { throw 'Unsafe cancellation.' }

# Verify Get-NodeProps and Test-MessageElement descendant count caching.
$script:findAllCalls = 0
$container = [pscustomobject]@{
    Current = @{ ControlType = $types::Group; ClassName = ''; Name = ''; IsEnabled = $true; AutomationId = 'model-response-message-content-cache' }
    Children = @((New-TestNode $types::Text '' 'c1'), (New-TestNode $types::Text '' 'c2'))
}
$container | Add-Member -MemberType ScriptMethod -Name FindAll -Value {
    $script:findAllCalls++
    return $this.Children
}
if ((Get-NodeProps $container).AutomationId -cne 'model-response-message-content-cache') {
    throw 'Get-NodeProps did not return Current for synthetic nodes.'
}
$cacheNodes = @($container, $container.Children[0], $container.Children[1])
$countCache = @{}
if (!(Test-MessageElement $cacheNodes 1 $countCache)) { throw 'Cached Test-MessageElement missed child 1.' }
if (!(Test-MessageElement $cacheNodes 2 $countCache)) { throw 'Cached Test-MessageElement missed child 2.' }
if ($script:findAllCalls -ne 1) {
    throw "Test-MessageElement recomputed descendant count instead of using cache (calls=$script:findAllCalls)."
}

# Verify Task-mode detection, diagnostics, and safe recent-folder menu matching.
function New-ToggleButton([string]$name, $state) {
    $btn = New-TestNode $types::Button '' $name
    $toggle = [pscustomobject]@{ Current = @{ ToggleState = $state } }
    $fallback = {
        param($pattern)
        return $toggle
    }
    $btn | Add-Member -MemberType ScriptMethod -Name GetCurrentPattern -Value $fallback.GetNewClosure()
    $btn | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($pattern, [ref]$resolved)
        $resolved.Value = $toggle
        return $true
    }.GetNewClosure()
    return $btn
}
$taskOnBtn = New-ToggleButton '任务' ([System.Windows.Automation.ToggleState]::On)
$taskOffBtn = New-ToggleButton '任务' ([System.Windows.Automation.ToggleState]::Off)
if ((Test-TaskModeOn @($taskOnBtn)) -ne $true) { throw 'Test-TaskModeOn did not detect On state.' }
if ((Test-TaskModeOn @($taskOffBtn)) -ne $false) { throw 'Test-TaskModeOn did not detect Off state.' }
if ($null -ne (Test-TaskModeOn @((New-TestNode $types::Button '' '对话')))) { throw 'Test-TaskModeOn should return null when missing.' }

$diagOff = Get-FolderAttachDiagnostics @($taskOffBtn) 'C:\work\demo'
if ($diagOff -cne 'taskToggle=Off hasFolderBtn=False hasChip=False removeCount=0') {
    throw "Unexpected Off diagnostics: $diagOff"
}
$diagOn = Get-FolderAttachDiagnostics @($taskOnBtn, (New-TestNode $types::Button '' '文件夹'), (New-TestNode $types::Button '' 'demo'), (New-TestNode $types::Button '' '移除')) 'C:\work\demo'
if ($diagOn -cne 'taskToggle=On hasFolderBtn=True hasChip=True removeCount=1') {
    throw "Unexpected On diagnostics: $diagOn"
}

$fullMenuItem = New-TestNode $types::MenuItem '' 'C:\work\demo'
$baseMenuItem = New-TestNode $types::MenuItem '' 'demo'
$baseMenuItemDup = New-TestNode $types::Button '' 'demo'
$addItem = New-TestNode $types::Button '' '添加新文件夹'
if ((Find-RecentFolderMenuItem @($addItem, $fullMenuItem) 'C:\work\demo' $false) -ne $fullMenuItem) {
    throw 'Find-RecentFolderMenuItem did not match exact full path.'
}
if ($null -ne (Find-RecentFolderMenuItem @($addItem, $baseMenuItem) 'C:\work\demo' $false)) {
    throw 'Find-RecentFolderMenuItem must not match basename when allowBasename is false.'
}
if ((Find-RecentFolderMenuItem @($addItem, $baseMenuItem) 'C:\work\demo' $true) -ne $baseMenuItem) {
    throw 'Find-RecentFolderMenuItem did not match unique basename when allowBasename is true.'
}
if ($null -ne (Find-RecentFolderMenuItem @($addItem, $baseMenuItem, $baseMenuItemDup) 'C:\work\demo' $true)) {
    throw 'Find-RecentFolderMenuItem must reject ambiguous duplicate basenames.'
}

# Verify Clean-QueryPatternText handles collapsed multiline bubbles, preview labels, and trailing expand controls.
$zhExpected = "[角色与边界]`n参考 https://example.com/repo/demo`n请详细展开"
$zhLabel = '你说 [角色与边界] 参考 https://example.com/repo/demo…'
$zhRaw = "$zhLabel`n$zhExpected`n$([char]0xFFFC)`n展开"
if ((Clean-QueryPatternText $zhRaw $zhLabel) -cne (Normalize-Query $zhExpected)) {
    throw "Collapsed Chinese TextPattern cleanup mismatch: $(Clean-QueryPatternText $zhRaw $zhLabel)"
}

$enExpected = "Review https://example.com/docs`nList all risks."
$enLabel = 'You said Review https://example.com/docs…'
$enRaw = "$enLabel`n$enExpected`n$([char]0xFFFC)`nShow more"
if ((Clean-QueryPatternText $enRaw $enLabel) -cne (Normalize-Query $enExpected)) {
    throw "Collapsed English TextPattern cleanup mismatch: $(Clean-QueryPatternText $enRaw $enLabel)"
}

$inlineExpand = "请详细展开"
if ((Clean-QueryPatternText $inlineExpand '') -cne '请详细展开') {
    throw 'Clean-QueryPatternText must not strip inline trailing 展开 prose.'
}

$zhLeadExpected = "你说过要保留这句"
$zhLeadLabel = "你说 你说过要保留这句"
$zhLeadRaw = "$zhLeadLabel`n$zhLeadExpected"
if ((Clean-QueryPatternText $zhLeadRaw $zhLeadLabel) -cne $zhLeadExpected) {
    throw "Clean-QueryPatternText altered prompt beginning with 你说: $(Clean-QueryPatternText $zhLeadRaw $zhLeadLabel)"
}

# Regression: uncached AutomationElement.Cached returns an empty struct without throwing in pwsh 7.
$rootProps = Get-NodeProps ([System.Windows.Automation.AutomationElement]::RootElement)
if ($null -eq $rootProps.ControlType) {
    throw 'Get-NodeProps failed to fall back to Current on an uncached AutomationElement.'
}

# Regression: Wait-AuthSettled waits out transient cold-start login buttons and hydration.
$inputNames = @('为 Gemini 输入提示', 'Enter a prompt for Gemini', 'Enter prompt for Gemini', 'Ask Gemini')
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $statement.Name -eq 'Find-Composer') {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}
$loginBtn = New-TestNode $types::Button '' '登录'
$composerNode = New-TestNode $types::Edit 'ql-editor' ''
$script:refreshCalls = 0
$script:authPollIdx = 0
$script:authSnapshots = @()
function Refresh-GeminiWindow { $script:refreshCalls++ }
function Get-Nodes {
    $snap = $script:authSnapshots[$script:authPollIdx]
    $script:authPollIdx++
    return $snap
}

# a. Transient login during cold start (without -RequireComposer).
$script:refreshCalls = 0
$script:authPollIdx = 0
$script:authSnapshots = @(@($loginBtn), @(), @($composerNode))
$res = @(Wait-AuthSettled @($loginBtn) -MaxAttempts 5 -SleepMs 1)
if ($script:authPollIdx -ne 3 -or $script:refreshCalls -ne 3 -or (Get-Login $res) -or !(Find-Composer $res)) {
    throw "Wait-AuthSettled failed transient login recovery (polls=$script:authPollIdx refreshes=$script:refreshCalls)."
}

# b. Persistent login (genuinely signed out).
$script:refreshCalls = 0
$script:authPollIdx = 0
$script:authSnapshots = @(@($loginBtn), @($loginBtn), @($loginBtn))
$res = @(Wait-AuthSettled @($loginBtn) -MaxAttempts 3 -SleepMs 1)
if ($script:authPollIdx -ne 3 -or $script:refreshCalls -ne 3 -or !(Get-Login $res)) {
    throw "Wait-AuthSettled failed persistent login check (polls=$script:authPollIdx refreshes=$script:refreshCalls)."
}

# c. Hot path without -RequireComposer (no login, no composer).
$script:refreshCalls = 0
$script:authPollIdx = 0
$script:authSnapshots = @()
$res = @(Wait-AuthSettled @((New-TestNode $types::Text '' 'Usage limits')) -MaxAttempts 3 -SleepMs 1)
if ($script:authPollIdx -ne 0 -or $script:refreshCalls -ne 0) {
    throw "Wait-AuthSettled should not poll on hot path without -RequireComposer (polls=$script:authPollIdx refreshes=$script:refreshCalls)."
}

# d. -RequireComposer waits for hydration even when no login button is shown.
$script:refreshCalls = 0
$script:authPollIdx = 0
$script:authSnapshots = @(@($composerNode))
$res = @(Wait-AuthSettled @() -MaxAttempts 3 -SleepMs 1 -RequireComposer)
if ($script:authPollIdx -ne 1 -or $script:refreshCalls -ne 1 -or !(Find-Composer $res)) {
    throw "Wait-AuthSettled failed -RequireComposer hydration check (polls=$script:authPollIdx refreshes=$script:refreshCalls)."
}

# Invoke-Control fallback: a Material button that exposes only ExpandCollapse
# (the Usage page "Done" control in Gemini 1.29.3) must still be actionable.
# The real function is re-extracted here because Stop-JobView above replaces it with a stub.
$script:isolatedChecks = 0
Add-Type -TypeDefinition @'
using System;
public static class GeminiNative {
    public static void AssertIsolated() { }
}
'@
$realInvoke = $ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq 'Invoke-Control' }
. ([scriptblock]::Create($realInvoke.Extent.Text))

function New-PatternNode($patterns, [bool]$enabled = $true) {
    $node = [pscustomobject]@{ Current = @{IsEnabled=$enabled}; Calls = [System.Collections.Generic.List[string]]::new() }
    $node | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($pattern, [ref]$resolved)
        $key = $pattern.ProgrammaticName
        $hit = $this.Patterns[$key]
        if ($null -eq $hit) { $resolved.Value = $null; return $false }
        $resolved.Value = $hit; return $true
    }
    $node | Add-Member -MemberType NoteProperty -Name Patterns -Value $patterns -Force
    return $node
}
function New-InvokePattern($node) {
    $p = [pscustomobject]@{}; $p | Add-Member -MemberType ScriptMethod -Name Invoke -Value { $this.Node.Calls.Add('Invoke') } -PassThru | Add-Member -MemberType NoteProperty -Name Node -Value $node -PassThru | Out-Null
    return $p
}
function New-ExpandPattern($node, $state) {
    $p = [pscustomobject]@{ Current = @{ExpandCollapseState=$state} }
    $p | Add-Member -MemberType ScriptMethod -Name Expand -Value { $this.Node.Calls.Add('Expand') }
    $p | Add-Member -MemberType ScriptMethod -Name Collapse -Value { $this.Node.Calls.Add('Collapse') }
    $p | Add-Member -MemberType NoteProperty -Name Node -Value $node
    return $p
}
$invokeKey = [System.Windows.Automation.InvokePattern]::Pattern.ProgrammaticName
$expandKey = [System.Windows.Automation.ExpandCollapsePattern]::Pattern.ProgrammaticName

$invokeOnly = New-PatternNode @{ $invokeKey = $null }
$invokeOnly.Patterns[$invokeKey] = New-InvokePattern $invokeOnly
Invoke-Control $invokeOnly
if ($invokeOnly.Calls.Count -ne 1 -or $invokeOnly.Calls[0] -ne 'Invoke') { throw 'InvokeControl stopped preferring the Invoke pattern.' }

# Pre-fix behaviour reproduced: ExpandCollapse-only + Expanded => Collapse, not an error.
$doneButton = New-PatternNode @{ $expandKey = $null }
$doneButton.Patterns[$expandKey] = New-ExpandPattern $doneButton ([System.Windows.Automation.ExpandCollapseState]::Expanded)
Invoke-Control $doneButton
if ($doneButton.Calls.Count -ne 1 -or $doneButton.Calls[0] -ne 'Collapse') { throw 'An ExpandCollapse-only expanded control was not collapsed.' }

$collapsed = New-PatternNode @{ $expandKey = $null }
$collapsed.Patterns[$expandKey] = New-ExpandPattern $collapsed ([System.Windows.Automation.ExpandCollapseState]::Collapsed)
Invoke-Control $collapsed
if ($collapsed.Calls.Count -ne 1 -or $collapsed.Calls[0] -ne 'Expand') { throw 'An ExpandCollapse-only collapsed control was not expanded.' }

# Neither pattern: still a hard error naming the Invoke pattern.
$bare = New-PatternNode @{}
$rejected = $false
try { Invoke-Control $bare } catch { $rejected = $_.Exception.Message -like '*Invoke pattern*' }
if (!$rejected) { throw 'A control with no actionable pattern was accepted.' }

# Disabled control: rejected before any pattern access.
$disabled = New-PatternNode @{ $invokeKey = $null } $false
$disabled.Patterns[$invokeKey] = New-InvokePattern $disabled
$unavailable = $false
try { Invoke-Control $disabled } catch { $unavailable = $_.Exception.Message -like '*unavailable*' }
if (!$unavailable -or $disabled.Calls.Count -ne 0) { throw 'A disabled control was invoked.' }

# Window inventory summary: pure node-list accounting for the read-only probe.
# A Document node exposes its URL through the Value pattern, like the real tree.
function New-ValueDocument([string]$url) {
    $node = New-TestNode $types::Document '' ''
    $valuePattern = [pscustomobject]@{ Current = @{ Value = $url } }
    $node | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($pattern, [ref]$resolved)
        $resolved.Value = $valuePattern
        return $true
    }.GetNewClosure()
    return $node
}
$conversationUrl = 'https://gemini.google.com/app/ab12cd34ef90'
$composer = New-TestNode $types::Edit '' 'Ask Gemini'
$summary = Get-WindowSummary @((New-ValueDocument $conversationUrl), $composer)
if ($summary.node_count -ne 2 -or $summary.conversation_documents -ne 1 -or $summary.has_input_control -ne $true) {
    throw 'A conversation document and a named composer were not counted.'
}
if (@($summary.conversation_refs).Count -ne 1 -or $summary.conversation_refs[0] -cne $conversationUrl) {
    throw 'The conversation reference was lost.'
}
if ($summary.busy) { throw 'An idle window was reported busy.' }
$foreign = Get-WindowSummary @((New-ValueDocument 'https://example.org/app/ab12cd34ef90'))
if ($foreign.conversation_documents -ne 0 -or $foreign.has_input_control) {
    throw 'A Document node with another URL was counted as a conversation.'
}
$plain = Get-WindowSummary @((New-TestNode $types::Text '' 'hello'))
if ($plain.node_count -ne 1 -or $plain.conversation_documents -ne 0 -or $plain.has_input_control) {
    throw 'Nodes without a conversation or composer gave a positive summary.'
}
$qlEditor = New-TestNode $types::Edit 'ql-editor' ''
$stopButton = New-TestNode $types::Button '' 'Stop response'
$active = Get-WindowSummary @($qlEditor, $stopButton)
if (!$active.has_input_control -or !$active.busy) {
    throw 'A ql-editor composer or a stop button was not recognized.'
}
$empty = Get-WindowSummary @()
if ($empty.node_count -ne 0 -or $empty.conversation_documents -ne 0 -or $empty.has_input_control -or $empty.busy) {
    throw 'An empty tree gave a positive summary.'
}

# Parallel turns in one window: while another conversation is generating, the
# worker switches back to a job's own conversation, retries a failed switch once,
# and never resends into a saved conversation until that target is ready.
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $statement.Name -in @('Get-JobView', 'Get-Conversation', 'Find-ConversationLink', 'Open-SavedConversation', 'Get-ReuseBlocker', 'Get-QueryCount', 'Submit-Prompt')) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}
function Start-Sleep { param($Seconds, $Milliseconds) [Threading.Thread]::Sleep(1) }
$script:jobViewTimeoutSeconds = 6
function New-ComposerNode([string]$className = 'ql-editor ql-blank', [string]$value = '') {
    $node = New-TestNode $types::Edit $className ''
    $valuePattern = [pscustomobject]@{ Current = @{ Value = $value } }
    $node | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($pattern, [ref]$resolved)
        $resolved.Value = $valuePattern; return $true
    }.GetNewClosure()
    return $node
}
function New-LinkNode([string]$url) {
    $node = New-TestNode $types::Hyperlink '' ''
    $valuePattern = [pscustomobject]@{ Current = @{ Value = $url } }
    $node | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($pattern, [ref]$resolved)
        $resolved.Value = $valuePattern; return $true
    }.GetNewClosure()
    return $node
}
function New-SidebarButton([string]$name) {
    $node = New-TestNode $types::Button '' $name
    $state = [pscustomobject]@{ Current = @{ ExpandCollapseState = [System.Windows.Automation.ExpandCollapseState]::Collapsed } }
    $state | Add-Member -MemberType ScriptMethod -Name Expand -Value { $script:sidebarActions.Add('Expand') }
    $state | Add-Member -MemberType ScriptMethod -Name Collapse -Value { $script:sidebarActions.Add('Collapse') }
    $node | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($pattern, [ref]$resolved)
        $resolved.Value = $state; return $true
    }.GetNewClosure()
    return $node
}
$ownUrl = 'https://gemini.google.com/app/own'
$otherUrl = 'https://gemini.google.com/app/other'
$stopButton = New-TestNode $types::Button '' 'Stop response'

# a. Reuse conditions are judged on the target conversation only.
$ownIdle = @((New-ValueDocument $ownUrl), (New-ComposerNode)) + $query
if ((Get-ReuseBlocker $ownIdle $ownUrl '') -cne '') { throw 'A ready conversation was reported blocked.' }
if ((Get-ReuseBlocker @((New-ValueDocument $otherUrl), (New-ComposerNode)) $ownUrl '') -notlike '*address*') {
    throw 'A different visible conversation was accepted for reuse.'
}
if ((Get-ReuseBlocker ($ownIdle + @($stopButton)) $ownUrl '') -notlike '*still generating*') {
    throw 'A generating target conversation was accepted for reuse.'
}
if ((Get-ReuseBlocker @((New-ValueDocument $ownUrl), (New-ComposerNode 'ql-editor' 'draft')) $ownUrl '') -notlike '*draft*') {
    throw 'An unsent draft in the target conversation was ignored.'
}
if ((Get-ReuseBlocker ($ownIdle + @((New-TestNode $types::Button '' 'Allow once'))) $ownUrl '') -notlike '*confirmation card*') {
    throw 'A pending confirmation card in the target conversation was ignored.'
}
if ((Get-ReuseBlocker $ownIdle $ownUrl 'C:\work\demo') -notlike '*folder*') {
    throw 'A missing folder attachment was ignored.'
}

# b. Open-SavedConversation switches while the visible conversation generates,
#    but not past a draft or a confirmation card.
$script:invoked = [System.Collections.Generic.List[object]]::new()
$script:sidebarActions = [System.Collections.Generic.List[string]]::new()
function Invoke-Control($control) { $script:invoked.Add($control) }
$sidebarLink = New-LinkNode $ownUrl
$openButton = New-SidebarButton 'Open sidebar'
$generatingOther = @((New-ValueDocument $otherUrl), (New-ComposerNode), $stopButton)
$script:afterExpand = $generatingOther + @($sidebarLink)
function Get-Nodes { return $script:afterExpand }
if (!(Open-SavedConversation @($openButton) $ownUrl)) { throw 'Sidebar switch was refused while another conversation generated.' }
if ($script:invoked.Count -ne 1 -or $script:invoked[0] -ne $sidebarLink -or 'Expand' -notin $script:sidebarActions) {
    throw 'The saved conversation link was not opened from the sidebar.'
}
$script:invoked.Clear()
$script:afterExpand = @((New-ValueDocument $otherUrl), (New-ComposerNode 'ql-editor' 'draft'), $stopButton, $sidebarLink)
if (Open-SavedConversation @($openButton) $ownUrl) { throw 'A draft was abandoned by the sidebar switch.' }
$script:afterExpand = $generatingOther + @($sidebarLink, (New-TestNode $types::Button '' 'Allow once'))
if (Open-SavedConversation @($openButton) $ownUrl) { throw 'A confirmation card was abandoned by the sidebar switch.' }
if ($script:invoked.Count -ne 0) { throw 'A blocked sidebar switch still clicked a link.' }

# c. Get-JobView switches back to the job's conversation while another one generates.
$script:navigations = 0
$script:navigated = $false
function Open-SavedConversation($nodes, [string]$url) { $script:navigations++; $script:navigated = $true; return $true }
function Get-Nodes { if ($script:navigated) { return $ownIdle } else { return $generatingOther } }
function Get-Response { return '' }
$view = Get-JobView $prompt 'task' $ownUrl $generatingOther
if ($view.status -ne 'running' -or $view.conversation -cne $ownUrl -or $script:navigations -ne 1) {
    throw "Polling did not switch back to its own conversation while another one generated (navigations=$script:navigations)."
}

# d. A failed switch is retried once and then succeeds.
$script:navigations = 0
$script:navigated = $false
function Open-SavedConversation($nodes, [string]$url) {
    $script:navigations++
    if ($script:navigations -lt 2) { return $false }
    $script:navigated = $true
    return $true
}
$view = Get-JobView $prompt 'task' $ownUrl $generatingOther
if ($view.status -ne 'running' -or $view.conversation -cne $ownUrl -or $script:navigations -ne 2) {
    throw "A failed switch was not retried exactly once (navigations=$script:navigations)."
}

# e. Two failed switches retain tracking once the poll budget runs out.
$script:jobViewTimeoutSeconds = 0.6
$script:navigations = 0
$script:navigated = $false
function Open-SavedConversation($nodes, [string]$url) { $script:navigations++; return $false }
$view = Get-JobView $prompt 'task' $ownUrl $generatingOther
$script:jobViewTimeoutSeconds = 6
$switchMessage = "The job's conversation could not be opened yet. Tracking is retained. Poll the same job ID."
if ($view.status -ne 'unavailable' -or $view.reason -ne 'conversation_switch_failed' -or
    $view.message -cne $switchMessage -or $script:navigations -ne 2) {
    throw "A failed switch did not retain tracking ($($view | ConvertTo-Json -Compress); navigations=$script:navigations)."
}

# f. Submit-Prompt keeps the prompt instead of starting a new conversation when
#    the saved conversation is still generating after the switch.
$script:navigations = 0
function Open-SavedConversation($nodes, [string]$url) { $script:navigations++; return $true }
function Wait-AuthSettled($nodes, $maxAttempts = 20, $sleepMs = 500, [switch]$RequireComposer) { return $nodes }
function Find-ModelSelector($nodes) { return $null }
$targetBusy = @((New-ValueDocument $ownUrl), (New-ComposerNode), $stopButton)
function Get-Nodes { return $targetBusy }
$result = Submit-Prompt $prompt 'task' '' '' $ownUrl '' $generatingOther
if ($result.status -ne 'unavailable' -or $result.reason -ne 'conversation_unavailable' -or $result.message -notlike '*still generating*') {
    throw "A busy saved conversation did not report why the prompt was withheld ($($result | ConvertTo-Json -Compress))."
}
if ($script:navigations -ne 1) { throw "The saved conversation was not opened before judging reuse (navigations=$script:navigations)." }

# g. Once the target conversation is ready the prompt continues down the reuse path.
function Get-Nodes { return $ownIdle }
$reachedComposer = $false
try {
    [void](Submit-Prompt $prompt 'task' '' '' $ownUrl '' $generatingOther)
} catch {
    $reachedComposer = $_.Exception.Message -like 'Could not write prompt into Gemini composer*'
    if (!$reachedComposer) { throw "Unexpected reuse-path failure: $($_.Exception.Message)" }
}
if (!$reachedComposer) { throw 'A ready saved conversation did not reach the composer on the reuse path.' }

# h. An unbound job keeps the original release behavior when its prompt is not visible.
$script:jobViewTimeoutSeconds = 0
$script:navigations = 0
$unboundView = Get-JobView $prompt 'task' '' $generatingOther
if ($unboundView.status -ne 'detached' -or $unboundView.reason -ne 'session_changed' -or $script:navigations -ne 0) {
    throw "An unbound job changed its release behavior ($($unboundView | ConvertTo-Json -Compress))."
}

# i. A matching address with mismatched content is not mislabeled as a failed switch.
$ownWithoutQuery = @((New-ValueDocument $ownUrl), (New-ComposerNode))
$mismatchView = Get-JobView $prompt 'task' $ownUrl $ownWithoutQuery
$script:jobViewTimeoutSeconds = 6
if ($mismatchView.status -ne 'detached' -or $mismatchView.reason -ne 'session_changed' -or $script:navigations -ne 0) {
    throw "Content mismatch in the job's own conversation was misclassified ($($mismatchView | ConvertTo-Json -Compress))."
}

# j. Sign-in failures remain unavailable without a conversation-switch reason.
$loginView = Get-JobView $prompt 'task' $ownUrl @($loginBtn)
if ($loginView.status -ne 'unavailable' -or $loginView.ContainsKey('reason') -or
    $loginView.message -cne 'Gemini sign-in is unavailable. Tracking is retained.') {
    throw "Sign-in failure was conflated with a conversation switch ($($loginView | ConvertTo-Json -Compress))."
}

# k. Stop converts a failed switch to the original terminal result without clicking Stop.
function Get-JobView { return @{status='unavailable'; reason='conversation_switch_failed'; message=$switchMessage} }
$script:invoked.Clear()
$stopView = Stop-JobView $prompt 'task' $ownUrl
$sessionChangedMessage = 'The previous Gemini conversation could not be verified after retrying. Local tracking was released. The original request may still execute in Gemini.'
if ($stopView.status -ne 'detached' -or $stopView.reason -ne 'session_changed' -or
    $stopView.message -cne $sessionChangedMessage -or $script:invoked.Count -ne 0) {
    throw "Stop did not preserve its original release behavior ($($stopView | ConvertTo-Json -Compress); clicks=$($script:invoked.Count))."
}

# l. Confirmation cards belong only to the conversation in which they are visible.
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $statement.Name -eq 'Get-JobView') {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}
$script:navigations = 0
function Open-SavedConversation($nodes, [string]$url) { $script:navigations++; return $true }
$cardNode = New-TestNode $types::Button '' 'Allow once'
$otherWithCard = @((New-ValueDocument $otherUrl), (New-ComposerNode), $cardNode)
$otherCardMessage = 'Gemini is awaiting confirmation in another conversation. This job is still tracked. Handle the confirmation in the Gemini desktop app, then poll the same job ID.'
$cardView = Get-JobView $prompt 'task' $ownUrl $otherWithCard
if ($cardView.status -ne 'unavailable' -or $cardView.reason -ne 'confirmation_in_other_conversation' -or
    $cardView.message -cne $otherCardMessage -or $cardView.ContainsKey('conversation') -or
    $cardView.ContainsKey('answer') -or $script:navigations -ne 0) {
    throw "Another conversation's confirmation card was attributed incorrectly ($($cardView | ConvertTo-Json -Compress))."
}

$ownWithCard = @((New-ValueDocument $ownUrl), (New-ComposerNode), $cardNode)
$confirmationMessage = 'Gemini is awaiting confirmation. Review the request in the Gemini desktop app.'
$ownCardView = Get-JobView $prompt 'task' $ownUrl $ownWithCard
if ($ownCardView.status -ne 'needs_confirmation' -or $ownCardView.message -cne $confirmationMessage -or $script:navigations -ne 0) {
    throw "A job's own confirmation card was not preserved ($($ownCardView | ConvertTo-Json -Compress))."
}

$unboundCardView = Get-JobView $prompt 'task' '' $otherWithCard
if ($unboundCardView.status -ne 'needs_confirmation' -or $script:navigations -ne 0) {
    throw "An unbound job changed its confirmation behavior ($($unboundCardView | ConvertTo-Json -Compress))."
}

$unknownCardView = Get-JobView $prompt 'task' $ownUrl @((New-ComposerNode), $cardNode)
if ($unknownCardView.status -ne 'needs_confirmation' -or $script:navigations -ne 0) {
    throw "An unreadable conversation address changed confirmation ownership ($($unknownCardView | ConvertTo-Json -Compress))."
}

function Get-JobView { return @{status='unavailable'; reason='confirmation_in_other_conversation'; message=$otherCardMessage} }
$script:invoked.Clear()
$otherCardStop = Stop-JobView $prompt 'task' $ownUrl
$otherCardStopMessage = 'Stop was not clicked. Another conversation is awaiting confirmation in Gemini. Local tracking was released; the original request may still execute in Gemini.'
if ($otherCardStop.status -ne 'detached' -or $otherCardStop.reason -ne 'confirmation_in_other_conversation' -or
    $otherCardStop.message -cne $otherCardStopMessage -or $script:invoked.Count -ne 0) {
    throw "Stop did not release tracking for another conversation's card ($($otherCardStop | ConvertTo-Json -Compress); clicks=$($script:invoked.Count))."
}

function Get-JobView { return @{status='needs_confirmation'; message=$confirmationMessage} }
$script:invoked.Clear()
$ownCardStop = Stop-JobView $prompt 'task' $ownUrl
if ($ownCardStop.status -ne 'needs_confirmation' -or $ownCardStop.message -cne $confirmationMessage -or $script:invoked.Count -ne 0) {
    throw "Stop changed the job's own confirmation result ($($ownCardStop | ConvertTo-Json -Compress); clicks=$($script:invoked.Count))."
}

# m. Stop-JobView confirms Gemini's cancel-response modal dialog ("要取消生成回答吗？" -> "是，取消").
$permDialog = @((New-TestNode $types::Button '' 'Allow once'), (New-TestNode $types::Button '' '是，取消'))
if (Find-CancelResponseConfirm $permDialog) {
    throw 'Find-CancelResponseConfirm matched a permission dialog.'
}
$cancelTextInMsg = New-TestNode $types::Text '' '要取消生成回答吗？'
$cancelBtnInMsg = New-TestNode $types::Button '' '是，取消'
$msgReply = New-TestNode $types::Group '' '' @($cancelTextInMsg, $cancelBtnInMsg)
$msgReply.Current.AutomationId = 'model-response-message-content-cancel-test'
if (Find-CancelResponseConfirm @($short, $msgReply, $cancelTextInMsg, $cancelBtnInMsg)) {
    throw 'Find-CancelResponseConfirm matched chat message content.'
}

$stopBtn = New-TestNode $types::Button '' '停止回答'
$cancelDialogNodes = @(
    (New-TestNode $types::Window '' '要取消生成回答吗？'),
    (New-TestNode $types::Text '' '要取消生成回答吗？'),
    (New-TestNode $types::Button '' '不要'),
    (New-TestNode $types::Button '' '是，取消')
)
$runningNodes = @((New-ValueDocument $ownUrl), (New-ComposerNode), $query[0], $query[1], $stopBtn)
$stoppedNodes = @((New-ValueDocument $ownUrl), (New-ComposerNode), $query[0], $query[1])
$script:cancelNodeStep = 0
function Get-Nodes {
    $step = $script:cancelNodeStep
    $script:cancelNodeStep++
    if ($step -eq 0) { return $runningNodes }
    if ($step -eq 1) { return $cancelDialogNodes }
    return $stoppedNodes
}
function Get-JobView { return @{status='running'; conversation=$ownUrl} }
$script:invoked.Clear()
$modalStop = Stop-JobView $prompt 'task' $ownUrl
if ($modalStop.status -ne 'cancelled' -or $script:invoked.Count -ne 2 -or
    $script:invoked[0].Current.Name -cne '停止回答' -or
    $script:invoked[1].Current.Name -cne '是，取消') {
    throw "Stop-JobView did not confirm cancel modal ($($modalStop | ConvertTo-Json -Compress); invoked=$(@($script:invoked | ForEach-Object { $_.Current.Name }) -join ','))."
}
