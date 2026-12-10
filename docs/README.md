# Winfinder 文件

| 文件 | 用途 | 狀態 |
| --- | --- | --- |
| [異動紀錄](sdlc/changes.md) | CHG-001～012 與影響分析 | 已記錄 |
| [缺陷紀錄](sdlc/test/defects.md) | BUG-001～015 與回歸證據 | BUG-002～006、008、009 VERIFIED；實際 IME 與原生新增選單保留人工確認 |
| [RUN-002](sdlc/test/reports/RUN-002.md) | 上一輪 Windows 建置與外框檢查 | 已記錄 |
| [RUN-003](sdlc/test/reports/RUN-003.md) | 互動、競態、預覽、終端機與原生可見性檢查 | 自動化通過；限制見報告 |

本輪為 C 類缺陷與測試修正，未建立或修改 PRD、SRS、SDD 需求與設計 ID。

CHG-008：Windows 右鍵選單調整為傳統完整選單；[RUN-004](sdlc/test/reports/RUN-004.md) 自動化驗證通過。

[CHG-009 異動計畫](sdlc/changes/CHG-009.md)：Windows Shell 優先與 Explorer 互動對齊；進行中，第一批已驗證，其餘仍開放。

CHG-009 第一切片已通過 [RUN-005](sdlc/test/reports/RUN-005.md)：原生預覽優先、非同步請求及直欄選取修正；Office 實機、核心檔案操作與全面互動相容仍未完成。缺陷 BUG-010～013 及限制見缺陷紀錄。

[v0.3.59 更新說明](sdlc/releases/v0.3.59.md)：第一批修正已發布；PPT 實機及其餘核心操作仍待完成。

[RUN-006](sdlc/test/reports/RUN-006.md) 記錄右側預覽窗格。 [RUN-007](sdlc/test/reports/RUN-007.md) 記錄直欄 PowerPoint 預覽修正與驗證。

[RUN-008](sdlc/test/reports/RUN-008.md) 記錄投影片預覽逾時修正。

[RUN-010](sdlc/test/reports/RUN-010.md) 記錄 Winfinder 檔案拖曳、視窗順序與原生檔案投放的 Windows 驗證。

[RUN-011](sdlc/test/reports/RUN-011.md) 記錄直欄固定預覽寬度與水平捲動修正（CHG-015、BUG-017）。

[CHG-016](sdlc/changes/CHG-016.md) 記錄 Claude Code／Codex CLI 快速啟動及終端機留白；驗證記錄見 [RUN-012](sdlc/test/reports/RUN-012.md)。

[v0.3.64 更新說明](sdlc/releases/v0.3.64.md)：本機 AI CLI 快速啟動、終端機留白與直欄固定預覽窗格已發布。

[CHG-017](sdlc/changes/CHG-017.md) 記錄欄寬繼承及全域設定；[RUN-013](sdlc/test/reports/RUN-013.md) 驗證記錄。

[v0.3.65 更新說明](sdlc/releases/v0.3.65.md)：直欄寬度繼承及 200px 預設已發布。

[v0.3.66 更新說明](sdlc/releases/v0.3.66.md)：原生背景右鍵選單缺少檔案總管檢視命令已修正並發布。

[CHG-020](sdlc/changes/CHG-020.md) 記錄分頁左右分組與鎖定；[RUN-015](sdlc/test/reports/RUN-015.md) 記錄終端機換行（BUG-019）及分頁驗證。

[v0.3.67 更新說明](sdlc/releases/v0.3.67.md)：分頁左右分組、鎖定與 Shift+Enter 終端機換行修正已發布。

[RUN-017](sdlc/test/reports/RUN-017.md)：拖放 UI 回應性與 IME 組字驗證。 [CHG-024](sdlc/changes/CHG-024.md)：記憶體與資源生命週期深度排查。

[RUN-018](sdlc/test/reports/RUN-018.md) 記錄非功能性修正 Windows 驗證及預覽生命週期壓力測試。

[RUN-019](sdlc/test/reports/RUN-019.md)：終端機右鍵單次貼上與完整 Windows 回歸。

[v0.3.68 更新說明](sdlc/releases/v0.3.68.md)：非功能性穩定性修正、終端機關閉確認、IME 游標與右鍵單次貼上已發布。

[RUN-020](sdlc/test/reports/RUN-020.md)：CHG-026 路徑列上移與 Windows 完整回歸驗證。

[v0.3.69 更新說明](sdlc/releases/v0.3.69.md)：路徑列移至上方已發布。

[CHG-027](sdlc/changes/CHG-027.md)：長路徑的自動中間折疊與隱藏父階導航。

[RUN-021](sdlc/test/reports/RUN-021.md)：CHG-027 路徑列自動折疊、縮放及隱藏項目導航完整 Windows 回歸。

[CHG-028](sdlc/changes/CHG-028.md)：底部終端機面板與 AI Coding 路徑快速插入。

[RUN-022](sdlc/test/reports/RUN-022.md)：CHG-028 的 61 項 JavaScript 測試、Rust 及真實 Windows 完整回歸驗證。

[v0.3.70 更新說明](sdlc/releases/v0.3.70.md)：底部 Terminal 面板、可自訂 AI 路徑插入及長路徑自動折疊已發布。
