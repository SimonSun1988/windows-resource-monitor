# Windows Resource Monitor Widget / Windows 資源監控小工具

![License](https://img.shields.io/badge/license-MIT-blue.svg) ![Platform](https://img.shields.io/badge/platform-Windows-0078D6.svg) ![Electron](https://img.shields.io/badge/built%20with-Electron-47848F.svg) [![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/simonsun)

![Widget Screenshot](assets/screenshot.png)

**[English]**
This frameless Electron widget monitors Windows system resources in real time on a transparent dark-glass surface. It tracks CPU, physical RAM, multiple GPUs, network traffic, and disk volumes every 2 seconds while visible.

**[繁體中文]**
基於 Electron 開發的無邊框半透明深色毛玻璃桌面小工具，可在 Windows 桌面上即時監控系統資源。視窗顯示時每 2 秒更新一次 CPU、實體記憶體（RAM）、多張顯示卡（GPU）、網路流量與硬碟空間。

---

## 📅 Changelog (v1.1.1) / 更新日誌

### 🇬🇧 English
*   **Network Monitoring**: Tracks live download and upload speeds plus cumulative traffic across active interfaces.
*   **Multi-GPU & Direct NVIDIA Polling**: Applies vendor colors for NVIDIA, AMD, and Intel GPUs. Queries `nvidia-smi` directly on NVIDIA hosts.
*   **Disk Cards & 15s Cache**: Shows usage and capacity for volumes over `1 GB` with an amber-gold bar and a 15-second cache.
*   **300x800 Minimum Size & Responsive Grid**: Sets the minimum widget size to `300x800` and switches to a multi-column grid at widths `>= 420px`.
*   **Idle Polling Pause**: Pauses metric polling automatically while the widget hides in the system tray.
*   **Task Scheduler Auto-Start**: Registers the `WindowsResourceMonitorAutoStart` startup task (`/SC ONLOGON /RL HIGHEST`) for NSIS and Portable builds without UAC prompts at sign-in.

### 🇹🇼 繁體中文
*   **網路流量監控**：即時顯示下載與上傳速率，並統計累計下載與上傳流量。
*   **多顯示卡與 NVIDIA 直接查詢**：依 NVIDIA、AMD、Intel 套用廠牌識別色。偵測到 NVIDIA 顯示卡時，主行程會直接呼叫 `nvidia-smi` 讀取負載、溫度與顯示卡記憶體（VRAM）資料，每張卡片顯示型號、使用率與溫度（不顯示 VRAM）。
*   **硬碟卡片與 15 秒快取**：改用琥珀金配色顯示大於 `1 GB` 磁碟區的使用率、已用空間與總容量，並加上 15 秒快取降低查詢開銷。
*   **視窗最小尺寸與響應式多欄排版**：最小與預設視窗尺寸調整為 `300x800`，視窗寬度達 `420px` 以上時自動切換為多欄網格排版。
*   **背景自動暫停輪詢**：小工具隱藏至系統匣時自動暫停硬體輪詢，減少背景資源占用。
*   **工作排程器開機啟動**：在 Windows 工作排程器註冊 `WindowsResourceMonitorAutoStart`（`/SC ONLOGON /RL HIGHEST`），支援 NSIS 安裝版與免安裝版（Portable `.exe`），登入時以最高權限啟動且不跳出 UAC 提示視窗。

---

## ✨ Features / 功能特色

### 🇬🇧 English
*   **CPU & Physical RAM**: Shows CPU load, temperature, model, and physical core count (pulses red above `85%`). Shows used and total physical RAM.
*   **Multi-GPU Telemetry**: Shows utilization, temperature, and model on each GPU card with NVIDIA, AMD, and Intel color accents. On NVIDIA hosts, the main process also queries VRAM from `nvidia-smi`, though the card does not show VRAM.
*   **Network & Disk Metrics**: Shows live download and upload speeds plus cumulative traffic. Shows volumes over `1 GB` with an amber-gold indicator and a `15s` cache.
*   **Layout & Resize**: Drag the header to move the widget. Drag the bottom-right corner to resize (minimum `300x800`, multi-column grid at `>= 420px`).
*   **Opacity & High Contrast**: Drag the slider to adjust opacity from `10%` to `100%` (default `90%`). Below `60%`, the widget switches to high-contrast text.
*   **System Tray Behavior**: Click `×` to hide the widget to the system tray. Metric polling pauses while hidden. Right-click the system tray icon, then select `Quit` to exit.
*   **Administrator Startup Task**: Requires `requireAdministrator` to read hardware temperature sensors. The header switch registers `WindowsResourceMonitorAutoStart` in Windows Task Scheduler (`/SC ONLOGON /RL HIGHEST`) to start at sign-in without a UAC prompt. Supports both the NSIS installer and the Portable `.exe` via `PORTABLE_EXECUTABLE_FILE`.
*   **Debug Drawer**: Click `>_` to toggle the debug drawer. Press `Esc` to close it. Pass `--debug` or set `DEBUG=1` to include IPC logs from the main process.

### 🇹🇼 繁體中文
*   **CPU 與實體記憶體**：顯示 CPU 使用率、溫度、處理器型號與實體核心數（使用率超過 `85%` 時閃爍紅燈警示），以及實體記憶體（RAM）已用與總容量。
*   **多顯示卡監控**：支援多張顯示卡，依 NVIDIA、AMD、Intel 顯示不同廠牌識別色，每張卡片顯示使用率、溫度與型號。NVIDIA 環境下，主行程會直接查詢 `nvidia-smi` 取得負載、溫度與顯示卡記憶體（VRAM）資料（卡片不顯示 VRAM）。
*   **網路與硬碟狀態**：即時統計總網速、下載（`DL`）與上傳（`UL`）速率及累計流量。自動列出容量大於 `1 GB` 的硬碟磁碟區，以琥珀金進度條顯示使用率與容量（每 `15` 秒更新快取）。
*   **拖曳移動與多欄縮放**：按住頂部標題列可任意移動位置，拖曳右下角控制點可調整視窗大小（最小尺寸 `300x800`，寬度 `>= 420px` 時自動轉為多欄排版）。
*   **透明度與高對比文字**：拖曳標題列滑桿可在 `10%` 至 `100%` 之間調整背景不透明度（預設 `90%`），低於 `60%` 時自動切換為高對比白色文字。
*   **系統匣常駐與自動省電**：點擊右上角 `×` 會將小工具隱藏至系統匣（不占用工作列）並自動暫停背景輪詢。點擊系統匣圖示可重新顯示視窗，對圖示按右鍵選取 `Quit` 即可完全退出。
*   **系統管理員權限與開機啟動**：程式要求系統管理員權限（`requireAdministrator`）以讀取硬體溫度感測器。開啟標題列的開機啟動開關後，會在 Windows 工作排程器建立 `WindowsResourceMonitorAutoStart` 工作（`/SC ONLOGON /RL HIGHEST`），登入時直接啟動不跳 UAC 視窗，並透過 `PORTABLE_EXECUTABLE_FILE` 同時支援安裝版與免安裝版 `.exe`。
*   **除錯抽屜面板**：點擊標題列的 `>_` 按鈕可開關除錯紀錄抽屜（按 `Esc` 關閉）。啟動時加上 `--debug` 參數或設定環境變數 `DEBUG=1`，即可一併接收主行程 IPC 除錯紀錄。

---

## 🚀 Installation / 安裝教學

### 🇬🇧 English
1.  Download the NSIS installer (`ResourceMonitor Setup 1.1.1.exe`) or Portable `.exe` from the **[Releases](https://github.com/SimonSun1988/windows-resource-monitor/releases)** page.
2.  Run the executable. Accept the Windows administrator prompt (`requireAdministrator`).
3.  The widget opens on your desktop at `300x800`. Click `×` to hide the widget to the system tray.
4.  Right-click the system tray icon. Select `Quit` to exit the widget.

### 🇹🇼 繁體中文
1.  前往 **[Releases](https://github.com/SimonSun1988/windows-resource-monitor/releases)** 頁面下載最新的安裝版（`ResourceMonitor Setup 1.1.1.exe`）或免安裝版 `.exe`。
2.  執行下載的 `.exe` 檔，並在 Windows 權限提示視窗允許以系統管理員身分執行（讀取溫度感測器所需）。
3.  小工具會以 `300x800` 尺寸顯示在桌面上，點擊右上角 `×` 可隱藏至系統匣。
4.  若要完全關閉程式，請對右下角系統匣圖示按右鍵並點選 `Quit`。

---

## 🛠️ Development / 開發指南

### Prerequisites / 前置需求
*   Windows 10 / Windows 11
*   Node.js `v20+` recommended / 建議使用 Node.js `v20+`
*   `npm`

### Build Locally / 本機建置

```bash
# Clone the repository / 複製專案
git clone https://github.com/SimonSun1988/windows-resource-monitor.git

# Enter the project directory / 進入專案目錄
cd windows-resource-monitor

# Install dependencies / 安裝相依套件
npm install

# Start in development mode / 啟動開發模式
npm run start

# Start with main-process IPC debug logs / 啟動並輸出主行程 IPC 除錯紀錄
npx electron . --debug

# Build Windows NSIS installer and Portable .exe (keeps current version) / 建置 Windows 安裝版與免安裝版 .exe（不變更版號）
npx electron-builder --win

# Increment patch version and run electron-builder / 遞增 patch 版號並執行打包
npm run dist
```

**[English]**
*   Run `npx electron-builder --win` to build the Windows NSIS installer and Portable `.exe` in `dist/` without changing `package.json`.
*   Run `npm run dist` only when you want to increment the patch version in `package.json` before building.
*   Set `DEBUG=1` or pass `--debug` at startup to send IPC logs from the main process to the `>_` drawer.

**[繁體中文]**
*   執行 `npx electron-builder --win` 可直接在 `dist/` 產出 Windows NSIS 安裝版與 Portable 免安裝版 `.exe`，不會改動 `package.json` 版號。
*   執行 `npm run dist` 會先遞增 `package.json` 的修訂版號（patch version），再呼叫 `electron-builder` 打包。
*   啟動時加上 `--debug` 或設定 `DEBUG=1`，可將主行程的 IPC 紀錄送往 `>_` 除錯抽屜面板。

---

## 💬 Feedback & Issues / 問題與建議

**[English]**
Report bugs or request features on the GitHub Issues page:
*   **Open an Issue**: [https://github.com/SimonSun1988/windows-resource-monitor/issues](https://github.com/SimonSun1988/windows-resource-monitor/issues)

**[繁體中文]**
使用上遇到錯誤或有新功能想法，歡迎直接到 GitHub 開 Issue：
*   **建立 Issue**：[https://github.com/SimonSun1988/windows-resource-monitor/issues](https://github.com/SimonSun1988/windows-resource-monitor/issues)

---

## ☕ Support / 贊助與支持

**[English]**
If this widget helps your workflow, you can buy me a coffee to support future updates.

**[繁體中文]**
如果這個小工具對你的日常工作有幫助，歡迎請我喝杯咖啡，支持後續維護與更新。

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/simonsun)

**USDT (TRC20)**:
```text
TXgTPBAZHReyotf8tjUm31aJwqxjktnRFL
```

---

## 📝 License

This project uses the MIT License.
本專案程式碼採用 MIT 授權條款開源。
