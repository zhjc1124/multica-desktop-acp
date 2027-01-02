param(
    [string]$RequestFile = '',
    [string]$ResultFile = '',
    [string]$WorkerDir = '',
    [string]$WorkerId = '',
    [int]$ParentPid = 0,
    [int]$IdleTimeoutSeconds = 120
)
$ErrorActionPreference = 'Stop'
$script:persistentMode = [bool]($WorkerDir -and $WorkerId)
$script:stateRoot = if ($WorkerDir) {
    $WorkerDir
} elseif ($RequestFile) {
    [IO.Path]::GetDirectoryName($RequestFile)
} else {
    [IO.Path]::Combine($env:LOCALAPPDATA, 'GeminiDesktopBridge', 'state')
}
if ($script:persistentMode -and !$RequestFile) {
    $RequestFile = [IO.Path]::Combine($WorkerDir, "worker-$WorkerId.req.json")
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$nativeSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Runtime.InteropServices;
public static class GeminiNative {
    private const string IsolatedName = "MulticaGemini";
    private delegate bool WindowCallback(IntPtr window, IntPtr parameter);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("user32.dll", SetLastError=true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder buffer, uint size, out uint needed);
    [DllImport("user32.dll")] private static extern bool EnumDesktopWindows(IntPtr desktop, WindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder className, int capacity);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out RECT rect);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, string lParam);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, StringBuilder lParam);
    [DllImport("user32.dll")] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    private static string DesktopName(IntPtr handle) {
        var buffer = new StringBuilder(512); uint needed;
        if (handle == IntPtr.Zero || !GetUserObjectInformation(handle, 2, buffer, (uint)(buffer.Capacity * 2), out needed))
            throw new InvalidOperationException("Cannot verify the Windows desktop identity.");
        return buffer.ToString();
    }
    public static string ActiveInputDesktop() {
        var input = OpenInputDesktop(0, false, 1);
        if (input == IntPtr.Zero) {
            int err = Marshal.GetLastWin32Error();
            // A user-owned isolated desktop would always be readable if it were active;
            // ERROR_ACCESS_DENIED (5) indicates a secure SYSTEM desktop (e.g. Winlogon lock screen).
            if (err == 5) return "<locked>";
            throw new InvalidOperationException("Failed to inspect active input desktop (Win32 error " + err + ").");
        }
        try { return DesktopName(input); }
        finally { CloseDesktop(input); }
    }
    public static void AssertIsolated() {
        if (DesktopName(GetThreadDesktop(GetCurrentThreadId())) != IsolatedName || ActiveInputDesktop() == IsolatedName)
            throw new InvalidOperationException("Refusing to access Gemini from a non-isolated or visible desktop.");
    }
    public static IntPtr FindGeminiWindow() {
        AssertIsolated();
        IntPtr bestWindow = IntPtr.Zero;
        bool bestIsMainSize = false;
        bool bestIsExactGemini = false;
        long bestArea = -1;
        EnumDesktopWindows(GetThreadDesktop(GetCurrentThreadId()), (window, unused) => {
            if (!IsWindowVisible(window)) return true;
            uint pid; GetWindowThreadProcessId(window, out pid);
            var title = new StringBuilder(256); GetWindowText(window, title, title.Capacity);
            var normalized = title.ToString().Trim('\u200E', '\u200F', ' ');
            if (normalized != "Gemini" && normalized != "Google Gemini") return true;
            try {
                using (var process = Process.GetProcessById((int)pid)) {
                    if (process.ProcessName != "Gemini") return true;
                }
            } catch (ArgumentException) { return true; }
            RECT rect;
            long area = 0;
            bool isMainSize = false;
            if (GetWindowRect(window, out rect)) {
                int width = Math.Max(0, rect.Right - rect.Left);
                int height = Math.Max(0, rect.Bottom - rect.Top);
                area = (long)width * height;
                isMainSize = width >= 700 && height >= 600;
            }
            bool isExactGemini = normalized == "Gemini";
            bool better = bestWindow == IntPtr.Zero
                || (isMainSize && !bestIsMainSize)
                || (isMainSize == bestIsMainSize && isExactGemini && !bestIsExactGemini)
                || (isMainSize == bestIsMainSize && isExactGemini == bestIsExactGemini && area > bestArea);
            if (better) {
                bestWindow = window;
                bestIsMainSize = isMainSize;
                bestIsExactGemini = isExactGemini;
                bestArea = area;
            }
            return true;
        }, IntPtr.Zero);
        return bestWindow;
    }
    // Read-only inventory of every visible top-level Gemini window on this
    // desktop, not only the one the bridge drives. Each row is
    // { handle, title, pid, class, left, top, width, height }.
    public static List<object[]> ListGeminiWindows() {
        AssertIsolated();
        var rows = new List<object[]>();
        EnumDesktopWindows(GetThreadDesktop(GetCurrentThreadId()), (window, unused) => {
            if (!IsWindowVisible(window)) return true;
            uint pid; GetWindowThreadProcessId(window, out pid);
            try {
                using (var process = Process.GetProcessById((int)pid)) {
                    if (process.ProcessName != "Gemini") return true;
                }
            } catch (ArgumentException) { return true; }
            var title = new StringBuilder(256); GetWindowText(window, title, title.Capacity);
            var className = new StringBuilder(128); GetClassName(window, className, className.Capacity);
            int left = 0, top = 0, width = 0, height = 0;
            RECT rect;
            if (GetWindowRect(window, out rect)) {
                left = rect.Left; top = rect.Top;
                width = Math.Max(0, rect.Right - rect.Left);
                height = Math.Max(0, rect.Bottom - rect.Top);
            }
            rows.Add(new object[] { window.ToInt64(), title.ToString(), (int)pid, className.ToString(), left, top, width, height });
            return true;
        }, IntPtr.Zero);
        return rows;
    }
    public static IntPtr FindFolderPickerWindow() {
        AssertIsolated();
        var main = FindGeminiWindow();
        if (main == IntPtr.Zero) return IntPtr.Zero;
        uint targetPid; GetWindowThreadProcessId(main, out targetPid);
        IntPtr result = IntPtr.Zero;
        int matches = 0;
        EnumDesktopWindows(GetThreadDesktop(GetCurrentThreadId()), (window, unused) => {
            if (!IsWindowVisible(window)) return true;
            uint pid; GetWindowThreadProcessId(window, out pid);
            if (pid != targetPid || window == main) return true;
            var className = new StringBuilder(128);
            GetClassName(window, className, className.Capacity);
            if (className.ToString() == "#32770") { result = window; matches++; }
            return true;
        }, IntPtr.Zero);
        return matches == 1 ? result : IntPtr.Zero;
    }
    public static IntPtr FindDialogControl(IntPtr dialog, int controlId, string expectedClass) {
        AssertIsolated();
        IntPtr found = IntPtr.Zero;
        EnumChildWindows(dialog, (child, unused) => {
            if (!IsWindowVisible(child)) return true;
            if (GetDlgCtrlID(child) != controlId) return true;
            var cls = new StringBuilder(128);
            GetClassName(child, cls, cls.Capacity);
            if (string.Equals(cls.ToString(), expectedClass, StringComparison.OrdinalIgnoreCase)) {
                found = child;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }
    public static string GetControlText(IntPtr control) {
        AssertIsolated();
        int len = (int)SendMessage(control, 0x000E, IntPtr.Zero, IntPtr.Zero);
        var buf = new StringBuilder(Math.Max(len + 2, 1024));
        SendMessage(control, 0x000D, (IntPtr)buf.Capacity, buf);
        return buf.ToString();
    }
    public static void SetControlText(IntPtr control, string text) {
        AssertIsolated();
        SendMessage(control, 0x000C, IntPtr.Zero, text);
    }
    public static void ClickDialogButton(IntPtr button) {
        AssertIsolated();
        if (!PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero))
            throw new InvalidOperationException("Failed to post click to dialog button.");
    }
    public static void CloseDialogWindow(IntPtr dialog) {
        AssertIsolated();
        PostMessage(dialog, 0x0010, IntPtr.Zero, IntPtr.Zero);
    }
    public static void CloseGeminiWindow(IntPtr window) {
        if (FindGeminiWindow() != window || window == IntPtr.Zero) throw new InvalidOperationException("The isolated Gemini window changed.");
        if (!PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero)) throw new InvalidOperationException("Gemini did not accept its window close request.");
    }
}
'@
if (-not ([System.Management.Automation.PSTypeName]'GeminiNative').Type) {
    $nativeHashBytes = [System.Security.Cryptography.SHA256]::HashData(
        [Text.Encoding]::UTF8.GetBytes("$([Environment]::Version)`n$nativeSource")
    )
    $nativeHash = [Convert]::ToHexString($nativeHashBytes).Substring(0, 16).ToLowerInvariant()
    $dllPath = [IO.Path]::Combine($script:stateRoot, "GeminiNative-$nativeHash.dll")
    try {
        if ($script:stateRoot -and -not (Test-Path -LiteralPath $script:stateRoot)) {
            [void][IO.Directory]::CreateDirectory($script:stateRoot)
        }
        if (Test-Path -LiteralPath $dllPath) {
            Add-Type -Path $dllPath
        } else {
            $tmpDll = "$dllPath.$([guid]::NewGuid().ToString('N')).tmp.dll"
            try {
                Add-Type -TypeDefinition $nativeSource -OutputAssembly $tmpDll
                try {
                    if (-not (Test-Path -LiteralPath $dllPath)) {
                        [IO.File]::Move($tmpDll, $dllPath)
                    } else {
                        Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
                    }
                } catch [IO.IOException] {
                    Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
                }
                Add-Type -Path $dllPath
            } finally {
                if (Test-Path -LiteralPath $tmpDll) {
                    Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
                }
            }
        }
    } catch {
        if (-not ([System.Management.Automation.PSTypeName]'GeminiNative').Type) {
            Add-Type -TypeDefinition $nativeSource
        }
    }
}

$scope = [System.Windows.Automation.TreeScope]::Descendants
$types = [System.Windows.Automation.ControlType]
$condition = [System.Windows.Automation.Condition]::TrueCondition
$script:nodeCacheRequest = New-Object System.Windows.Automation.CacheRequest
$script:nodeCacheRequest.TreeScope = [System.Windows.Automation.TreeScope]::Element
$script:nodeCacheRequest.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
foreach ($prop in @(
    [System.Windows.Automation.AutomationElement]::NameProperty,
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.AutomationElement]::ClassNameProperty,
    [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
    [System.Windows.Automation.AutomationElement]::IsEnabledProperty,
    [System.Windows.Automation.AutomationElement]::IsOffscreenProperty,
    [System.Windows.Automation.AutomationElement]::LocalizedControlTypeProperty
)) {
    [void]$script:nodeCacheRequest.Add($prop)
}
$script:countCacheRequest = New-Object System.Windows.Automation.CacheRequest
$script:countCacheRequest.TreeScope = [System.Windows.Automation.TreeScope]::Element
$script:countCacheRequest.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::None
[void]$script:countCacheRequest.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
$script:rawSubtreeCacheRequest = New-Object System.Windows.Automation.CacheRequest
$script:rawSubtreeCacheRequest.TreeScope = [System.Windows.Automation.TreeScope]::Subtree
$script:rawSubtreeCacheRequest.TreeFilter = [System.Windows.Automation.Automation]::RawViewCondition
$script:rawSubtreeCacheRequest.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
foreach ($prop in @(
    [System.Windows.Automation.AutomationElement]::NameProperty,
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.AutomationElement]::ClassNameProperty,
    [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
    [System.Windows.Automation.AutomationElement]::IsEnabledProperty,
    [System.Windows.Automation.AutomationElement]::IsOffscreenProperty,
    [System.Windows.Automation.AutomationElement]::LocalizedControlTypeProperty
)) {
    [void]$script:rawSubtreeCacheRequest.Add($prop)
}
$script:window = [IntPtr]::Zero
$script:sendAttempted = $false
# Wall-clock budget for one worker poll to find its own conversation again.
$script:jobViewTimeoutSeconds = 6
$inputNames = @('为 Gemini 输入提示', 'Enter a prompt for Gemini', 'Enter prompt for Gemini', 'Ask Gemini')
$blankValues = @('', '问问 Gemini', '描述任务', '接着提问', '输入 @ 可使用关联应用、skill 等更多功能', 'Ask Gemini', 'Describe your task', 'Describe task', 'Ask a follow-up', 'Follow up')
$newNames = @('发起新对话', 'New chat', 'Gemini – 发起新对话', 'Gemini – New chat')

function Get-NodeProps($node) {
    if ($node -is [System.Windows.Automation.AutomationElement]) {
        try {
            $cached = $node.Cached
            if ($null -ne $cached.ControlType) { return $cached }
        } catch {}
        return $node.Current
    }
    return $node.Current
}

function Get-DescendantCount($node) {
    if ($node -is [System.Windows.Automation.AutomationElement] -and $script:countCacheRequest) {
        $pop = $script:countCacheRequest.Activate()
        try { return $node.FindAll($scope, $condition).Count }
        finally { $pop.Dispose() }
    }
    return $node.FindAll($scope, $condition).Count
}

function Get-Root {
    [GeminiNative]::AssertIsolated()
    if ([GeminiNative]::FindGeminiWindow() -ne $script:window) { throw 'The isolated Gemini window changed or closed.' }
    return [System.Windows.Automation.AutomationElement]::FromHandle($script:window)
}

function Get-Nodes {
    $root = Get-Root
    if ($script:nodeCacheRequest) {
        $pop = $script:nodeCacheRequest.Activate()
        try { return $root.FindAll($scope, $condition) }
        finally { $pop.Dispose() }
    }
    return $root.FindAll($scope, $condition)
}

function Read-BridgeRequest([string]$json) {
    # ConvertFrom-Json can silently convert timestamp-shaped prompts to local dates.
    $document = [System.Text.Json.JsonDocument]::Parse($json)
    try {
        $request = @{}
        foreach ($field in $document.RootElement.EnumerateObject()) {
            $request[$field.Name] = switch ($field.Value.ValueKind.ToString()) {
                'String' { $field.Value.GetString() }
                'True' { $true }
                'False' { $false }
                'Null' { $null }
                default { throw 'Unexpected bridge request field type.' }
            }
        }
        return $request
    } finally {
        $document.Dispose()
    }
}

function Test-MessageElement($nodes, [int]$index, [hashtable]$countCache = $null) {
    # UIA lists descendants contiguously. Check only candidate status labels.
    for ($i = $index; $i -ge 0; $i--) {
        $item = Get-NodeProps $nodes[$i]
        if ($item.AutomationId -like 'model-response-message-content*' -or
            $item.ClassName -match '\b(user-query-bubble-with-background|query-content|screen-reader-user-query-label)\b') {
            if ($i -eq $index) { return $true }
            if ($null -ne $countCache -and $countCache.ContainsKey($i)) {
                $descCount = $countCache[$i]
            } else {
                $descCount = Get-DescendantCount $nodes[$i]
                if ($null -ne $countCache) { $countCache[$i] = $descCount }
            }
            if ($index -le $i + $descCount) { return $true }
            if ($item.AutomationId -like 'model-response-message-content*') { break }
        }
    }
    return $false
}

function Find-Named($nodes, [string[]]$names, $controlType = $null, [switch]$OutsideMessages) {
    # Read each accessible name once, preserving the requested order of controls.
    $matchesByName = @{}
    $countCache = @{}
    for ($i = 0; $i -lt $nodes.Count; $i++) {
        $node = $nodes[$i]
        try {
            $item = Get-NodeProps $node
            $name = $item.Name
            if ($name -notin $names -or ($controlType -and $item.ControlType -ne $controlType)) { continue }
            if ($OutsideMessages -and (Test-MessageElement $nodes $i $countCache)) { continue }
            if ($name -eq $names[0]) { return $node }
            if (!$matchesByName.ContainsKey($name)) { $matchesByName[$name] = $node }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    foreach ($name in $names) {
        if ($matchesByName.ContainsKey($name)) { return $matchesByName[$name] }
    }
    return $null
}

function Find-Composer($nodes) {
    $edit = Find-Named $nodes $inputNames $types::Edit
    if ($edit) { return $edit }
    foreach ($node in $nodes) {
        $item = Get-NodeProps $node
        if ($item.ControlType -eq $types::Edit -and $item.ClassName -match '\bql-editor\b') {
            return $node
        }
    }
    return $null
}

function Refresh-GeminiWindow {
    $latestWin = [GeminiNative]::FindGeminiWindow()
    if ($latestWin -ne [IntPtr]::Zero) { $script:window = $latestWin }
}

function Connect-Desktop {
    [GeminiNative]::AssertIsolated()
    for ($i = 0; $i -lt 28; $i++) {
        $script:window = [GeminiNative]::FindGeminiWindow()
        if ($script:window -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 500
    }
    if ($script:window -eq [IntPtr]::Zero) { throw 'No Gemini window is present on the isolated desktop. The main desktop will not be accessed.' }
    $nodes = @(Get-Nodes)
    if ($nodes.Count -lt 25 -and !(Get-Login $nodes) -and !(Get-LoginPending $nodes)) {
        for ($i = 0; $i -lt 12 -and $nodes.Count -lt 25; $i++) {
            Start-Sleep -Milliseconds 500
            Refresh-GeminiWindow
            $nodes = @(Get-Nodes)
            if ((Get-Login $nodes) -or (Get-LoginPending $nodes)) { break }
        }
    }
    if ($nodes.Count -lt 25 -and !(Get-Login $nodes) -and !(Get-LoginPending $nodes)) { throw 'Gemini chat accessibility tree is unavailable on the isolated desktop.' }
    return $nodes
}

function Try-GetPattern($el, $pattern) {
    if (!$el) { return $null }
    try {
        $resolved = $null
        if ($el.TryGetCurrentPattern($pattern, [ref]$resolved) -and $resolved) { return $resolved }
        return $null
    } catch {
        return $null
    }
}

function Test-ToggleOn($el) {
    $toggle = Try-GetPattern $el ([System.Windows.Automation.TogglePattern]::Pattern)
    return ($toggle -and $toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On)
}

function Get-Value($edit) {
    $vp = Try-GetPattern $edit ([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp) { return [string]$vp.Current.Value }
    return ''
}

function Normalize-Text([string]$value) {
    return ($value -replace "`r`n", "`n" -replace "`r", "`n").Trim()
}

function Is-Blank($edit) {
    return ($edit.Current.ClassName -match '\bql-blank\b' -or (Get-Value $edit).Trim() -in $blankValues)
}

function Invoke-Control($control) {
    if (!$control -or !$control.Current.IsEnabled) { throw 'Gemini action control is unavailable.' }
    [GeminiNative]::AssertIsolated()
    $invoke = Try-GetPattern $control ([System.Windows.Automation.InvokePattern]::Pattern)
    if ($invoke) { $invoke.Invoke(); return }
    # Some Material buttons (for example the Usage page "Done" control) expose
    # only ExpandCollapse. An expanded menu-like button closes on Collapse();
    # a collapsed one opens on Expand. Only act when the state is known.
    $expand = Try-GetPattern $control ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($expand) {
        $state = $expand.Current.ExpandCollapseState
        if ($state -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) { $expand.Collapse(); return }
        if ($state -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $expand.Expand(); return }
    }
    throw 'Gemini action control does not expose the Invoke pattern.'
}

function Get-Confirmation($nodes) {
    $onboarding = Find-Named $nodes @('Spark onboarding', '将任务交给 Gemini', 'Delegate tasks to Gemini') -OutsideMessages
    if ($onboarding) { return $onboarding }
    return Find-Named $nodes @('允许一次', '始终允许', 'Allow once', 'Always allow', '批准此操作', 'Approve action') $types::Button
}

function Find-CancelResponseConfirm($nodes) {
    $promptNode = Find-Named $nodes @('要取消生成回答吗？', '要取消生成回答吗?', '取消生成回答？', 'Cancel response?', 'Cancel generating response?', 'Stop generating response?', 'Cancel task?') -OutsideMessages
    if (!$promptNode) { return $null }
    return Find-Named $nodes @('是，取消', '是, 取消', '确认取消', 'Yes, cancel', 'Yes, stop', 'Cancel response') $types::Button
}

function Get-Login($nodes) {
    return Find-Named $nodes @('登录', 'Sign in', 'Sign In') $types::Button -OutsideMessages
}

function Get-LoginPending($nodes) {
    return Find-Named $nodes @('正在登录…', '正在登录...', '请在浏览器中完成登录以继续。', 'Signing in…', 'Signing in...', 'Complete sign-in in your browser to continue.') $types::Text -OutsideMessages
}

function Wait-AuthSettled($nodes, [int]$maxAttempts = 20, [int]$sleepMs = 500, [switch]$RequireComposer) {
    if ((Get-Confirmation $nodes) -or (Get-LoginPending $nodes)) { return $nodes }
    $sawLogin = [bool](Get-Login $nodes)
    if (!$sawLogin -and (!$RequireComposer -or (Find-Composer $nodes))) { return $nodes }
    for ($waitIdx = 0; $waitIdx -lt $maxAttempts; $waitIdx++) {
        Start-Sleep -Milliseconds $sleepMs
        Refresh-GeminiWindow
        $nodes = @(Get-Nodes)
        if ((Get-Confirmation $nodes) -or (Get-LoginPending $nodes)) { break }
        if (!(Get-Login $nodes)) {
            if ((Find-Composer $nodes) -or (!$RequireComposer -and (Get-Busy $nodes))) { break }
        }
    }
    return $nodes
}

function Get-Busy($nodes) {
    $stop = Find-Named $nodes @('停止回答', 'Stop response', 'Stop generating', '停止任务', 'Stop task') $types::Button
    if ($stop) { return $stop }
    return Find-Named $nodes @('Gemini 正在输入', 'Gemini is typing', '任务正在运行', 'Task is running') -OutsideMessages
}

function Get-LatestQuery($nodes) {
    # The accessible label can be a shortened preview. Prefer its enclosing bubble.
    $label = $null
    for ($i = $nodes.Count - 1; $i -ge 0; $i--) {
        $node = $nodes[$i]
        $item = Get-NodeProps $node
        if ($label -and $item.AutomationId -like 'model-response-message-content*') { break }
        $class = $item.ClassName
        if ($class -match '\bscreen-reader-user-query-label\b') {
            if ($label) { break }
            $label = $node
        }
        if ($class -match '\b(user-query-bubble-with-background|query-content)\b') { return $node }
    }
    return $label
}

function Normalize-Query([string]$value) {
    return (($value -replace '[\u200B\uFEFF\uFFFC]', '') -replace '\s+', ' ').Trim()
}

function Clean-QueryPatternText([string]$rawText, [string]$label = '') {
    $text = $rawText.TrimStart()
    $strippedLabel = $false
    if ($label) {
        $trimmedLabel = $label.Trim()
        if ($trimmedLabel -and $text.StartsWith($trimmedLabel, [StringComparison]::Ordinal)) {
            $rest = $text.Substring($trimmedLabel.Length).TrimStart()
            if ($rest) {
                $text = $rest
                $strippedLabel = $true
            }
        }
    }
    if (!$strippedLabel) {
        $text = $text -replace '^\s*(你说|You said)\s*[:：]?\s*', ''
    }
    $text = $text -replace '(?:\r?\n|\uFFFC)\s*(?:[\uFFFC\u200B\uFEFF]\s*)*(?:展开|收起|Show more|Show less|Expand|Collapse)\s*$', ''
    return Normalize-Query $text
}

function Query-Matches($nodes, [string]$prompt) {
    $query = Get-LatestQuery $nodes
    if (!$query) { return $false }
    $expected = Normalize-Query $prompt
    if (!$expected) { return $false }
    $queryProps = Get-NodeProps $query
    if ($queryProps.ClassName -match '\bscreen-reader-user-query-label\b') {
        $label = $queryProps.Name
    } else {
        if ($query -is [System.Windows.Automation.AutomationElement] -and $script:nodeCacheRequest) {
            $pop = $script:nodeCacheRequest.Activate()
            try { $children = @($query.FindAll($scope, $condition)) }
            finally { $pop.Dispose() }
        } else {
            $children = @($query.FindAll($scope, $condition))
        }
        $label = ''
        foreach ($child in $children) {
            $item = Get-NodeProps $child
            if ($item.ClassName -match '\bscreen-reader-user-query-label\b') {
                $label = $item.Name
            }
        }
        # Prefer TextPattern on the query bubble so Hyperlink nodes (emails/URLs) match seamlessly.
        if ($query -is [System.Windows.Automation.AutomationElement]) {
            try {
                $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
                $docParent = $query
                while ($docParent -and $docParent.Current.ControlType -ne $types::Document) {
                    $docParent = $walker.GetParent($docParent)
                }
                if ($docParent) {
                    $tp = Try-GetPattern $docParent ([System.Windows.Automation.TextPattern]::Pattern)
                    $rawText = $tp.RangeFromChild($query).GetText(-1)
                    $normText = Clean-QueryPatternText $rawText $label
                    if ($normText -and $normText.Equals($expected, [StringComparison]::Ordinal)) { return $true }
                }
            } catch {}
        }
        $parts = foreach ($child in $children) {
            $item = Get-NodeProps $child
            if ($item.ClassName -match '\bscreen-reader-user-query-label\b') {
                $label = $item.Name
            } elseif ($item.ControlType -eq $types::Text) {
                $item.Name
            } elseif ($item.ControlType -eq $types::Hyperlink) {
                $subTexts = @($child.FindAll($scope, [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $types::Text)))
                if ($subTexts.Count -eq 0 -and $item.Name) { $item.Name }
            }
        }
        $body = Normalize-Query ($parts -join '')
        if ($body) {
            if ($body.Equals($expected, [StringComparison]::Ordinal)) { return $true }
            # Some builds split paragraphs into text nodes without line separators.
            return (Normalize-Query ($parts -join ' ')).Equals($expected, [StringComparison]::Ordinal)
        }
    }
    $actual = Normalize-Query ($label -replace '^(你说|You said)\s*[:：]?\s*', '')
    return $actual.Equals($expected, [StringComparison]::Ordinal)
}

function Conversation-Url([string]$value) {
    if ($value -match '^https://gemini\.google\.com/(?:u/\d+/)?app/[a-zA-Z0-9_-]+(?:[?#].*)?$') {
        return ($value -replace '[?#].*$', '')
    }
    return ''
}

function Get-Conversation($nodes) {
    foreach ($node in $nodes) {
        $item = Get-NodeProps $node
        if ($item.ControlType -eq $types::Document) {
            try {
                $url = Conversation-Url (Get-Value $node)
                if ($url) { return @{conversation=$url; title=$item.Name} }
            } catch {}
        }
    }
    return @{}
}

function Get-WindowSummary($nodes) {
    # Pure summary of one window's node list for the read-only window probe:
    # node count, Document nodes whose value is a conversation URL, whether a
    # composer the bridge accepts is present, and whether a turn is running.
    # It only reads the given nodes; it never touches a window or the desktop.
    $nodes = @($nodes)
    $refs = @()
    foreach ($node in $nodes) {
        $item = Get-NodeProps $node
        if ($item.ControlType -eq $types::Document) {
            try {
                $url = Conversation-Url (Get-Value $node)
                if ($url) { $refs += $url }
            } catch {}
        }
    }
    return @{
        node_count = $nodes.Count
        conversation_documents = $refs.Count
        conversation_refs = $refs
        has_input_control = [bool](Find-Composer $nodes)
        busy = [bool](Get-Busy $nodes)
    }
}

function Find-ConversationLink($nodes, [string]$url) {
    foreach ($node in $nodes) {
        $item = Get-NodeProps $node
        if ($item.ControlType -eq $types::Hyperlink) {
            try {
                if ((Conversation-Url (Get-Value $node)) -ceq $url) { return $node }
            } catch {}
        }
    }
    return $null
}

function Open-SavedConversation($nodes, [string]$url) {
    if (!(Conversation-Url $url)) { return $false }
    $link = Find-ConversationLink $nodes $url
    if ($link) {
        Invoke-Control $link
        return $true
    }
    # Gemini removes recent links from the accessibility tree when the sidebar closes.
    $open = Find-Named $nodes @('打开边栏', '打开侧边栏', 'Open sidebar', 'Expand sidebar') $types::Button
    $pattern = $null
    $expand = [System.Windows.Automation.ExpandCollapsePattern]::Pattern
    if (!$open -or !$open.Current.IsEnabled -or !$open.TryGetCurrentPattern($expand, [ref]$pattern)) { return $false }
    [GeminiNative]::AssertIsolated()
    $pattern.Expand()
    try {
        for ($i = 0; $i -lt 8; $i++) {
            Start-Sleep -Milliseconds 300
            $nodes = @(Get-Nodes)
            $link = Find-ConversationLink $nodes $url
            if (!$link) { continue }
            $edit = Find-Composer $nodes
            # Another conversation may still be generating on this view; switching
            # away does not interrupt it. Only an unsent draft or a pending
            # confirmation card blocks the switch.
            if (!$edit -or !(Is-Blank $edit) -or (Get-Confirmation $nodes)) { return $false }
            Invoke-Control $link
            return $true
        }
        return $false
    } finally {
        $close = Find-Named @(Get-Nodes) @('关闭边栏', '关闭侧边栏', 'Close sidebar', 'Collapse sidebar') $types::Button
        if ($close -and $close.TryGetCurrentPattern($expand, [ref]$pattern)) {
            [GeminiNative]::AssertIsolated()
            $pattern.Collapse()
        }
    }
}

function Get-LatestBodyIndex($nodes) {
    $bodyIndex = -1
    for ($i = $nodes.Count - 1; $i -ge 0; $i--) {
        $item = Get-NodeProps $nodes[$i]
        if ($item.ClassName -match '\b(user-query-bubble-with-background|query-content|screen-reader-user-query-label)\b') {
            return $bodyIndex
        }
        if ($bodyIndex -lt 0 -and $item.AutomationId -like 'model-response-message-content*') {
            $bodyIndex = $i
        }
    }
    return -1
}

function Get-FinalBody($nodes) {
    # Ignore older turns and copy buttons inside the response (e.g. code snippets).
    $bodyIndex = Get-LatestBodyIndex $nodes
    if ($bodyIndex -lt 0) { return $null }
    $body = $nodes[$bodyIndex]
    $after = $bodyIndex + 1 + (Get-DescendantCount $body)
    if ($after -ge $nodes.Count) { return $null }
    $copy = Find-Named $nodes[$after..($nodes.Count - 1)] @('复制', 'Copy', 'Copy response', '复制回答') $types::Button
    if ($copy -and (Get-NodeProps $copy).IsEnabled) { return $body }
    return $null
}

function Get-ElementChildren($el) {
    $children = New-Object System.Collections.Generic.List[object]
    if (!$el) { return @() }
    if ($el -is [System.Windows.Automation.AutomationElement]) {
        try {
            $cachedChildren = $el.CachedChildren
            if ($null -ne $cachedChildren) {
                foreach ($c in $cachedChildren) { $children.Add($c) }
                return $children.ToArray()
            }
        } catch {}
        $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
        try {
            $child = $walker.GetFirstChild($el)
            while ($child) {
                $children.Add($child)
                $child = $walker.GetNextSibling($child)
            }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
        return $children.ToArray()
    }
    if ($el.PSObject.Properties['Children'] -and $null -ne $el.Children) {
        foreach ($c in $el.Children) { $children.Add($c) }
    }
    return $children.ToArray()
}

function Get-ElementValue($el) {
    if (!$el) { return '' }
    if ($el -is [System.Windows.Automation.AutomationElement]) {
        try {
            $vp = Try-GetPattern $el ([System.Windows.Automation.ValuePattern]::Pattern)
            if ($vp -and $null -ne $vp.Current.Value) { return [string]$vp.Current.Value }
        } catch {}
        return ''
    }
    if ($el.PSObject.Properties['Value'] -and $null -ne $el.Value) { return [string]$el.Value }
    if ($el.Current -is [System.Collections.IDictionary] -and $el.Current.Contains('Value') -and $null -ne $el.Current['Value']) {
        return [string]$el.Current['Value']
    }
    return ''
}

function Get-ElementFontWeight($el, $tp) {
    if (!$el) { return 0 }
    if ($el -is [System.Windows.Automation.AutomationElement]) {
        if (!$tp) { return 0 }
        try {
            $fw = $tp.RangeFromChild($el).GetAttributeValue([System.Windows.Automation.TextPattern]::FontWeightAttribute)
            if ($fw -is [ValueType]) { return [int]$fw }
        } catch {}
        return 0
    }
    if ($el.Current -is [System.Collections.IDictionary] -and $el.Current.Contains('FontWeight') -and $null -ne $el.Current['FontWeight']) {
        return [int]$el.Current['FontWeight']
    }
    if ($el.Current.PSObject.Properties['FontWeight'] -and $null -ne $el.Current.FontWeight) {
        return [int]$el.Current.FontWeight
    }
    return 0
}

function Get-ElementHeadingLevel($el, $tp) {
    if (!$el) { return 0 }
    if ($el -is [System.Windows.Automation.AutomationElement]) {
        if ($tp) {
            try {
                $si = $tp.RangeFromChild($el).GetAttributeValue([System.Windows.Automation.TextPattern]::StyleIdAttribute)
                if ($si -is [ValueType]) {
                    $sid = [int]$si
                    if ($sid -ge 70001 -and $sid -le 70006) { return ($sid - 70000) }
                }
            } catch {}
        }
        try {
            $loc = [string](Get-NodeProps $el).LocalizedControlType
            if (!$loc) {
                $loc = [string]$el.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::LocalizedControlTypeProperty)
            }
            if ($loc -match '(?i)^(?:标题|heading)\s*([1-6])?$') {
                if ($matches[1]) { return [int]$matches[1] }
                return 3
            }
        } catch {}
        return 0
    }
    if ($el.Current -is [System.Collections.IDictionary] -and $el.Current.Contains('HeadingLevel') -and $null -ne $el.Current['HeadingLevel']) {
        return [int]$el.Current['HeadingLevel']
    }
    if ($el.Current.PSObject.Properties['HeadingLevel'] -and $null -ne $el.Current.HeadingLevel) {
        return [int]$el.Current.HeadingLevel
    }
    if ($el.Current -is [System.Collections.IDictionary] -and $el.Current.Contains('LocalizedControlType')) {
        $loc = [string]$el.Current['LocalizedControlType']
        if ($loc -match '(?i)^(?:标题|heading)\s*([1-6])?$') {
            if ($matches[1]) { return [int]$matches[1] }
            return 3
        }
    }
    return 0
}

function Clean-InlineMarkdown([string]$text) {
    if (!$text) { return '' }
    $s = $text -replace '[\uFFFC\u200B]', ''
    $s = $s -replace '\*\*\*\*', ''
    $s = $s -replace '[ \t]{2,}', ' '
    $s = $s -replace '[ \t]+([。，、；：！？）】》])', '$1'
    return $s.Trim()
}

function Wrap-InlineCode([string]$text) {
    $t = ([string]$text -replace '[\uFFFC\u200B]', '').Trim()
    if (!$t) { return '' }
    if ($t.Contains('`')) {
        if ($t.StartsWith('`') -or $t.EndsWith('`')) { return '`` ' + $t + ' ``' }
        return '``' + $t + '``'
    }
    return '`' + $t + '`'
}

function Format-InlineNode($el, $tp, [switch]$NoBold) {
    if (!$el) { return '' }
    try {
        $item = Get-NodeProps $el
    } catch { return '' }
    $ct = $item.ControlType
    $cls = [string]$item.ClassName
    if ($ct -eq $types::Text -and $cls -match '\bsuperscript\b') { return '' }
    if ($ct -eq $types::Button) { return '' }
    if ($ct -eq $types::Hyperlink) {
        $kids = @(Get-ElementChildren $el)
        $label = (@(foreach ($k in $kids) { Format-InlineNode $k $tp -NoBold:$NoBold }) -join '') -replace '[\uFFFC\u200B]', ''
        $label = $label.Trim()
        if (!$label) { $label = ([string]$item.Name -replace '[\uFFFC\u200B]', '').Trim() }
        $url = (Get-ElementValue $el).Trim()
        if ($url -match '^https?://') {
            if ($label -and $label -cne $url) { return "[$label]($url)" }
            return $url
        }
        return $label
    }
    if ($ct -eq $types::Text) {
        $isCode = ([string]$item.LocalizedControlType -match '(?i)^(代码|code)$' -or $cls -match '\bcode\b')
        $kids = @(Get-ElementChildren $el)
        if ($kids.Count -gt 0) {
            $inner = (@(foreach ($k in $kids) { Format-InlineNode $k $tp -NoBold:($NoBold -or $isCode) })) -join ''
            if ($isCode) { return (Wrap-InlineCode $inner) }
            if ($inner) { return $inner }
        }
        $raw = ([string]$item.Name) -replace '[\uFFFC\u200B]', ''
        if (!$raw) { return '' }
        $trimmed = $raw.Trim()
        if (!$trimmed) { return $raw }
        if ($isCode) { return (Wrap-InlineCode $raw) }
        if (!$NoBold) {
            $fw = Get-ElementFontWeight $el $tp
            if ($fw -ge 600 -and $trimmed -match '[\p{L}\p{N}]') {
                $lead = if ($raw -match '^(\s+)') { $matches[1] } else { '' }
                $trail = if ($raw -match '(\s+)$') { $matches[1] } else { '' }
                return "${lead}**${trimmed}**${trail}"
            }
        }
        return $raw
    }
    if ($ct -in @($types::Group, $types::Custom, $types::Pane, $types::Document, $types::DataItem, $types::HeaderItem)) {
        $isCode = ([string]$item.LocalizedControlType -match '(?i)^(代码|code)$' -or $cls -match '\bcode\b')
        $kids = @(Get-ElementChildren $el)
        if ($kids.Count -eq 0) {
            $t = ([string]$item.Name) -replace '[\uFFFC\u200B]', ''
            if ($isCode -and $t.Trim()) { return (Wrap-InlineCode $t) }
            return $t
        }
        $inner = (@(foreach ($k in $kids) { Format-InlineNode $k $tp -NoBold:($NoBold -or $isCode) })) -join ''
        if ($isCode -and $inner.Trim() -and $inner -notmatch '`') {
            return (Wrap-InlineCode $inner)
        }
        return $inner
    }
    return ''
}

function Format-CodeBlock($el, $tp) {
    $ignoredLabels = @('复制代码', '复制', 'Copy code', 'Copy', 'Code', '代码')
    $lang = ''
    $codeContainer = $null
    $queue = New-Object System.Collections.Generic.Queue[object]
    foreach ($c in @(Get-ElementChildren $el)) { $queue.Enqueue($c) }
    $headerTextNodes = New-Object System.Collections.Generic.HashSet[object]
    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        if (!$cur) { continue }
        $curProps = Get-NodeProps $cur
        $ct = $curProps.ControlType
        $cls = [string]$curProps.ClassName
        if ($cls -match '\bcode-block-decoration\b') {
            foreach ($hc in @(Get-ElementChildren $cur)) {
                $hcProps = Get-NodeProps $hc
                if ($hcProps.ControlType -eq $types::Text) {
                    $t = ([string]$hcProps.Name -replace '[\uFFFC\u200B]', '').Trim()
                    [void]$headerTextNodes.Add($hc)
                    if (!$lang -and $t -and ($t -notin $ignoredLabels) -and $t -match '^[A-Za-z0-9_+#.-]{1,24}$') {
                        $lang = $t.ToLowerInvariant()
                    }
                }
            }
            continue
        }
        if (!$codeContainer -and ($cls -match '\b(code-container|formatted-code-block-internal-container)\b')) {
            $codeContainer = $cur
            continue
        }
        if (!$lang -and $ct -eq $types::Text) {
            $t = ([string]$curProps.Name -replace '[\uFFFC\u200B]', '').Trim()
            if ($t -and ($t -notin $ignoredLabels) -and $t -match '^[A-Za-z0-9_+#.-]{1,24}$') {
                $lang = $t.ToLowerInvariant()
                [void]$headerTextNodes.Add($cur)
            }
        }
        foreach ($sub in @(Get-ElementChildren $cur)) {
            if ((Get-NodeProps $sub).ControlType -ne $types::Button) { $queue.Enqueue($sub) }
        }
    }
    $code = ''
    if ($codeContainer -and ($codeContainer -is [System.Windows.Automation.AutomationElement]) -and $tp) {
        try {
            $code = ($tp.RangeFromChild($codeContainer).GetText(-1) -replace '[\uFFFC\u200B]', '' -replace "`r`n", "`n" -replace "`r", "`n").TrimEnd()
        } catch {}
    }
    if (!$code) {
        $collectTarget = if ($codeContainer) { $codeContainer } else { $el }
        $buf = New-Object System.Collections.Generic.List[string]
        $collect = {
            param($node)
            if (!$node) { return }
            $nodeProps = Get-NodeProps $node
            if ($nodeProps.ControlType -eq $types::Button) { return }
            if ($headerTextNodes.Contains($node)) { return }
            if ($nodeProps.ControlType -eq $types::Text) {
                $t = ([string]$nodeProps.Name) -replace '[\uFFFC\u200B]', ''
                if ($t -and ($t.Trim() -notin $ignoredLabels)) { $buf.Add($t) }
                return
            }
            foreach ($ch in @(Get-ElementChildren $node)) { & $collect $ch }
        }
        & $collect $collectTarget
        $code = (($buf -join '') -replace "`r`n", "`n" -replace "`r", "`n").Trim()
    }
    $fence = '```'
    return "${fence}${lang}`n${code}`n${fence}"
}

function Format-Table($el, $tp) {
    $rows = New-Object System.Collections.Generic.List[object]
    $collectRows = {
        param($node)
        foreach ($child in @(Get-ElementChildren $node)) {
            $ct = (Get-NodeProps $child).ControlType
            $kids = @(Get-ElementChildren $child)
            $hasCell = $false
            foreach ($k in $kids) {
                if ((Get-NodeProps $k).ControlType -in @($types::HeaderItem, $types::DataItem, $types::Custom)) {
                    $hasCell = $true; break
                }
            }
            if ($hasCell -and $ct -in @($types::Header, $types::DataItem, $types::ListItem, $types::Group, $types::Custom)) {
                $rows.Add($kids)
            } elseif ($kids.Count -gt 0) {
                & $collectRows $child
            }
        }
    }
    & $collectRows $el
    if ($rows.Count -eq 0) { return '' }
    $lines = New-Object System.Collections.Generic.List[string]
    $headerCells = @($rows[0] | ForEach-Object {
        $c = Clean-InlineMarkdown (Format-InlineNode $_ $tp -NoBold)
        if (!$c) { $c = ([string](Get-NodeProps $_).Name -replace '[\uFFFC\u200B]', '').Trim() }
        ($c -replace "`r?`n", ' ') -replace '\|', '\|'
    })
    $colCount = $headerCells.Count
    if ($colCount -eq 0) { return '' }
    $lines.Add('| ' + ($headerCells -join ' | ') + ' |')
    $lines.Add('| ' + (@(1..$colCount | ForEach-Object { '---' }) -join ' | ') + ' |')
    for ($r = 1; $r -lt $rows.Count; $r++) {
        $cells = @($rows[$r] | ForEach-Object {
            $c = Clean-InlineMarkdown (Format-InlineNode $_ $tp)
            if (!$c) { $c = ([string](Get-NodeProps $_).Name -replace '[\uFFFC\u200B]', '').Trim() }
            ($c -replace "`r?`n", ' ') -replace '\|', '\|'
        })
        while ($cells.Count -lt $colCount) { $cells += '' }
        $lines.Add('| ' + ($cells[0..($colCount - 1)] -join ' | ') + ' |')
    }
    return ($lines -join "`n")
}

function Format-List($el, $tp, [int]$depth = 0) {
    $lines = New-Object System.Collections.Generic.List[string]
    $indent = '  ' * $depth
    foreach ($item in @(Get-ElementChildren $el)) {
        $itemProps = Get-NodeProps $item
        if ($itemProps.ControlType -ne $types::ListItem) { continue }
        $inlineParts = New-Object System.Collections.Generic.List[string]
        $nestedLists = New-Object System.Collections.Generic.List[object]
        foreach ($child in @(Get-ElementChildren $item)) {
            $childProps = Get-NodeProps $child
            if ($childProps.ControlType -eq $types::List) {
                $nestedLists.Add($child)
            } else {
                $subKids = @(Get-ElementChildren $child)
                $hasNested = $false
                foreach ($sk in $subKids) {
                    if ((Get-NodeProps $sk).ControlType -eq $types::List) { $hasNested = $true; break }
                }
                if ($hasNested -and $childProps.ControlType -in @($types::Group, $types::Custom, $types::Pane)) {
                    foreach ($sk in $subKids) {
                        if ((Get-NodeProps $sk).ControlType -eq $types::List) { $nestedLists.Add($sk) }
                        else { $inlineParts.Add((Format-InlineNode $sk $tp)) }
                    }
                } else {
                    $inlineParts.Add((Format-InlineNode $child $tp))
                }
            }
        }
        $inline = Clean-InlineMarkdown ($inlineParts -join '')
        if (!$inline -and $nestedLists.Count -eq 0) {
            $fallback = ([string]$itemProps.Name -replace '[\uFFFC\u200B]', '').Trim()
            if ($fallback) { $inline = $fallback }
        }
        if ($inline) {
            $itemName = ([string]$itemProps.Name -replace '[\uFFFC\u200B]', '').Trim()
            if ($inline -match '^\d+[.)]\s+') {
                $lines.Add("${indent}${inline}")
            } elseif ($itemName -match '^(\d+[.)])\s+') {
                $lines.Add("${indent}$($matches[1]) ${inline}")
            } elseif ($inline -match '^[•·▪◦]\s+(.*)$') {
                $lines.Add("${indent}- $($matches[1])")
            } else {
                $lines.Add("${indent}- ${inline}")
            }
        }
        foreach ($nested in $nestedLists) {
            $nestedText = Format-List $nested $tp ($depth + 1)
            if ($nestedText) { $lines.Add($nestedText) }
        }
    }
    return ($lines -join "`n")
}

function Convert-BodyToMarkdown($body, $tp) {
    $blocks = New-Object System.Collections.Generic.List[string]
    $visit = {
        param($container)
        foreach ($child in @(Get-ElementChildren $container)) {
            if (!$child) { continue }
            $item = Get-NodeProps $child
            $ct = $item.ControlType
            $cls = [string]$item.ClassName
            if ($ct -eq $types::Button) { continue }
            if ($cls -match '\b(code-block|formatted-code-block)\b') {
                $cb = Format-CodeBlock $child $tp
                if ($cb) { $blocks.Add($cb) }
                continue
            }
            if ($ct -in @($types::Table, $types::DataGrid)) {
                $tbl = Format-Table $child $tp
                if ($tbl) { $blocks.Add($tbl) }
                continue
            }
            if ($ct -eq $types::List) {
                $lst = Format-List $child $tp 0
                if ($lst) { $blocks.Add($lst) }
                continue
            }
            if ($ct -eq $types::Separator) {
                $blocks.Add('---')
                continue
            }
            $headingLevel = Get-ElementHeadingLevel $child $tp
            if ($headingLevel -gt 0) {
                $htext = Clean-InlineMarkdown (Format-InlineNode $child $tp -NoBold)
                if ($htext) { $blocks.Add(('#' * $headingLevel) + ' ' + $htext) }
                continue
            }
            $loc = [string]$item.LocalizedControlType
            if ($ct -in @($types::Group, $types::Pane, $types::Custom) -and $loc -match '(?i)^(引用标记|blockquote|quote)$') {
                $innerMd = Convert-BodyToMarkdown $child $tp
                if ($innerMd) {
                    $quoted = ($innerMd -split "`n" | ForEach-Object { if ($_.Trim()) { "> $_" } else { '>' } }) -join "`n"
                    $blocks.Add($quoted)
                }
                continue
            }
            if ($ct -in @($types::Group, $types::Pane, $types::Custom)) {
                $hasBlockDescendant = {
                    param($node, [int]$depth)
                    if ($depth -gt 5) { return $false }
                    foreach ($k in @(Get-ElementChildren $node)) {
                        if (!$k) { continue }
                        $kProps = Get-NodeProps $k
                        $kct = $kProps.ControlType
                        $kcls = [string]$kProps.ClassName
                        $kloc = [string]$kProps.LocalizedControlType
                        if ($kct -in @($types::List, $types::Table, $types::DataGrid, $types::Separator) -or
                            $kcls -match '\b(code-block|formatted-code-block|table-block-component|table-content)\b' -or
                            $kloc -match '(?i)^(引用标记|blockquote|quote)$' -or
                            (Get-ElementHeadingLevel $k $tp) -gt 0 -or
                            ($kct -in @($types::Group, $types::Pane) -and @(Get-ElementChildren $k).Count -gt 0 -and
                             $kcls -notmatch '\bng-star-inserted\b' -and
                             ($kProps.AutomationId -like 'p-*'))) {
                            return $true
                        }
                        if ($kct -in @($types::Group, $types::Pane, $types::Custom) -and (& $hasBlockDescendant $k ($depth + 1))) {
                            return $true
                        }
                    }
                    return $false
                }
                if (& $hasBlockDescendant $child 0) {
                    & $visit $child
                    continue
                }
                $para = Clean-InlineMarkdown (Format-InlineNode $child $tp)
                if ($para) { $blocks.Add($para) }
                continue
            }
            $inline = Clean-InlineMarkdown (Format-InlineNode $child $tp)
            if ($inline) { $blocks.Add($inline) }
        }
    }
    & $visit $body
    $result = ($blocks -join "`n`n") -replace "`r`n", "`n" -replace "`r", "`n"
    $result = $result -replace "`n{3,}", "`n`n"
    return $result.Trim()
}

function Get-Response($nodes) {
    $body = Get-FinalBody $nodes
    if (!$body) { return '' }
    $textPattern = $null
    if ($body -is [System.Windows.Automation.AutomationElement]) {
        $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
        $parent = $body
        while ($parent -and $parent.Current.ControlType -ne $types::Document) { $parent = $walker.GetParent($parent) }
        if ($parent) {
            try { $textPattern = Try-GetPattern $parent ([System.Windows.Automation.TextPattern]::Pattern) } catch {}
        }
    }
    $cachedBody = $body
    if ($body -is [System.Windows.Automation.AutomationElement] -and $script:rawSubtreeCacheRequest) {
        try { $cachedBody = $body.GetUpdatedCache($script:rawSubtreeCacheRequest) } catch { $cachedBody = $body }
    }
    $markdown = Convert-BodyToMarkdown $cachedBody $textPattern
    if ($markdown) { return $markdown }
    if ($textPattern) {
        try {
            $part = ($textPattern.RangeFromChild($body).GetText(-1) -replace '[\uFFFC\u200B]', '').Trim()
            if ($part) { return $part }
        } catch {}
    }
    $parts = foreach ($node in $body.FindAll($scope, $condition)) {
        if ($node.Current.ControlType -in @($types::Text, $types::Hyperlink, $types::DataItem) -and $node.Current.Name) {
            ($node.Current.Name -replace '[\uFFFC\u200B]', '')
        }
    }
    return ($parts -join "`n").Trim()
}

function Get-JobView([string]$prompt, [string]$mode, [string]$conversation, $initialNodes = $null) {
    # Navigation briefly removes the query from the accessibility tree.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    # The visible conversation may be another one that is still generating in
    # the background; switching back does not interrupt it. A switch that fails
    # is retried once within the same budget.
    $navigationAttempts = 0
    $navCooldown = [Diagnostics.Stopwatch]::new()
    while ($true) {
        $nodes = if ($null -ne $initialNodes) { $initialNodes } else { @(Get-Nodes) }
        $initialNodes = $null
        if (Get-Confirmation $nodes) {
            $visibleIdentity = Get-Conversation $nodes
            if ($conversation -and $visibleIdentity.conversation -and $visibleIdentity.conversation -cne $conversation) {
                return @{status='unavailable'; reason='confirmation_in_other_conversation'; message='Gemini is awaiting confirmation in another conversation. This job is still tracked. Handle the confirmation in the Gemini desktop app, then poll the same job ID.'}
            }
            return @{status='needs_confirmation'; message='Gemini is awaiting confirmation. Review the request in the Gemini desktop app.'}
        }
        if ((Get-Login $nodes) -or (Get-LoginPending $nodes)) {
            return @{status='unavailable'; message='Gemini sign-in is unavailable. Tracking is retained.'}
        }
        $identity = Get-Conversation $nodes
        if ((!$conversation -or $identity.conversation -ceq $conversation) -and (Query-Matches $nodes $prompt)) { break }
        if ($timer.Elapsed.TotalSeconds -ge $script:jobViewTimeoutSeconds) {
            if ($conversation -and $identity.conversation -cne $conversation) {
                return @{status='unavailable'; reason='conversation_switch_failed'; message="The job's conversation could not be opened yet. Tracking is retained. Poll the same job ID."}
            }
            return @{status='detached'; reason='session_changed'; message='The previous Gemini conversation could not be verified after retrying. Local tracking was released. The original request may still execute in Gemini.'}
        }
        if ($conversation -and $identity.conversation -cne $conversation -and $navigationAttempts -lt 2 -and (!$navCooldown.IsRunning -or $navCooldown.Elapsed.TotalMilliseconds -ge 1600)) {
            $edit = Find-Composer $nodes
            if ($edit -and (Is-Blank $edit)) {
                $navigationAttempts++
                if (Open-SavedConversation $nodes $conversation) { $timer.Restart(); $navCooldown.Restart() }
            }
        }
        Start-Sleep -Milliseconds 400
    }
    if ($mode -eq 'chat' -and !$conversation -and !$identity.conversation -and (Get-LatestBodyIndex $nodes) -lt 0) {
        return @{status='running'; awaiting_conversation=$true; message='Gemini has not yet exposed a conversation address or response body.'}
    }
    if (Get-Busy $nodes) { return (@{status='running'} + $identity) }
    $response = Get-Response $nodes
    if (!$response) { return (@{status='running'; message='Gemini has not exposed a final response for this turn yet.'} + $identity) }
    return (@{status='completed'; answer=$response} + $identity)
}

function Save-SendCheckpoint([string]$jobId, [string]$previous) {
    # Older MCP clients don't pass an ID. Never derive a path from free-form text.
    if (!$jobId) { return }
    if ($jobId -cnotmatch '\Agd-[a-f0-9]{32}\z') { throw 'Invalid submission ID.' }
    $root = if ($RequestFile) { [IO.Path]::GetDirectoryName($RequestFile) } else { $script:stateRoot }
    $path = [IO.Path]::Combine($root, "send-$jobId.json")
    $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes((@{previous=$previous} | ConvertTo-Json -Compress))
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
}

function Get-ModelId([string]$label) {
    if ($label -match '(?i)\bCarbon\b|碳') { return 'carbon' }
    if ($label -match '(?i)\bNeon\b|氖') { return 'neon' }
    if ($label -match '(?i)\bHelium\b|氦') { return 'helium' }
    if ($label -match '(?i)\bAuto\b|自动') { return 'auto' }
    return $null
}

function Find-ModelSelector($nodes) {
    foreach ($node in $nodes) {
        try {
            $item = Get-NodeProps $node
            if ($item.ControlType -eq $types::Button -and
                $item.ClassName -match '\binput-area-switch\b' -and
                $item.Name -match '模式选择器|mode selector|model selector') { return $node }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    return $null
}

function Read-ModelMenu($nodes) {
    $countCache = @{}
    for ($i=0; $i -lt $nodes.Count; $i++) {
        try {
            $node=$nodes[$i]; $item=Get-NodeProps $node
            if ($item.ControlType -ne $types::RadioButton -or $item.IsOffscreen -or (Test-MessageElement $nodes $i $countCache)) { continue }
            $id=Get-ModelId $item.Name
            if ($id) {
                $selectedItem = Try-GetPattern $node ([System.Windows.Automation.SelectionItemPattern]::Pattern)
                $selected = ($selectedItem -and $selectedItem.Current.IsSelected)
                @{id=$id;label=$item.Name;enabled=$item.IsEnabled;selected=$selected;control=$node}
            }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
}

function Get-ModelOptions([string]$requestedModel, $initialNodes = $null) {
    $selector=Find-ModelSelector $(if ($null -ne $initialNodes) { $initialNodes } else { @(Get-Nodes) })
    if (!$selector -or !$selector.Current.IsEnabled) { throw 'The Gemini model selector is unavailable in this view.' }
    $current=Get-ModelId $selector.Current.Name
    $pattern = Try-GetPattern $selector ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    if (!$pattern) { return $false }
    $openedHere=$pattern.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed
    try {
        [GeminiNative]::AssertIsolated()
        if ($openedHere) { $pattern.Expand() }
        $entries=@()
        for($i=0;$i -lt 28 -and !$entries.Count;$i++){
            Start-Sleep -Milliseconds 200
            $entries=@(Read-ModelMenu @(Get-Nodes))
        }
        if (!$entries.Count) { throw 'No supported Gemini model modes were discovered.' }
        if ($requestedModel) {
            $matches=@($entries|Where-Object { $_.id -eq $requestedModel -and $_.enabled })
            if ($matches.Count -ne 1) { throw "Requested Gemini model mode '$requestedModel' is unavailable. No prompt was sent." }
            if ($current -ne $requestedModel) { Invoke-Control $matches[0].control }
            for($i=0;$i -lt 32;$i++){
                Start-Sleep -Milliseconds 150
                $nodes=@(Get-Nodes)
                $selector=Find-ModelSelector $nodes
                if ($selector -and (Get-ModelId $selector.Current.Name) -eq $requestedModel) {
                    return @{status='ready';selected_model=$requestedModel}
                }
                # A clickable radio can still be subscription-gated. Dismiss
                # only the upgrade prompt opened by this model selection.
                if (!(Find-Composer $nodes)) {
                    $upgrade=Find-Named $nodes @('升级','Upgrade') $types::Button
                    $later=Find-Named $nodes @('以后再说','Maybe later','Not now') $types::Button
                    if ($upgrade -and $later) {
                        Invoke-Control $later
                        throw "Gemini model mode '$requestedModel' requires an account upgrade. No prompt was sent."
                    }
                }
            }
            throw "Gemini did not confirm the requested model mode '$requestedModel'. No prompt was sent."
        }
        return @{status='ready';selected_model=$current;models=@($entries|ForEach-Object{
            @{id=$_.id;label=$_.label;enabled=$_.enabled;selected=$_.selected}
        })}
    } finally {
        if ($openedHere) {
            try {
                [GeminiNative]::AssertIsolated()
                $fresh=Find-ModelSelector @(Get-Nodes)
                if ($fresh) {
                    $menu = Try-GetPattern $fresh ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
                    if ($menu -and $menu.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) { $menu.Collapse() }
                }
            } catch [System.Windows.Automation.ElementNotAvailableException] {}
        }
    }
}

function Get-FolderNames([string]$path) {
    $name = [IO.Path]::GetFileName($path.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar))
    if (!$name) { $name = $path }
    return @($name)
}

function Find-AllNamed($nodes, [string[]]$names, $controlType = $null, [switch]$OutsideMessages) {
    $results = @()
    $countCache = @{}
    for ($i = 0; $i -lt $nodes.Count; $i++) {
        $node = $nodes[$i]
        try {
            $item = Get-NodeProps $node
            if ($item.Name -notin $names -or ($controlType -and $item.ControlType -ne $controlType)) { continue }
            if ($OutsideMessages -and (Test-MessageElement $nodes $i $countCache)) { continue }
            $results += $node
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    return $results
}

function Expand-Control($control) {
    if (!$control -or !$control.Current.IsEnabled) { throw 'Gemini menu control is unavailable.' }
    [GeminiNative]::AssertIsolated()
    try {
        $pattern = Try-GetPattern $control ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
        if (!$pattern) { return $false }
        if ($pattern.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::Expanded) {
            $pattern.Expand()
        }
        return
    } catch [System.InvalidOperationException] {}
    $invoke = Try-GetPattern $control ([System.Windows.Automation.InvokePattern]::Pattern)
    if (!$invoke) { return $false }
    $invoke.Invoke()
}

$script:folderRemoveNames = @('移除附加的文件夹', '移除', 'Remove attached folder', 'Remove folder', 'Remove')

function Find-FolderRemoveButtons($nodes) {
    $results = @()
    $countCache = @{}
    for ($i = 0; $i -lt $nodes.Count; $i++) {
        $node = $nodes[$i]
        try {
            $item = Get-NodeProps $node
            if ($item.ControlType -ne $types::Button) { continue }
            $isRemove = ($item.Name -in $script:folderRemoveNames) -or ($item.ClassName -match '\bclear-folder-button\b')
            if (!$isRemove) { continue }
            if (Test-MessageElement $nodes $i $countCache) { continue }
            $results += $node
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    return $results
}

function Test-FolderAttached($nodes, [string]$path) {
    $names = @(Get-FolderNames $path)
    return [bool]((Find-Named $nodes $names $types::Button -OutsideMessages) -and
                  ((Find-FolderRemoveButtons $nodes).Count -gt 0))
}

function Test-TaskModeOn($nodes) {
    $taskBtn = Find-Named $nodes @('任务', 'Tasks', 'Task') $types::Button
    if (!$taskBtn) { return $null }
    try {
        $toggle = Try-GetPattern $taskBtn ([System.Windows.Automation.TogglePattern]::Pattern)
        if (!$toggle) { return $null }
        return ($toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On)
    } catch {
        return $null
    }
}

function Ensure-TaskModeOn {
    for ($i = 0; $i -lt 8; $i++) {
        if ($i -gt 0) { Start-Sleep -Milliseconds 300 }
        $nodes = @(Get-Nodes)
        $taskBtn = Find-Named $nodes @('任务', 'Tasks', 'Task') $types::Button
        if (!$taskBtn) { continue }
        try {
            $toggle = Try-GetPattern $taskBtn ([System.Windows.Automation.TogglePattern]::Pattern)
            if (!$toggle) { continue }
            if ($toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) {
                return $true
            }
            if ($taskBtn.Current.IsEnabled) {
                [GeminiNative]::AssertIsolated()
                $toggle.Toggle()
            }
        } catch [System.Management.Automation.MethodInvocationException] {}
    }
    return ((Test-TaskModeOn @(Get-Nodes)) -eq $true)
}

function Get-FolderAttachDiagnostics($nodes, [string]$path) {
    $taskOn = Test-TaskModeOn $nodes
    $toggleState = if ($taskOn -eq $true) { 'On' } elseif ($taskOn -eq $false) { 'Off' } else { 'Missing' }
    $hasFolderBtn = [bool](Find-Named $nodes @('文件夹', 'Folders', 'Folder') $types::Button -OutsideMessages)
    $names = @(Get-FolderNames $path)
    $hasChip = [bool](Find-Named $nodes $names $types::Button -OutsideMessages)
    $removeCount = @(Find-FolderRemoveButtons $nodes).Count
    return "taskToggle=$toggleState hasFolderBtn=$hasFolderBtn hasChip=$hasChip removeCount=$removeCount"
}

function Find-RecentFolderMenuItem($menuNodes, [string]$path, [bool]$allowBasename = $false) {
    $addFolderNames = @(
        '添加新文件夹', '添加新文件夹…', '添加文件夹',
        'Add new folder', 'Add new folder…', 'Add new folder...', 'Add New Folder…', 'Add folder', 'Add a folder')
    $excludedNames = @('文件夹', 'Folders', 'Folder') + $addFolderNames + $script:folderRemoveNames
    $folderNames = @(Get-FolderNames $path)
    $normPath = $path.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
    $allowedTypes = @($types::Button, $types::MenuItem, $types::ListItem)
    $fullMatches = @()
    $baseMatches = @()
    $countCache = @{}
    for ($i = 0; $i -lt $menuNodes.Count; $i++) {
        $node = $menuNodes[$i]
        try {
            $item = Get-NodeProps $node
            if ($item.ControlType -notin $allowedTypes) { continue }
            $name = [string]$item.Name
            if (!$name -or ($name -in $excludedNames)) { continue }
            if (Test-MessageElement $menuNodes $i $countCache) { continue }
            $isFull = ($normPath -and $name.IndexOf($normPath, [StringComparison]::OrdinalIgnoreCase) -ge 0)
            $isBase = ($allowBasename -and ($name -in $folderNames))
            if ($isFull) { $fullMatches += $node }
            elseif ($isBase) { $baseMatches += $node }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    if ($fullMatches.Count -eq 1) { return $fullMatches[0] }
    if ($fullMatches.Count -gt 1) { return $null }
    if ($allowBasename -and $baseMatches.Count -eq 1) { return $baseMatches[0] }
    return $null
}

function Clear-AttachedFolders {
    for ($round = 0; $round -lt 8; $round++) {
        $nodes = @(Get-Nodes)
        $removes = @(Find-FolderRemoveButtons $nodes)
        if ($removes.Count -eq 0) { return }
        foreach ($btn in $removes) {
            try {
                [GeminiNative]::AssertIsolated()
                Invoke-Control $btn
            } catch [System.Windows.Automation.ElementNotAvailableException] {}
        }
        Start-Sleep -Milliseconds 150
    }
    $remaining = @(Find-FolderRemoveButtons @(Get-Nodes))
    if ($remaining.Count -gt 0) {
        throw 'Could not remove the previously attached folder from Gemini Task mode. No prompt was sent.'
    }
}

function Submit-FolderPickerDialog([IntPtr]$dialogHandle, [string]$path) {
    $edit = [IntPtr]::Zero
    $confirm = [IntPtr]::Zero
    for ($attempt = 0; $attempt -lt 24; $attempt++) {
        $edit = [GeminiNative]::FindDialogControl($dialogHandle, 1152, 'Edit')
        $confirm = [GeminiNative]::FindDialogControl($dialogHandle, 1, 'Button')
        if ($edit -ne [IntPtr]::Zero -and $confirm -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 75
    }
    if ($edit -eq [IntPtr]::Zero -or $confirm -eq [IntPtr]::Zero) {
        throw 'Could not locate the path field or confirm button in the Windows directory picker.'
    }
    [GeminiNative]::SetControlText($edit, $path)
    $actual = [GeminiNative]::GetControlText($edit)
    if ($actual -cne $path) {
        throw "The Windows directory picker did not accept the requested path (got '$actual')."
    }
    [GeminiNative]::ClickDialogButton($confirm)

    # Wait for the dialog to close; if first click only navigated into the folder, confirm once more.
    $retried = $false
    for ($attempt = 0; $attempt -lt 56; $attempt++) {
        Start-Sleep -Milliseconds 75
        $current = [GeminiNative]::FindFolderPickerWindow()
        if ($current -eq [IntPtr]::Zero) { return }
        if (!$retried -and $attempt -ge 12) {
            $confirmAgain = [GeminiNative]::FindDialogControl($current, 1, 'Button')
            if ($confirmAgain -ne [IntPtr]::Zero) {
                $editNow = [GeminiNative]::FindDialogControl($current, 1152, 'Edit')
                $editVal = if ($editNow -ne [IntPtr]::Zero) { [GeminiNative]::GetControlText($editNow) } else { '' }
                if ($editVal -ceq $path -or $editVal -in (Get-FolderNames $path)) {
                    [GeminiNative]::ClickDialogButton($confirmAgain)
                    $retried = $true
                }
            }
        }
    }
    throw 'The Windows directory picker did not close after confirming the folder. No prompt was sent.'
}

function Add-TaskFolder([string]$path, [bool]$allowRecentBasename = $false) {
    $addFolderNames = @(
        '添加新文件夹', '添加新文件夹…', '添加文件夹',
        'Add new folder', 'Add new folder…', 'Add new folder...', 'Add New Folder…', 'Add folder', 'Add a folder')
    $maxAttempts = 2
    $lastNodes = @()
    for ($attemptIdx = 0; $attemptIdx -lt $maxAttempts; $attemptIdx++) {
        $currentNodes = @(Get-Nodes)
        if ($attemptIdx -gt 0 -or (Test-TaskModeOn $currentNodes) -eq $false) {
            $null = Ensure-TaskModeOn
        }
        # Always remove previously attached folder chip(s) so switching folders (even with identical basenames) is deterministic.
        Clear-AttachedFolders
        $folderButton = $null
        for ($attempt = 0; $attempt -lt 24 -and !$folderButton; $attempt++) {
            if ($attempt -gt 0) { Start-Sleep -Milliseconds 250 }
            $nodes = @(Get-Nodes)
            $folderButton = Find-Named $nodes @('文件夹', 'Folders', 'Folder') $types::Button -OutsideMessages
        }
        if (!$folderButton) {
            $lastNodes = @(Get-Nodes)
            if ($attemptIdx + 1 -lt $maxAttempts -and (Test-TaskModeOn $lastNodes) -eq $false) { continue }
            throw "Gemini Task folder control is unavailable ($(Get-FolderAttachDiagnostics $lastNodes $path)). No prompt was sent."
        }
        [GeminiNative]::AssertIsolated()
        Expand-Control $folderButton
        $addFolder = $null
        $recentItem = $null
        for ($attempt = 0; $attempt -lt 32 -and !$addFolder; $attempt++) {
            Start-Sleep -Milliseconds 150
            $menuNodes = @(Get-Nodes)
            if (!$recentItem) {
                $recentItem = Find-RecentFolderMenuItem $menuNodes $path $allowRecentBasename
            }
            $addFolder = Find-Named $menuNodes $addFolderNames $types::Button -OutsideMessages
            if ($recentItem -and ($addFolder -or $attempt -ge 4)) { break }
            if (!$addFolder -and $attempt -eq 12) {
                try {
                    $retryFolderBtn = Find-Named $menuNodes @('文件夹', 'Folders', 'Folder') $types::Button -OutsideMessages
                    if ($retryFolderBtn) {
                        [GeminiNative]::AssertIsolated()
                        Expand-Control $retryFolderBtn
                    }
                } catch {}
            }
        }
        if ($recentItem) {
            try {
                [GeminiNative]::AssertIsolated()
                Invoke-Control $recentItem
                for ($poll = 0; $poll -lt 20; $poll++) {
                    Start-Sleep -Milliseconds 150
                    $checkNodes = @(Get-Nodes)
                    if (Test-FolderAttached $checkNodes $path) { return }
                }
            } catch [System.Windows.Automation.ElementNotAvailableException] {}
            # Fall through to the native picker if clicking the recent entry did not attach it.
            $nodes = @(Get-Nodes)
            $addFolder = Find-Named $nodes $addFolderNames $types::Button -OutsideMessages
            if (!$addFolder) {
                $retryFolderBtn = Find-Named $nodes @('文件夹', 'Folders', 'Folder') $types::Button -OutsideMessages
                if ($retryFolderBtn) {
                    try {
                        [GeminiNative]::AssertIsolated()
                        Expand-Control $retryFolderBtn
                        for ($attempt = 0; $attempt -lt 20 -and !$addFolder; $attempt++) {
                            Start-Sleep -Milliseconds 150
                            $addFolder = Find-Named @(Get-Nodes) $addFolderNames $types::Button -OutsideMessages
                        }
                    } catch {}
                }
            }
        }
        if (!$addFolder) {
            $lastNodes = @(Get-Nodes)
            if ($attemptIdx + 1 -lt $maxAttempts -and (Test-TaskModeOn $lastNodes) -eq $false) { continue }
            throw "Gemini did not expose its Add folder control ($(Get-FolderAttachDiagnostics $lastNodes $path)). No prompt was sent."
        }

        [GeminiNative]::AssertIsolated()
        Invoke-Control $addFolder
        $dialogHandle = [IntPtr]::Zero
        for ($attempt = 0; $attempt -lt 60 -and $dialogHandle -eq [IntPtr]::Zero; $attempt++) {
            Start-Sleep -Milliseconds 150
            $dialogHandle = [GeminiNative]::FindFolderPickerWindow()
        }
        if ($dialogHandle -eq [IntPtr]::Zero) {
            $lastNodes = @(Get-Nodes)
            if ($attemptIdx + 1 -lt $maxAttempts -and (Test-TaskModeOn $lastNodes) -eq $false) { continue }
            throw "Gemini did not open its Windows directory picker ($(Get-FolderAttachDiagnostics $lastNodes $path)). No prompt was sent."
        }

        $attached = $false
        $droppedToChat = $false
        try {
            Submit-FolderPickerDialog $dialogHandle $path
            $taskOffStreak = 0
            for ($attempt = 0; $attempt -lt 60; $attempt++) {
                Start-Sleep -Milliseconds 150
                $checkNodes = @(Get-Nodes)
                $lastNodes = $checkNodes
                if (Test-FolderAttached $checkNodes $path) {
                    $attached = $true
                    return
                }
                if ((Test-TaskModeOn $checkNodes) -eq $false) {
                    $taskOffStreak++
                    if ($taskOffStreak -ge 3) {
                        $droppedToChat = $true
                        break
                    }
                } else {
                    $taskOffStreak = 0
                }
            }
        } finally {
            if (!$attached) {
                try {
                    $stillOpen = [GeminiNative]::FindFolderPickerWindow()
                    if ($stillOpen -ne [IntPtr]::Zero) {
                        $cancelBtn = [GeminiNative]::FindDialogControl($stillOpen, 2, 'Button')
                        if ($cancelBtn -ne [IntPtr]::Zero) { [GeminiNative]::ClickDialogButton($cancelBtn) }
                        else { [GeminiNative]::CloseDialogWindow($stillOpen) }
                    }
                } catch { }
            }
        }
        if ($droppedToChat -and ($attemptIdx + 1 -lt $maxAttempts)) { continue }
        throw "Gemini did not confirm the requested folder in the Task composer ($(Get-FolderAttachDiagnostics $lastNodes $path)). No prompt was sent."
    }
    throw "Gemini did not confirm the requested folder in the Task composer ($(Get-FolderAttachDiagnostics $lastNodes $path)). No prompt was sent."
}

function Get-QueryCount($nodes) {
    $bubbles = 0
    $contents = 0
    foreach ($node in $nodes) {
        try {
            $cls = (Get-NodeProps $node).ClassName
            if ($cls -match '\buser-query-bubble-with-background\b') { $bubbles++ }
            elseif ($cls -match '\bquery-content\b') { $contents++ }
        } catch {}
    }
    if ($bubbles -gt 0) { return $bubbles }
    return $contents
}

function Get-ReuseBlocker($nodes, [string]$url, [string]$folder) {
    # Returns the first reason the saved conversation cannot take a follow-up
    # prompt, or an empty string when it can. The conditions are judged on the
    # target conversation only; other conversations may generate in the background.
    if ((Get-Conversation $nodes).conversation -cne $url) { return 'the conversation address does not match the saved one' }
    if (Get-Busy $nodes) { return 'the conversation is still generating' }
    if (Get-Confirmation $nodes) { return 'a confirmation card is shown' }
    $edit = Find-Composer $nodes
    if (!$edit) { return 'the input box is not available' }
    if (!(Is-Blank $edit)) { return 'the input box has an unsent draft' }
    if ($folder -and !(Test-FolderAttached $nodes $folder)) { return 'the requested folder is not attached' }
    return ''
}

function Submit-Prompt([string]$prompt, [string]$mode, [string]$requestedModel, [string]$folder, [string]$continueUrl = '', [string]$jobId = '', $initialNodes = $null) {
    $nodes = if ($null -ne $initialNodes) { $initialNodes } else { @(Get-Nodes) }
    $nodes = @(Wait-AuthSettled $nodes -MaxAttempts 24)
    if (Get-Login $nodes) { throw 'The isolated Gemini installation requires Google account sign-in.' }
    if (Get-LoginPending $nodes) { throw 'The isolated Gemini installation is waiting for its Google authorization callback.' }
    if (Get-Confirmation $nodes) { throw 'Gemini is awaiting a task onboarding confirmation.' }
    if ($folder) {
        if ($mode -ne 'task' -or ![IO.Path]::IsPathFullyQualified($folder) -or !(Test-Path -LiteralPath $folder -PathType Container)) {
            throw 'Folder-bound Gemini work requires an existing absolute folder and Task mode.'
        }
        $folder = (Resolve-Path -LiteralPath $folder -ErrorAction Stop).Path
    }
    # The server has already checked its tracked jobs under the desktop lock.
    # A previously detached conversation may still be generating on this view.
    $existing = Find-Composer $nodes
    for ($i = 0; $i -lt 8 -and $existing -and !(Is-Blank $existing); $i++) {
        Start-Sleep -Milliseconds 120
        $nodes = @(Get-Nodes)
        $existing = Find-Composer $nodes
    }
    if ($existing -and !(Is-Blank $existing)) {
        # Recover cleanly from a stale unsent draft left by a crashed/timed-out submit
        # whenever the isolated window is idle and not awaiting confirmation.
        if (!(Get-Busy $nodes) -and !(Get-Confirmation $nodes)) {
            try {
                [GeminiNative]::AssertIsolated()
                $existingValue = Try-GetPattern $existing ([System.Windows.Automation.ValuePattern]::Pattern)
                if ($existingValue) { $existingValue.SetValue('') }
                for ($i = 0; $i -lt 8; $i++) {
                    Start-Sleep -Milliseconds 150
                    $nodes = @(Get-Nodes)
                    $existing = Find-Composer $nodes
                    if (!$existing -or (Is-Blank $existing)) { break }
                }
            } catch {}
        }
    }
    if ($existing -and !(Is-Blank $existing)) { throw 'Gemini has an unsent draft. Complete or clear it before submitting another prompt.' }

    # Best-effort reuse of the saved conversation for the same chat/issue scope.
    # The visible conversation may be another one that is still generating;
    # switching to the saved conversation does not interrupt it. The reuse
    # conditions are judged on the target conversation and re-checked for up to
    # three seconds. When they never hold, nothing is sent and the caller keeps
    # the prompt for a later attempt: starting a new conversation would lose the context.
    $reusing = $false
    $previousUrl = (Get-Conversation $nodes).conversation
    if ($continueUrl -and (Conversation-Url $continueUrl)) {
        if ($previousUrl -cne $continueUrl) { [void](Open-SavedConversation $nodes $continueUrl) }
        $reuseTimer = [Diagnostics.Stopwatch]::StartNew()
        $blocker = ''
        while ($reuseTimer.Elapsed.TotalSeconds -lt 6) {
            $nodes = @(Get-Nodes)
            $blocker = Get-ReuseBlocker $nodes $continueUrl $folder
            if (!$blocker) { $reusing = $true; break }
            Start-Sleep -Milliseconds 150
        }
        if (!$reusing) {
            return @{status='unavailable'; reason='conversation_unavailable'; message="The saved conversation could not be reused within 6 seconds because $blocker. No prompt was sent."}
        }
    }

    $priorQueryCount = 0
    $priorBodyIndex = -1
    $selection = @{}
    if ($reusing) {
        $priorQueryCount = Get-QueryCount $nodes
        $priorBodyIndex = Get-LatestBodyIndex $nodes
        if ($requestedModel) {
            $selector = Find-ModelSelector $nodes
            $curModel = if ($selector) { Get-ModelId $selector.Current.Name } else { $null }
            if ($curModel -ne $requestedModel) {
                $chosen = Get-ModelOptions $requestedModel
                $selection.selected_model = $chosen.selected_model
                $nodes = @(Get-Nodes)
            } else {
                $selection.selected_model = $requestedModel
            }
        } else {
            $selector = Find-ModelSelector $nodes
            if ($selector) {
                $selected = Get-ModelId $selector.Current.Name
                if ($selected) { $selection.selected_model = $selected }
            }
        }
    } else {
        $buttonNames = if ($mode -eq 'task') { @('任务', 'Tasks', 'Task') } else { @('对话', 'Chat') }
        if (!(Find-Composer $nodes)) {
            $dismissBtn = Find-Named $nodes @('完成', 'Done') $types::Button
            if ($dismissBtn) {
                [GeminiNative]::AssertIsolated()
                Invoke-Control $dismissBtn
                Start-Sleep -Milliseconds 350
                $nodes = @(Get-Nodes)
            }
        }
        # If the isolated window is already on a fresh blank conversation, skip
        # invoking New chat (avoids unnecessary SPA reloads under lock-screen throttling).
        $toggleButton = $null
        if (!(Get-Busy $nodes)) {
            $curToggle = Find-Named $nodes $buttonNames $types::Button
            $curEdit = Find-Composer $nodes
            $curOldQuery = Get-LatestQuery $nodes
            if ($curToggle -and $curEdit -and (Is-Blank $curEdit) -and !$curOldQuery) {
                $toggleButton = $curToggle
            }
        }
        if (!$toggleButton) {
            $newChat = $null
            $sidebarExpanded = $false
            $expandPattern = [System.Windows.Automation.ExpandCollapsePattern]::Pattern
            try {
                for ($waitIdx = 0; $waitIdx -lt 20; $waitIdx++) {
                    $latestWin = [GeminiNative]::FindGeminiWindow()
                    if ($latestWin -ne [IntPtr]::Zero) { $script:window = $latestWin }
                    if (!(Get-Busy $nodes)) {
                        $curToggle = Find-Named $nodes $buttonNames $types::Button
                        $curEdit = Find-Composer $nodes
                        $curOldQuery = Get-LatestQuery $nodes
                        if ($curToggle -and $curEdit -and (Is-Blank $curEdit) -and !$curOldQuery) {
                            $toggleButton = $curToggle
                            break
                        }
                    }
                    $newChat = Find-Named $nodes $newNames $types::Hyperlink
                    if (!$newChat) { $newChat = Find-Named $nodes $newNames $types::Button }
                    if ($newChat) { break }
                    if (!$sidebarExpanded -and ($waitIdx -eq 0 -or $waitIdx -eq 6 -or $waitIdx -eq 12)) {
                        $openBtn = Find-Named $nodes @('打开边栏', '打开侧边栏', 'Open sidebar', 'Expand sidebar') $types::Button
                        if ($openBtn -and $openBtn.Current.IsEnabled) {
                            $pat = $null
                            try {
                                [GeminiNative]::AssertIsolated()
                                if ($openBtn.TryGetCurrentPattern($expandPattern, [ref]$pat)) {
                                    $pat.Expand()
                                } else {
                                    Invoke-Control $openBtn
                                }
                                $sidebarExpanded = $true
                                Start-Sleep -Milliseconds 350
                                $nodes = @(Get-Nodes)
                                $newChat = Find-Named $nodes $newNames $types::Hyperlink
                                if (!$newChat) { $newChat = Find-Named $nodes $newNames $types::Button }
                                if ($newChat) { break }
                            } catch {}
                        }
                    }
                    Start-Sleep -Milliseconds 500
                    $nodes = @(Get-Nodes)
                }
                if (!$toggleButton) {
                    if (!$newChat) { throw 'New chat control not found. Open the main Gemini window.' }
                    $previousUrl = (Get-Conversation $nodes).conversation
                    Invoke-Control $newChat
                }
            } finally {
                if ($sidebarExpanded) {
                    try {
                        $closeBtn = Find-Named @(Get-Nodes) @('关闭边栏', '关闭侧边栏', 'Close sidebar', 'Collapse sidebar') $types::Button
                        $pat = $null
                        if ($closeBtn -and $closeBtn.TryGetCurrentPattern($expandPattern, [ref]$pat)) {
                            [GeminiNative]::AssertIsolated()
                            $pat.Collapse()
                        }
                    } catch {}
                }
            }
            if (!$toggleButton) {
                $lastToggle = $null
                $lastEdit = $null
                $lastBlank = $false
                $lastOldQuery = $null
                for ($i = 0; $i -lt 40; $i++) {
                    Start-Sleep -Milliseconds 250
                    $nodes = @(Get-Nodes)
                    if (Get-Confirmation $nodes) { throw 'Gemini is awaiting confirmation.' }
                    $lastToggle = Find-Named $nodes $buttonNames $types::Button
                    $lastEdit = Find-Composer $nodes
                    $lastBlank = [bool]($lastEdit -and (Is-Blank $lastEdit))
                    $lastOldQuery = Get-LatestQuery $nodes
                    if ($lastToggle -and $lastEdit -and $lastBlank -and !$lastOldQuery) {
                        $toggleButton = $lastToggle
                        break
                    }
                    if ($i -eq 12) {
                        $retryNew = Find-Named $nodes $newNames $types::Hyperlink
                        if ($retryNew) {
                            try {
                                [GeminiNative]::AssertIsolated()
                                Invoke-Control $retryNew
                            } catch {}
                        }
                    }
                }
                if (!$toggleButton) {
                    $inDesk = 'unknown'
                    try { $inDesk = [GeminiNative]::ActiveInputDesktop() } catch {}
                    throw "A fresh Gemini $mode conversation could not be verified (nodes=$($nodes.Count) toggle=$([bool]$lastToggle) edit=$([bool]$lastEdit) blank=$lastBlank oldQuery=$([bool]$lastOldQuery) input=$inDesk). No prompt was sent."
                }
            }
        }
        # Fresh views may expose the mode control before its toggle is usable.
        # Re-read its state after each attempt. Never toggle an already-selected mode.
        $modeVerified=$false
        $toggledMode=$false
        for($i=0;$i -lt 8;$i++){
            if ($i -gt 0) { $nodes=@(Get-Nodes) }
            if (Get-Confirmation $nodes) { throw 'Gemini is awaiting confirmation.' }
            $toggleButton=Find-Named $nodes $buttonNames $types::Button
            if ($toggleButton -and $toggleButton.Current.IsEnabled) {
                try {
                    $toggle = Try-GetPattern $toggleButton ([System.Windows.Automation.TogglePattern]::Pattern)
                    if ($toggle) {
                        if ($toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) {
                            $modeVerified=$true
                            break
                        }
                        [GeminiNative]::AssertIsolated()
                        $toggle.Toggle()
                        $toggledMode=$true
                    }
                } catch [System.Management.Automation.MethodInvocationException] {
                    # A Chromium/UIA control can temporarily reject Toggle().
                    # The next iteration inspects the actual state before retrying.
                }
            }
            Start-Sleep -Milliseconds 500
        }
        if (!$modeVerified) {
            $nodes=@(Get-Nodes)
            $toggleButton=Find-Named $nodes $buttonNames $types::Button
            if (!$toggleButton -or !(Test-ToggleOn $toggleButton)) {
                throw "Could not switch Gemini to the requested $mode mode. No prompt was sent."
            }
        }
        if ($toggledMode) {
            Start-Sleep -Milliseconds 200
            $nodes = @(Get-Nodes)
            if (Get-Confirmation $nodes) { throw 'Gemini is awaiting confirmation.' }
            if (Get-LatestQuery $nodes) { throw 'The previous Gemini conversation is still selected. No prompt was sent.' }
            $toggleButton = Find-Named $nodes $buttonNames $types::Button
            if (!$toggleButton -or !(Test-ToggleOn $toggleButton)) {
                throw 'Could not verify the selected Gemini mode.'
            }
        }
        if ($requestedModel) {
            $chosen=Get-ModelOptions $requestedModel
            $selection.selected_model=$chosen.selected_model
            $nodes=@(Get-Nodes)
        } else {
            $selector=Find-ModelSelector $nodes
            if ($selector) {
                $selected=Get-ModelId $selector.Current.Name
                if ($selected) { $selection.selected_model=$selected }
            }
        }
        if ($folder) {
            $stateRoot = [IO.Path]::GetDirectoryName($RequestFile)
            $attachedCache = [IO.Path]::Combine($stateRoot, 'attached-folder.txt')
            $cachedFolder = ''
            if (Test-Path -LiteralPath $attachedCache) {
                try { $cachedFolder = (Get-Content -LiteralPath $attachedCache -Raw -Encoding UTF8).Trim() } catch {}
            }
            if ($cachedFolder -and $cachedFolder.Equals($folder, [StringComparison]::OrdinalIgnoreCase) -and (Test-FolderAttached $nodes $folder)) {
                # Exact same folder is already attached; skip redundant picker churn.
            } else {
                $allowRecentBasename = [bool]($cachedFolder -and $cachedFolder.Equals($folder, [StringComparison]::OrdinalIgnoreCase))
                Add-TaskFolder $folder $allowRecentBasename
                $nodes = @(Get-Nodes)
                if (!(Test-FolderAttached $nodes $folder)) {
                    throw "The requested folder was not visibly attached to the Gemini Task ($(Get-FolderAttachDiagnostics $nodes $folder)). No prompt was sent."
                }
                try { Set-Content -LiteralPath $attachedCache -Value $folder -Encoding UTF8 -NoNewline } catch {}
            }
        }
    }
    $edit = Find-Composer $nodes
    if (!$edit -or !(Is-Blank $edit)) { throw 'The new Gemini input is missing or contains a draft.' }
    # After attaching a folder or toggling modes, Angular/Quill can briefly re-mount the composer;
    # retry SetFocus + ValuePattern.SetValue to avoid transient COM exceptions.
    $valueSet = $false
    $lastSetError = $null
    for ($attempt = 0; $attempt -lt 6 -and !$valueSet; $attempt++) {
        try {
            if ($attempt -gt 0) {
                Start-Sleep -Milliseconds 200
                $nodes = @(Get-Nodes)
                $edit = Find-Composer $nodes
            }
            if (!$edit -or !$edit.Current.IsEnabled) {
                $lastSetError = 'The Gemini input box is temporarily unavailable.'
                continue
            }
            [GeminiNative]::AssertIsolated()
            try { $edit.SetFocus() } catch {}
            $valuePattern = Try-GetPattern $edit ([System.Windows.Automation.ValuePattern]::Pattern)
            if (!$valuePattern) { $lastSetError = 'The Gemini input does not expose the Value pattern.'; continue }
            $valuePattern.SetValue($prompt)
            $valueSet = $true
        } catch {
            $lastSetError = $_.Exception.Message
        }
    }
    if (!$valueSet) { throw "Could not write prompt into Gemini composer after retrying: $lastSetError" }
    $send = $null
    $expectedNorm = Normalize-Query $prompt
    $lastValLen = -1
    $lastMatched = $false
    $lastSendFound = $false
    $lastSendEnabled = $false
    for ($i = 0; $i -lt 40 -and !$send; $i++) {
        Start-Sleep -Milliseconds 150
        $nodes = @(Get-Nodes)
        $edit = Find-Composer $nodes
        $lastMatched = $false
        $lastValLen = -1
        if ($edit) {
            $val = Get-Value $edit
            $lastValLen = $val.Length
            $lastMatched = ((Normalize-Query $val) -ceq $expectedNorm)
        }
        $candidate = Find-Named $nodes @('发送', 'Send', 'Send message') $types::Button
        $lastSendFound = [bool]$candidate
        $lastSendEnabled = [bool]($candidate -and $candidate.Current.IsEnabled)
        if ($edit -and $lastMatched -and $lastSendEnabled) {
            $send = $candidate
            break
        }
        if (($i -eq 10 -or $i -eq 22) -and $edit) {
            [GeminiNative]::AssertIsolated()
            try { $edit.SetFocus() } catch {}
            if (!$lastMatched -and ((Is-Blank $edit) -or $lastValLen -eq 0)) {
                $retryValue = Try-GetPattern $edit ([System.Windows.Automation.ValuePattern]::Pattern)
                if ($retryValue) { try { $retryValue.SetValue($prompt) } catch {} }
            }
        }
    }
    if (!$send) {
        if ($edit) {
            try {
                [GeminiNative]::AssertIsolated()
                $clearValue = Try-GetPattern $edit ([System.Windows.Automation.ValuePattern]::Pattern)
                if ($clearValue) { $clearValue.SetValue('') }
            } catch {}
        }
        throw "The exact prompt could not be verified in Gemini (edit=$([bool]$edit) matched=$lastMatched valLen=$lastValLen promptLen=$($prompt.Length) sendFound=$lastSendFound sendEnabled=$lastSendEnabled). No send was attempted."
    }
    if ((Get-Confirmation $nodes) -or (!$reusing -and (Get-LatestQuery $nodes))) {
        throw 'Gemini changed views while preparing the message. No send was attempted.'
    }
    if ($requestedModel) {
        $selector=Find-ModelSelector $nodes
        if (!$selector -or (Get-ModelId $selector.Current.Name) -ne $requestedModel) {
            throw 'Gemini model mode changed before sending. No prompt was sent.'
        }
    }
    $priorUrl = (Get-Conversation $nodes).conversation
    if (!$reusing -and $priorUrl -and $priorUrl -ceq $previousUrl) {
        throw 'The previous conversation is still active. No send was attempted.'
    }
    Save-SendCheckpoint $(if ($jobId) { $jobId } else { $request.job_id }) $(if ($reusing) { '' } else { $previousUrl })
    $script:sendAttempted = $true
    Invoke-Control $send
    $acknowledged = $false
    $verifiedIdentity = $null
    $timer = [Diagnostics.Stopwatch]::StartNew()
    for ($i = 0; $i -lt 48; $i++) {
        Start-Sleep -Milliseconds 150
        $nodes = @(Get-Nodes)
        if (Get-Confirmation $nodes) { return (@{status='needs_confirmation'; message='Complete the Gemini task onboarding dialog to proceed.'} + $selection) }
        $isNewTurn = if ($reusing) { ((Get-QueryCount $nodes) -gt $priorQueryCount) -and (Query-Matches $nodes $prompt) } else { Query-Matches $nodes $prompt }
        if ($isNewTurn) {
            $acknowledged = $true
            $identity = Get-Conversation $nodes
            if ($reusing -and $identity.conversation -ceq $continueUrl) {
                $verifiedIdentity = $identity
                break
            }
            if (!$reusing -and $identity.conversation -and $identity.conversation -cne $priorUrl -and $identity.conversation -cne $previousUrl) {
                $verifiedIdentity = $identity
                break
            }
        }
        if ($acknowledged -and $timer.Elapsed.TotalSeconds -ge 2) { break }
    }
    if ($verifiedIdentity) {
        # Same-process fast-completion wait: avoids several cold pwsh/Roslyn boots for quick replies.
        $maxRunningEnv = 1
        [void][int]::TryParse([string]$env:GEMINI_BRIDGE_MAX_RUNNING, [ref]$maxRunningEnv)
        $fastWaitSeconds = if ($script:persistentMode -and $maxRunningEnv -gt 1) { 0.5 } elseif ($script:persistentMode) { 3 } else { 15 }
        $fastTimer = [Diagnostics.Stopwatch]::StartNew()
        while ($fastTimer.Elapsed.TotalSeconds -lt $fastWaitSeconds) {
            if (Get-Confirmation $nodes) { return (@{status='needs_confirmation'; message='Complete the Gemini task onboarding dialog to proceed.'} + $verifiedIdentity + $selection) }
            $hasNewBody = (!$reusing) -or ((Get-LatestBodyIndex $nodes) -gt $priorBodyIndex)
            if ($hasNewBody -and !(Get-Busy $nodes)) {
                $fastResp = Get-Response $nodes
                if ($fastResp) {
                    return (@{status='completed'; answer=$fastResp} + $verifiedIdentity + $selection)
                }
            }
            Start-Sleep -Milliseconds 350
            $nodes = @(Get-Nodes)
            $currentId = Get-Conversation $nodes
            if ($currentId.conversation -and $currentId.conversation -cne $verifiedIdentity.conversation) {
                return (@{status='running'} + $verifiedIdentity + $selection)
            }
        }
        return (@{status='running'} + $verifiedIdentity + $selection)
    }
    if ($acknowledged) { return (@{status='running'} + $selection) }
    return (@{status='submission_unknown'; message='Gemini was instructed to send, but the new query was not yet visible. Check this job before retrying.'} + $selection)
}

function Stop-JobView([string]$prompt, [string]$mode, [string]$conversation) {
    if (!$conversation) { return @{status='unavailable'; message='No verified conversation address. Stop was not clicked.'} }
    $view = Get-JobView $prompt $mode $conversation
    if ($view.status -eq 'unavailable' -and $view.reason -eq 'conversation_switch_failed') {
        return @{status='detached'; reason='session_changed'; message='The previous Gemini conversation could not be verified after retrying. Local tracking was released. The original request may still execute in Gemini.'}
    }
    if ($view.status -eq 'unavailable' -and $view.reason -eq 'confirmation_in_other_conversation') {
        return @{status='detached'; reason='confirmation_in_other_conversation'; message='Stop was not clicked. Another conversation is awaiting confirmation in Gemini. Local tracking was released; the original request may still execute in Gemini.'}
    }
    if ($view.status -ne 'running') { return $view }
    $nodes = @(Get-Nodes)
    $current = Get-Conversation $nodes
    if (($view.conversation -and $current.conversation -cne $view.conversation) -or !(Query-Matches $nodes $prompt)) {
        return @{status='unavailable'; message='The conversation changed during cancellation. Check the job again.'}
    }
    $stop = Find-Named $nodes @('停止回答', 'Stop response', 'Stop generating', '停止任务', 'Stop task') $types::Button
    if (!$stop) { return (@{status='running'; message='The job has no available Gemini stop control.'} + (Get-Conversation $nodes)) }
    if (!$stop.Current.IsEnabled) { return (@{status='cancellation_pending'; message='Gemini stop is disabled while the request is being handled.'} + (Get-Conversation $nodes)) }
    Invoke-Control $stop
    $confirmClicks = 0
    $lastConfirmIter = -10
    for ($i = 0; $i -lt 28; $i++) {
        Start-Sleep -Milliseconds 250
        $nodes = @(Get-Nodes)
        $confirmCancel = Find-CancelResponseConfirm $nodes
        if ($confirmCancel -and $confirmCancel.Current.IsEnabled -and $confirmClicks -lt 2 -and ($i - $lastConfirmIter) -ge 3) {
            Invoke-Control $confirmCancel
            $confirmClicks++
            $lastConfirmIter = $i
            Start-Sleep -Milliseconds 300
            continue
        }
        $identity = Get-Conversation $nodes
        if ($current.conversation -and $identity.conversation -cne $current.conversation) { continue }
        if ((Query-Matches $nodes $prompt) -and !(Get-Busy $nodes) -and !(Get-Confirmation $nodes)) {
            return (@{status='cancelled'; message='The Gemini stop control was invoked and generation is no longer active.'} + $identity)
        }
    }
    return @{status='cancellation_pending'; message='The stop control was invoked. Gemini has not confirmed that it stopped yet.'}
}

function Detach-JobView([string]$prompt) {
    # Older MCP processes still request this action. Never navigate another window.
    return @{status='detached'; message='Local tracking was released. Gemini may still retain or execute the original request.'}
}

function Confirm-TaskOnboarding {
    $root=Get-Root
    $dialog=$root.FindFirst($scope,[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty,'Spark onboarding'))
    if(!$dialog){throw 'The exact Gemini Task onboarding dialog is not present.'}
    if ($script:nodeCacheRequest) {
        $pop = $script:nodeCacheRequest.Activate()
        try { $dialogNodes = @($dialog.FindAll($scope, $condition)) }
        finally { $pop.Dispose() }
    } else {
        $dialogNodes = @($dialog.FindAll($scope, $condition))
    }
    $names = @($dialogNodes | ForEach-Object { (Get-NodeProps $_).Name })
    $chinese=('将任务交给 Gemini' -in $names -and '监督敏感任务' -in $names -and ($names -match 'Gemini 可能会与第三方共享信息'))
    $english=('Delegate tasks to Gemini' -in $names -and ($names -match 'Supervise sensitive tasks|Oversee sensitive tasks') -and ($names -match 'share information with third parties'))
    if(!$chinese -and !$english){throw 'The displayed terms do not match the known Gemini Task onboarding disclosure.'}
    $button=Find-Named $dialogNodes @('继续','Continue') $types::Button
    Invoke-Control $button
    return @{status='running';message='Gemini Task first-use onboarding accepted; polling can continue.'}
}

function Get-QuotaInfo($initialNodes = $null) {
    $nodes = if ($null -ne $initialNodes) { $initialNodes } else { @(Get-Nodes) }
    $nodes = @(Wait-AuthSettled $nodes -MaxAttempts 20)
    if (Get-Login $nodes) { return @{status='needs_login'; message='Gemini requires Google sign-in.'} }
    if (Get-LoginPending $nodes) { return @{status='authorization_pending'; message='Gemini authorization is pending.'} }
    if (Get-Busy $nodes) { return @{status='busy'; reason='active_job'; message='Gemini is busy; cannot open Usage limits right now.'} }
    $existing = Find-Composer $nodes
    if ($existing -and !(Is-Blank $existing)) { return @{status='busy'; reason='unsent_draft'; message='Gemini has an unsent draft; cannot open Usage limits.'} }

    $navigated = $false
    $openedSidebar = $false
    $settings = $null
    for ($i = 0; $i -lt 10 -and !$settings; $i++) {
        if ($i -gt 0) {
            Start-Sleep -Milliseconds 300
            $nodes = @(Get-Nodes)
        }
        $settings = Find-Named $nodes @('设置', 'Settings') $types::Button -OutsideMessages
    }
    if (!$settings) {
        $sidebarToggle = Find-Named $nodes @('打开边栏', '打开侧边栏', '展开边栏', 'Open sidebar', 'Expand sidebar', 'Navigation menu', '主菜单') $types::Button -OutsideMessages
        if ($sidebarToggle) {
            try {
                [GeminiNative]::AssertIsolated()
                Invoke-Control $sidebarToggle
                $openedSidebar = $true
                for ($i = 0; $i -lt 8 -and !$settings; $i++) {
                    Start-Sleep -Milliseconds 250
                    $nodes = @(Get-Nodes)
                    $settings = Find-Named $nodes @('设置', 'Settings') $types::Button -OutsideMessages
                }
            } catch {}
        }
    }
    if (!$settings) { return @{status='unavailable'; reason='settings_not_found'; message='Gemini Settings control not found.'} }
    try {
        [GeminiNative]::AssertIsolated()
        Expand-Control $settings
        $menuItem = $null
        for ($i = 0; $i -lt 16 -and !$menuItem; $i++) {
            Start-Sleep -Milliseconds 125
            $menuItem = Find-Named @(Get-Nodes) @('用量限额', 'Usage limits', 'Usage & limits', 'Limits') $types::MenuItem
        }
        if (!$menuItem) {
            return @{status='unavailable'; reason='quota_menu_not_found'; message='Gemini Settings did not expose Usage limits.'}
        }
        [GeminiNative]::AssertIsolated()
        Invoke-Control $menuItem
        $navigated = $true

        $currentRaw = ''
        $weeklyRaw = ''
        $plan = ''
        $extraUsage = ''
        $updated = ''
        for ($attempt = 0; $attempt -lt 32; $attempt++) {
            Start-Sleep -Milliseconds 200
            $pageNodes = @(Get-Nodes)
            foreach ($n in $pageNodes) {
                try {
                    $c = Get-NodeProps $n
                    $name = ($c.Name -replace '\r|\n', ' ').Trim()
                    if (!$name) { continue }
                    if ($c.ControlType -eq $types::ListItem) {
                        if ($name -match '^(当前用量|Current usage|Session limit|5-hour)') { $currentRaw = $name }
                        elseif ($name -match '^(每周限额|Weekly limit|Weekly usage)') { $weeklyRaw = $name }
                        elseif ($name -match '^(额外用量|Extra usage)') { $extraUsage = $name }
                    } elseif ($c.ControlType -eq $types::Text) {
                        if ($name -in @('PRO', 'ULTRA', 'FREE', 'PLUS', 'Pro', 'Ultra', 'Free', 'Plus') -and !$plan) { $plan = $name }
                        elseif ($name -match '刚刚更新|分钟前更新|Updated|Just updated' -and !$updated) { $updated = $name }
                    }
                } catch [System.Windows.Automation.ElementNotAvailableException] {}
            }
            if ($currentRaw -and $weeklyRaw) { break }
        }
        if (!$currentRaw -and !$weeklyRaw) {
            return @{status='unavailable'; reason='quota_ui_not_exposed'; message='Gemini Usage limits page did not expose cycle items.'}
        }
        $parseCycle = {
            param([string]$raw)
            $used = $null
            $reset = ''
            if ($raw -match '(\d{1,3})\s*%') { $used = [int]$matches[1] }
            if ($raw -match '(?:重置时间[:：]\s*|Resets?\s*(?:at\s*)?)([^\r\n]+?)(?:已使用|used|$)') {
                $reset = $matches[1].Trim()
            }
            return @{raw=$raw; used_percent=$used; reset_raw=$reset}
        }
        return @{
            status = 'ready'
            plan = $plan
            updated = $updated
            extra_usage = $extraUsage
            five_hour = (& $parseCycle $currentRaw)
            weekly = (& $parseCycle $weeklyRaw)
        }
    } finally {
        if ($navigated) {
            try {
                # Only click the Usage limits Done/Back control — never a window Close button.
                $doneBtn = Find-Named @(Get-Nodes) @('完成', 'Done', '返回', 'Back') $types::Button
                if ($doneBtn) {
                    [GeminiNative]::AssertIsolated()
                    Invoke-Control $doneBtn
                }
                $composer = $null
                for ($i = 0; $i -lt 12 -and !$composer; $i++) {
                    Start-Sleep -Milliseconds 250
                    $composer = Find-Composer @(Get-Nodes)
                }
                if (!$composer) {
                    $curNodes = @(Get-Nodes)
                    if (!(Get-Busy $curNodes)) {
                        $newChatBtn = Find-Named $curNodes @('发起新对话', 'New chat') $types::Hyperlink
                        if ($newChatBtn) {
                            [GeminiNative]::AssertIsolated()
                            Invoke-Control $newChatBtn
                            for ($i = 0; $i -lt 8 -and !$composer; $i++) {
                                Start-Sleep -Milliseconds 250
                                $composer = Find-Composer @(Get-Nodes)
                            }
                        }
                    }
                }
            } catch {}
        }
    }
}

function Shutdown-Isolated($initialNodes = $null) {
    $nodes = if ($null -ne $initialNodes) { $initialNodes } else { @(Get-Nodes) }
    $edit=Find-Composer $nodes
    if ((Get-Busy $nodes) -or (Get-Confirmation $nodes) -or ($edit -and !(Is-Blank $edit))) {
        throw 'Gemini is busy, waiting for confirmation, or contains an unsent draft.'
    }
    [GeminiNative]::CloseGeminiWindow($script:window)
    return @{status='shutdown_requested'}
}

function Get-WindowInventory {
    # Read-only window inventory for the probe: every visible top-level Gemini
    # window on the isolated desktop, one record per window. Main-size windows
    # (the size rule of FindGeminiWindow) also get their control tree read and
    # summarised; smaller windows are helper surfaces. No click, no focus
    # change, no navigation happens here.
    [GeminiNative]::AssertIsolated()
    $bridgeWindow = [GeminiNative]::FindGeminiWindow()
    $windows = @()
    foreach ($row in [GeminiNative]::ListGeminiWindows()) {
        $handle = [IntPtr][long]$row[0]
        $width = [int]$row[6]
        $height = [int]$row[7]
        $entry = @{
            handle = [long]$row[0]
            title = [string]$row[1]
            pid = [int]$row[2]
            class = [string]$row[3]
            rect = @{ left = [int]$row[4]; top = [int]$row[5]; width = $width; height = $height }
            bridge_window = ($handle -eq $bridgeWindow)
            tree_read = $false
            node_count = 0
            conversation_documents = 0
            conversation_refs = @()
            has_input_control = $false
            busy = $false
            error = ''
        }
        if ($width -ge 700 -and $height -ge 600) {
            try {
                $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
                $pop = $script:nodeCacheRequest.Activate()
                try { $nodes = @($root.FindAll($scope, $condition)) }
                finally { $pop.Dispose() }
                $summary = Get-WindowSummary $nodes
                $entry.tree_read = $true
                $entry.node_count = $summary.node_count
                $entry.conversation_documents = $summary.conversation_documents
                $entry.conversation_refs = $summary.conversation_refs
                $entry.has_input_control = $summary.has_input_control
                $entry.busy = $summary.busy
            } catch {
                $entry.error = $_.Exception.Message
            }
        }
        $windows += $entry
    }
    return @{status='ok'; desktop='MulticaGemini'; windows=$windows}
}

function Invoke-DesktopAction($request) {
    $script:window = [IntPtr]::Zero
    $script:sendAttempted = $false
    try {
        [GeminiNative]::AssertIsolated()
        # The window inventory is answered before any window connection, so it
        # never reports needs_start and never waits for a chat tree.
        if ($request.action -eq 'list_windows') { return Get-WindowInventory }
        if ([GeminiNative]::FindGeminiWindow() -eq [IntPtr]::Zero -and !(Get-Process -Name Gemini -ErrorAction SilentlyContinue)) {
            return @{status='needs_start';isolated=$true}
        }
        $nodes = @(Connect-Desktop)
        switch ($request.action) {
            'status' {
                $nodes = @(Wait-AuthSettled $nodes -MaxAttempts 20 -RequireComposer)
                $availability = if (Get-Login $nodes) { 'needs_login' } elseif (Get-LoginPending $nodes) { 'authorization_pending' } elseif (Get-Confirmation $nodes) { 'needs_confirmation' } elseif (Find-Composer $nodes) { 'ready' } else { 'not_ready' }
                return @{status=$availability; application='Gemini Desktop'; busy=[bool](Get-Busy $nodes); confirmation=[bool](Get-Confirmation $nodes); accessible=$true; isolated=$true; desktop='MulticaGemini'; inputDesktop=[GeminiNative]::ActiveInputDesktop()}
            }
            'authorize' {
                $nodes = @(Wait-AuthSettled $nodes -MaxAttempts 16 -RequireComposer)
                $login=Get-Login $nodes
                if (!$login) {
                    if (Get-LoginPending $nodes) { return @{status='authorization_pending';message='The official Google browser authorization is still waiting for its callback.';isolated=$true} }
                    return @{status='not_needed';message='The Gemini sign-in button is not present. Check status.';isolated=$true}
                }
                Invoke-Control $login
                return @{status='authorization_started';message='Gemini has started its official Google sign-in. Complete any account or consent prompt in Chrome, then check status.';isolated=$true}
            }
            'list_models' {
                $nodes = @(Wait-AuthSettled $nodes -MaxAttempts 20 -RequireComposer)
                return Get-ModelOptions '' $nodes
            }
            'quota' { return Get-QuotaInfo $nodes }
            'submit' { return Submit-Prompt $request.prompt $request.mode $request.model $request.folder ([string]$request.continue_conversation) ([string]$request.job_id) $nodes }
            'poll' { return Get-JobView $request.prompt $request.mode $request.conversation $nodes }
            'stop' { return Stop-JobView $request.prompt $request.mode $request.conversation }
            'detach' { return Detach-JobView $request.prompt }
            'confirm_task_onboarding' { return Confirm-TaskOnboarding }
            'shutdown' { return Shutdown-Isolated $nodes }
            default { throw 'Unknown desktop action.' }
        }
    } catch {
        $status = if ($script:sendAttempted) { 'submission_unknown' } else { 'error' }
        return @{status=$status;message=$_.Exception.Message}
    }
}

function Write-ResultAtomic([string]$path, $payload) {
    $tmp = "$path.tmp"
    [IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Compress -Depth 8))
    [IO.File]::Move($tmp, $path, $true)
}

if ($script:persistentMode) {
    $readyFile = [IO.Path]::Combine($WorkerDir, "worker-$WorkerId.ready")
    $reqPath = [IO.Path]::Combine($WorkerDir, "worker-$WorkerId.req.json")
    $resPath = [IO.Path]::Combine($WorkerDir, "worker-$WorkerId.res.json")
    try {
        [GeminiNative]::AssertIsolated()
        $readyTmp = "$readyFile.tmp"
        [IO.File]::WriteAllText($readyTmp, 'ready')
        [IO.File]::Move($readyTmp, $readyFile, $true)
        $idleSw = [Diagnostics.Stopwatch]::StartNew()
        $parentSw = [Diagnostics.Stopwatch]::StartNew()
        while ($true) {
            if (Test-Path -LiteralPath $reqPath) {
                $rawReq = ''
                try {
                    $rawReq = [IO.File]::ReadAllText($reqPath)
                } finally {
                    Remove-Item -LiteralPath $reqPath -Force -ErrorAction SilentlyContinue
                }
                if ($rawReq) {
                    $request = $null
                    try {
                        $request = Read-BridgeRequest $rawReq
                    } catch {
                        Write-ResultAtomic $resPath @{status='error';message=$_.Exception.Message}
                        $idleSw.Restart()
                        continue
                    }
                    if ($request.action -eq 'worker_exit') {
                        Write-ResultAtomic $resPath @{status='exited'}
                        break
                    }
                    $result = Invoke-DesktopAction $request
                    Write-ResultAtomic $resPath $result
                    $idleSw.Restart()
                    if ($request.action -eq 'shutdown') { break }
                    continue
                }
            }
            if ($idleSw.Elapsed.TotalSeconds -ge $IdleTimeoutSeconds) { break }
            if ($ParentPid -gt 0 -and $parentSw.Elapsed.TotalMilliseconds -ge 1000) {
                try { $null = [System.Diagnostics.Process]::GetProcessById($ParentPid) } catch { break }
                $parentSw.Restart()
            }
            Start-Sleep -Milliseconds 20
        }
    } finally {
        foreach ($f in @($readyFile, "$readyFile.tmp", "$resPath.tmp")) {
            if (Test-Path -LiteralPath $f) {
                Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
            }
        }
    }
} else {
    if (!$RequestFile -or !$ResultFile) {
        throw 'RequestFile and ResultFile are required in one-shot mode.'
    }
    try {
        [GeminiNative]::AssertIsolated()
        $request = Read-BridgeRequest ([IO.File]::ReadAllText($RequestFile))
        $result = Invoke-DesktopAction $request
        [IO.File]::WriteAllText($ResultFile, ($result | ConvertTo-Json -Compress -Depth 8))
    } catch {
        $status = if ($script:sendAttempted) { 'submission_unknown' } else { 'error' }
        [IO.File]::WriteAllText($ResultFile, (@{status=$status;message=$_.Exception.Message} | ConvertTo-Json -Compress -Depth 4))
    }
}
