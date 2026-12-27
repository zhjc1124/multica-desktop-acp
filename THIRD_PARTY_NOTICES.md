# Third-Party Notices

`multica-desktop-acp` builds on and credits the following MIT-licensed upstream projects, now integrated with Windows desktop isolation and Multica ACP harness enhancements:

1. **`@magpie-community/opencode-doubao-work-auth` (via `components/doubao-acp`)**
   - License: MIT License
   - Upstream sources and provenance are preserved in `components/doubao-acp/LICENSE`, `components/doubao-acp/NOTICE.md`, and `components/doubao-acp/reference/doubao-work-source/`.
   - Enhancements in this repository: Win32 isolated desktop launch (`desktop_isolation/win32.py`), per-turn `workId` cross-process dialog reuse, reduced CDP wait latency, and clean `local` mode defaults (`--mode local --project multica --permit full`).

2. **`Uderwood-TZ/gemini-desktop-bridge` (via `components/gemini-desktop-bridge`)**
   - License: MIT License (`Copyright (c) 2026 Gemini Desktop Bridge contributors`)
   - See `components/gemini-desktop-bridge/LICENSE`.
   - Enhancements in this repository: Windows `app-1.29.3` isolated desktop support (`CodexGeminiIsolated`), pure Win32 `#32770` folder picker selection/switching, structured UIA-to-Markdown response extraction (`Convert-BodyToMarkdown`), UTF-8 safe direct Python invocation, cross-process scope dialog reuse, and 5-hour/weekly quota window parsing.
