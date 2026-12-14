/**
 * Preload IPC Bridge (`window.api`).
 * 預載入 IPC 橋接層（將白名單 API 掛載至 `window.api`）。
 *
 * Exposes an allowlist of main-process IPC channels to the sandboxed `renderer`.
 * Keeps `nodeIntegration` off and `contextIsolation` active so `renderer` never accesses raw `ipcRenderer`.
 * 在啟用 `contextIsolation` 且關閉 `nodeIntegration` 的沙盒環境下，僅向渲染行程暴露白名單通道，不直接外洩 `ipcRenderer`。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  /**
   * Read cached hardware topology (CPU model, core count, total RAM, GPU list).
   * 讀取快取的靜態硬體規格（CPU 型號、實體核心數、總記憶體與顯示卡清單）。
   * @returns {Promise<Object|null>} Static hardware snapshot, or `null` on failure.
   */
  getStaticData: () => ipcRenderer.invoke('get-static-data'),

  /**
   * Read live CPU, RAM, GPU, disk, and network metrics for one poll tick.
   * 讀取單次輪詢的即時系統指標（CPU、記憶體、顯示卡、硬碟與網路流量）。
   * @returns {Promise<Object|null>} Dynamic telemetry snapshot, or `null` on failure.
   */
  getDynamicData: () => ipcRenderer.invoke('get-dynamic-data'),

  /**
   * Check whether Windows Task Scheduler holds the login startup task.
   * 檢查 Windows 工作排程器是否已註冊登入自動啟動工作。
   * @returns {Promise<boolean>} `true` when the login startup task is active.
   */
  getStartupSetting: () => ipcRenderer.invoke('get-startup-setting'),

  /**
   * Create or remove the elevated Windows login startup task.
   * 建立或移除具備最高權限的 Windows 工作排程器開機啟動工作。
   * @param {boolean} enable - Desired startup task state.
   * @returns {Promise<boolean>} Resulting startup task state after the update.
   */
  toggleStartup: (enable) => ipcRenderer.invoke('toggle-startup', enable),

  /**
   * Start main-process cursor polling to resize `mainWindow`.
   * 通知主行程開始依滑鼠游標座標輪詢調整主視窗大小。
   * @returns {void} Sends a one-way resize start signal.
   */
  startResize: () => ipcRenderer.send('start-resizing'),

  /**
   * Stop main-process cursor polling after a resize drag ends.
   * 結束拖曳縮放時，通知主行程停止游標輪詢。
   * @returns {void} Sends a one-way resize stop signal.
   */
  stopResize: () => ipcRenderer.send('stop-resizing'),

  /**
   * Hide `mainWindow` to the system tray without quitting the application.
   * 將主視窗隱藏至系統匣，不結束背景程式。
   * @returns {void} Sends a one-way hide signal.
   */
  closeApp: () => ipcRenderer.send('close-app'),

  /**
   * Subscribe to optional main-process debug log messages (`--debug` or `DEBUG=1`).
   * 訂閱主行程在啟用 `--debug` 或 `DEBUG=1` 時發送的除錯訊息。
   * @param {Function} callback - Listener that receives each log line.
   * @returns {void} Registers the listener without returning `ipcRenderer`.
   */
  onDebugLog: (callback) => {
    ipcRenderer.on('debug-log', (event, msg) => callback(msg));
  },

  /**
   * Read the current screen rectangle of `mainWindow`.
   * 讀取主視窗目前的螢幕座標與寬高。
   * @returns {Promise<Object|null>} Window `{x, y, width, height}` bounds, or `null`.
   */
  getWindowBounds: () => ipcRenderer.invoke('get-window-bounds')
});
