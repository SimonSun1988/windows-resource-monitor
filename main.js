/**
 * Electron Main Process (`main.js`).
 * Electron 主行程入口（`main.js`）。
 *
 * Manages the frameless transparent `mainWindow`, the system tray lifecycle,
 * elevated Windows Task Scheduler auto-start, and hardware telemetry IPC handlers.
 * 負責管理無邊框透明主視窗（`mainWindow`）、系統匣常駐生命週期、
 * Windows 工作排程器最高權限開機啟動，以及硬體監控指標的 IPC 查詢通道。
 */

const { app, BrowserWindow, ipcMain, screen, Tray, Menu } = require('electron');
const os = require('os');
const path = require('path');

// ============================================================================
// Configuration Constants & Lazy Module State
// 環境常數與延遲載入模組狀態
// ============================================================================

const TASK_NAME = 'WindowsResourceMonitorAutoStart';
const MIN_WINDOW_WIDTH = 300;
const MIN_WINDOW_HEIGHT = 800;
const RESIZE_POLL_MS = 50;
// shortcut: 15s disk usage cache TTL, lower TTL or watch volume events when the UI needs instant updates.
// 硬碟容量變化頻率低，快取 15 秒可減少重複查詢檔案系統的開銷。
const DISK_CACHE_TTL_MS = 15000;
// shortcut: opt-in main-to-renderer debug IPC via --debug or DEBUG=1, add an IPC toggle when the UI needs live log switching.
// 預設關閉主行程對渲染行程的除錯訊息傳送，避免日常執行產生多餘的 IPC 流量。
const DEBUG_LOGGING_ENABLED = process.argv.includes('--debug') || process.env.DEBUG === '1';
// Request CSV output without headers or units (`index`, `%`, `C`, `MiB`).
// 要求 `nvidia-smi` 輸出無標頭與無單位的 CSV 欄位（索引、使用率、攝氏溫度、MiB 記憶體用量）。
const NVIDIA_SMI_ARGS = [
  '--query-gpu=index,utilization.gpu,temperature.gpu,memory.used',
  '--format=csv,noheader,nounits'
];
// Wait 60 seconds before retrying `nvidia-smi` after two consecutive transient failures.
// `nvidia-smi` 連續兩次暫時性失敗後冷卻 60 秒再重試，避免休眠喚醒或獨顯休眠造成永久停用。
const NVIDIA_SMI_COOLDOWN_MS = 60000;

// Keep heavy modules (`systeminformation`, `child_process`) `null` at startup so `mainWindow` paints immediately.
// 啟動時先將耗時模組維持為 `null`，待主視窗完成首屏繪製後再按需載入。
let mainWindow = null;
let tray = null;
let isQuitting = false;
let siModule = null;
let powerShellStarted = false;
let cpExecFile = null;

// ============================================================================
// Concurrency, Lazy PowerShell Session, & Child Process Helpers
// 併發請求合併、PowerShell 常駐子行程與外部指令工具
// ============================================================================

/**
 * Coalesce concurrent calls to an async function into one shared in-flight Promise.
 * Prevents overlapping WMI, PowerShell, or `schtasks` queries when `renderer` polls in parallel.
 * 合併同時發出的非同步呼叫並共用同一個執行中的 Promise，避免渲染行程併發請求時重複觸發 WMI、PowerShell 或 `schtasks` 查詢。
 * @param {Function} fn - Async operation to deduplicate.
 * @returns {Function} Wrapped function that shares one active Promise at a time.
 */
function dedupeAsync(fn) {
  let inFlight = null;
  return (...args) => {
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => fn(...args))
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
}

/**
 * Load `systeminformation` on first use so initial `mainWindow` creation stays fast.
 * On `win32`, `powerShellStart()` keeps one persistent PowerShell child process unless the app is quitting.
 * 首次查詢時才載入 `systeminformation` 相依套件，避免阻塞啟動畫面繪製。
 * 在 Windows 上透過 `powerShellStart()` 維持單一常駐 PowerShell 子行程，但程式正在結束時不再啟動以免殘留孤立子行程。
 * @returns {Object} Loaded `systeminformation` module instance.
 */
function getSi() {
  if (!siModule) {
    siModule = require('systeminformation');
    if (!isQuitting && process.platform === 'win32' && typeof siModule.powerShellStart === 'function') {
      siModule.powerShellStart();
      powerShellStarted = true;
    }
  }
  return siModule;
}

/**
 * Release the persistent `systeminformation` PowerShell child process before exit.
 * 應用程式結束前釋放 `systeminformation` 的常駐 PowerShell 連線，避免殘留子行程。
 * @returns {void} Releases any active PowerShell session.
 */
function releaseSi() {
  if (powerShellStarted && siModule && typeof siModule.powerShellRelease === 'function') {
    siModule.powerShellRelease();
    powerShellStarted = false;
  }
}

/**
 * Run an executable directly without a shell and hide the Windows console window.
 * 不經過 shell 直接執行外部程式並隱藏主控台視窗，供 `nvidia-smi` 與 `schtasks` 操作使用。
 * @param {string} file - Executable name or path.
 * @param {string[]} args - Argument list passed directly to the process.
 * @param {Object} [options] - Optional `child_process.execFile` settings.
 * @returns {Promise<Object>} Resolved `{stdout, stderr}` buffers or strings.
 */
function runExecFile(file, args, options) {
  if (!cpExecFile) {
    cpExecFile = require('util').promisify(require('child_process').execFile);
  }
  return cpExecFile(file, args, { windowsHide: true, ...options });
}

// ============================================================================
// Window & System Tray Lifecycle
// 主視窗與系統匣生命週期管理
// ============================================================================

/**
 * Show `mainWindow`, or recreate it when no active window instance exists.
 * 顯示主視窗，若視窗實例已銷毀則重新建立。
 * @returns {void} Brings `mainWindow` onto the screen.
 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  mainWindow.show();
}

/**
 * Create the frameless transparent `mainWindow` near the top-right edge of the primary screen.
 * Keep `show: false` until `ready-to-show` fires to prevent an unpainted frame flash.
 * Intercept window close events and hide `mainWindow` to the system tray until quit.
 * 在主螢幕右上角建立無邊框透明主視窗，並隱藏工作列圖示。
 * 先以 `show: false` 建立，待 `ready-to-show` 觸發後才顯示，避免啟動時閃出未繪製白框。
 * 攔截關閉事件改為隱藏至系統匣，並停用背景節流（`backgroundThrottling: false`）讓失焦時仍可持續更新指標。
 * @returns {void} Initializes `mainWindow` and loads `index.html`.
 */
function createWindow() {
  const { width } = screen.getPrimaryDisplay().workAreaSize;

  mainWindow = new BrowserWindow({
    width: MIN_WINDOW_WIDTH,
    height: MIN_WINDOW_HEIGHT,
    x: width - (MIN_WINDOW_WIDTH + 20),
    y: 50,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: false,
    resizable: true,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false
    },
    icon: path.join(__dirname, 'assets/icon.png')
  });

  const revealWindow = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  };
  if (typeof mainWindow.once === 'function') {
    mainWindow.once('ready-to-show', revealWindow);
  } else {
    mainWindow.on('ready-to-show', revealWindow);
  }

  mainWindow.on('blur', stopResizing);
  mainWindow.on('hide', stopResizing);
  mainWindow.on('closed', () => {
    stopResizing();
    mainWindow = null;
  });
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      stopResizing();
      mainWindow.hide();
    }
    return false;
  });

  mainWindow.loadFile('index.html');
}

/**
 * Create the system tray icon and context menu for showing `mainWindow` or quitting.
 * 建立系統匣圖示與右鍵選單，提供喚出主視窗與完整結束程式的入口。
 * @returns {void} Attaches the system tray icon once.
 */
function createTray() {
  if (tray) return;
  tray = new Tray(path.join(__dirname, 'assets/icon.png'));
  tray.setToolTip('Windows Resource Monitor');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Resource Monitor', click: showMainWindow },
      {
        label: 'Quit',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ])
  );
  tray.on('double-click', showMainWindow);
  tray.on('click', showMainWindow);
}

app.whenReady().then(() => {
  createWindow();
  createTray();
  // Defer `systeminformation` warmup to the next tick after window and system tray creation.
  // Call `unref()` so the warmup handle never blocks process exit.
  // 待主視窗與系統匣建立後，於下一個事件迴圈預熱 `systeminformation`，並以 `unref()` 確保計時器不阻擋程式結束。
  const warmup = setImmediate(getSi);
  if (typeof warmup.unref === 'function') warmup.unref();

  app.on('activate', showMainWindow);
});

app.on('before-quit', () => {
  isQuitting = true;
  stopResizing();
  releaseSi();
});

app.on('window-all-closed', () => {
  // Keep this handler empty so the application stays active in the system tray.
  // 故意留空，讓主視窗關閉或隱藏後程式仍常駐於系統匣。
});

// ============================================================================
// Window Controls & Cursor-Polling Resize
// 視窗控制與滑鼠游標輪詢縮放
// ============================================================================

let resizeInterval = null;
let isResizing = false;

/**
 * Send a debug log string to `renderer` when debug mode is active.
 * 僅在啟用除錯模式時將主行程紀錄傳送至渲染行程。
 * @param {string} msg - Log line to forward over `debug-log` IPC.
 * @returns {void} Emits the message when `mainWindow` is alive.
 */
function sendDebugLog(msg) {
  if (!DEBUG_LOGGING_ENABLED) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('debug-log', msg);
  }
}

/**
 * Clear the active resize polling timer and reset resize state.
 * 清除縮放輪詢計時器並重設縮放狀態，防止視窗失焦或隱藏後計時器持續喚醒 CPU。
 * @returns {void} Stops cursor polling if active.
 */
function stopResizing() {
  if (!isResizing && !resizeInterval) return;
  isResizing = false;
  if (resizeInterval) {
    clearInterval(resizeInterval);
    resizeInterval = null;
  }
  sendDebugLog('[STOP] resize stopped');
}

/**
 * Update window width and height from the current screen cursor coordinates.
 * Transparent frameless Windows windows lack native resize borders, so main-process polling handles drag resizing.
 * 依目前滑鼠螢幕座標計算並更新視窗寬高。
 * Windows 無邊框透明視窗缺乏原生縮放邊框，因此由主行程輪詢游標座標完成拖曳縮放。
 * @param {BrowserWindow} win - Target window instance under resize.
 * @returns {void} Applies updated bounds when dimensions change.
 */
function resizeWindowToCursor(win) {
  if (!win || win.isDestroyed() || !isResizing) {
    stopResizing();
    return;
  }
  if (typeof win.isVisible === 'function' && !win.isVisible()) {
    stopResizing();
    return;
  }

  const cursor = screen.getCursorScreenPoint();
  const bounds = win.getBounds();
  // `getMinimumSize()` can return the current size on transparent Windows frames. Enforce minimum constants directly.
  // Windows 透明視窗呼叫 `getMinimumSize()` 可能回傳當前尺寸而非最小限制，故直接以常數保底。
  const newWidth = Math.max(MIN_WINDOW_WIDTH, Math.round(cursor.x - bounds.x));
  const newHeight = Math.max(MIN_WINDOW_HEIGHT, Math.round(cursor.y - bounds.y));

  if (newWidth === bounds.width && newHeight === bounds.height) return;

  sendDebugLog(`resize ${bounds.width}x${bounds.height} -> ${newWidth}x${newHeight}`);
  win.setBounds({ x: bounds.x, y: bounds.y, width: newWidth, height: newHeight });
}

// IPC `close-app`: stop active resize polling and hide `mainWindow` to the system tray.
// IPC `close-app`：停止縮放輪詢並將主視窗隱藏至系統匣。
ipcMain.on('close-app', () => {
  stopResizing();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
});

// IPC `get-window-bounds`: return the current `{x, y, width, height}` rectangle of `mainWindow`.
// IPC `get-window-bounds`：回傳主視窗目前的螢幕座標與尺寸。
ipcMain.handle('get-window-bounds', () => {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
});

// IPC `start-resizing`: start cursor polling every `RESIZE_POLL_MS` milliseconds for the sender window.
// IPC `start-resizing`：以 `RESIZE_POLL_MS` 毫秒間隔啟動游標座標輪詢縮放。
ipcMain.on('start-resizing', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) {
    sendDebugLog('[ERROR] Could not get window from event.sender');
    return;
  }

  stopResizing();
  isResizing = true;
  sendDebugLog(`[START] initial bounds: ${JSON.stringify(win.getBounds())}`);
  resizeInterval = setInterval(() => resizeWindowToCursor(win), RESIZE_POLL_MS);
});

// IPC `stop-resizing`: stop active cursor polling when the drag gesture ends.
// IPC `stop-resizing`：拖曳手勢結束時停止游標縮放輪詢。
ipcMain.on('stop-resizing', stopResizing);

// ============================================================================
// Startup Settings (Windows Task Scheduler)
// 開機自動啟動設定（Windows 工作排程器）
// ============================================================================

let startupSettingCache = null;

/**
 * Check whether the `WindowsResourceMonitorAutoStart` task exists in Windows Task Scheduler.
 * Hardware temperature sensors require administrator rights, so Windows uses `schtasks` instead of Registry login items.
 * 查詢 Windows 工作排程器中是否已註冊 `WindowsResourceMonitorAutoStart` 開機啟動工作。
 * 由於讀取硬體溫度感測器需要管理員權限，Windows 環境改用 `schtasks` 而非一般登錄檔啟動項目，讓登入時直接以最高權限執行。
 * @returns {Promise<boolean>} Cached startup task state.
 */
const fetchStartupSetting = dedupeAsync(async () => {
  if (process.platform === 'win32') {
    try {
      await runExecFile('schtasks', ['/Query', '/TN', TASK_NAME], { timeout: 3000 });
      startupSettingCache = true;
    } catch {
      startupSettingCache = false;
    }
    return startupSettingCache;
  }
  startupSettingCache = Boolean(app.getLoginItemSettings().openAtLogin);
  return startupSettingCache;
});

// IPC `get-startup-setting`: return the cached startup task state, or query the OS once.
// IPC `get-startup-setting`：回傳快取的開機啟動狀態，若尚未快取則向系統查詢一次。
ipcMain.handle('get-startup-setting', async () => {
  return startupSettingCache !== null ? startupSettingCache : fetchStartupSetting();
});

/**
 * IPC `toggle-startup`: create or remove the elevated login startup task.
 * Uses `/SC ONLOGON /RL HIGHEST` so Windows starts the app as administrator without a UAC prompt.
 * IPC `toggle-startup`：建立或移除具備最高權限（`/RL HIGHEST`）的登入啟動工作，讓 Windows 登入時免彈出 UAC 視窗即可以管理員身分啟動。
 */
ipcMain.handle('toggle-startup', async (event, enable) => {
  const desired = Boolean(enable);

  if (process.platform === 'win32') {
    // Portable builds unpack `app.getPath('exe')` into a temporary folder that disappears on reboot. Prefer `PORTABLE_EXECUTABLE_FILE` first.
    // electron-builder 免安裝版執行時會將 `app.getPath('exe')` 解壓縮至重開機即失效的暫存目錄，因此優先採用 `PORTABLE_EXECUTABLE_FILE` 指向原始執行檔路徑。
    const exePath = process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe');
    try {
      if (desired) {
        // Pass arguments directly via `runExecFile` so `cmd.exe` never parses special characters in `exePath`.
        // 透過 `runExecFile` 直接傳遞參數，避免 `exePath` 含有特殊字元時被 `cmd.exe` 錯誤解析。
        await runExecFile(
          'schtasks',
          ['/Create', '/TN', TASK_NAME, '/TR', `"${exePath}"`, '/SC', 'ONLOGON', '/RL', 'HIGHEST', '/F'],
          { timeout: 5000 }
        );
      } else {
        await runExecFile('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { timeout: 5000 });
      }
      startupSettingCache = desired;
      return desired;
    } catch (error) {
      console.error('Failed to toggle startup task:', error);
      startupSettingCache = null;
      return !desired;
    }
  }

  app.setLoginItemSettings({ openAtLogin: desired, path: app.getPath('exe') });
  startupSettingCache = desired;
  return desired;
});

// ============================================================================
// System Metrics (Static Topology & Dynamic Telemetry)
// 系統硬體規格與即時監控指標
// ============================================================================

let staticDataCache = null;
let cachedGpuControllers = null;
let disksCache = null;
let disksCacheTime = 0;
let nvidiaSmiAvailable = true;
let nvidiaSmiFailures = 0;
let nvidiaSmiRetryAfter = 0;

/**
 * Strip trademark tokens and vendor boilerplate from a raw CPU descriptor.
 * 移除 CPU 名稱中的商標符號與廠商冗詞，保留適合窄版面顯示的精簡型號。
 * @param {Object} [cpu] - Raw CPU object from `si.cpu()`.
 * @returns {string} Compact CPU model label.
 */
function cleanCpuModel(cpu = {}) {
  return `${cpu.manufacturer || ''} ${cpu.brand || ''}`
    .replace(/Intel|AMD|\(R\)|\(TM\)|Core|Processor|CPU/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Check whether a GPU model string matches an NVIDIA product family.
 * 判斷顯示卡型號字串是否屬於 NVIDIA 系列產品。
 * @param {string} [model] - Raw GPU model name.
 * @returns {boolean} `true` when the model belongs to NVIDIA.
 */
function isNvidiaModel(model = '') {
  return /nvidia|geforce|rtx|gtx|quadro/i.test(model);
}

/**
 * Shorten a raw GPU model name while keeping `RTX`, `GTX`, or `RX` series prefixes.
 * 移除顯示卡晶片商與板卡廠牌名稱，並保留 `RTX`、`GTX` 或 `RX` 系列前綴。若精簡後過短則退回原始名稱。
 * @param {string} [rawModel] - Raw controller model string.
 * @returns {string} Compact GPU label.
 */
function cleanGpuName(rawModel = '') {
  let name = rawModel
    .replace(/NVIDIA|AMD|Intel|\(R\)|\(TM\)|Corporation|Inc\.|Co\.|Ltd\./gi, '')
    .replace(/ASUS|Gigabyte|MSI|Micro-Star|EVGA|Zotac|Palit|Galax|PNY|Colorful|Inno3D/gi, '')
    .replace(/GeForce|Radeon|Arc|Graphics/gi, '')
    .trim();

  const lower = rawModel.toLowerCase();
  if (lower.includes('rtx')) name = 'RTX ' + name.replace(/RTX/i, '').trim();
  else if (lower.includes('gtx')) name = 'GTX ' + name.replace(/GTX/i, '').trim();
  else if (lower.includes('rx')) name = 'RX ' + name.replace(/RX/i, '').trim();

  name = name.replace(/\s+/g, ' ').trim();
  return name.length < 3 ? rawModel.replace(/\(R\)|\(TM\)/gi, '').trim() : name;
}

/**
 * Exclude the Windows fallback `Microsoft Basic Render Driver` adapter when hardware GPUs exist.
 * 當系統偵測到實體顯示卡時，排除 Windows 預設的 `Microsoft Basic Render Driver` 虛擬顯示介面卡。
 * @param {Array<Object>} controllers - Raw GPU controller list from `si.graphics()`.
 * @returns {Array<Object>} Filtered GPU controllers.
 */
function filterGpuControllers(controllers) {
  if (!Array.isArray(controllers) || controllers.length === 0) return [];
  const realGpus = controllers.filter(
    (c) => !(c.model || '').toLowerCase().includes('microsoft basic')
  );
  return realGpus.length > 0 ? realGpus : controllers;
}

/**
 * Map a raw `systeminformation` GPU controller record to the static UI card schema.
 * 將 `systeminformation` 回傳的顯示卡控制器資料轉換為前端卡片所需的靜態規格格式。
 * @param {Object} controller - Raw GPU controller record.
 * @param {number} index - Zero-based GPU index.
 * @returns {Object} Normalized static GPU metadata.
 */
function formatStaticGpu(controller, index) {
  const model = controller.model || '';
  return {
    id: index,
    model,
    name: cleanGpuName(model),
    vendor: controller.vendor || '',
    vram: controller.memoryTotal || 0
  };
}

/**
 * Filter GPU controllers and cache vendor flags so dynamic polls know when NVIDIA GPUs exist.
 * 過濾顯示卡清單並快取是否為 NVIDIA 顯示卡的標記，供後續即時輪詢判斷能否改走 `nvidia-smi` 快速路徑。
 * @param {Array<Object>} controllers - Raw GPU controller list.
 * @returns {Array<Object>} Filtered controller records.
 */
function cacheGpuTopology(controllers) {
  const filtered = filterGpuControllers(controllers);
  cachedGpuControllers = filtered.map((g) => ({
    model: g.model || '',
    isNvidia: isNvidiaModel(g.model || '')
  }));
  return filtered;
}

// Deduplicate concurrent `si.graphics()` calls across static initialization and dynamic polls.
// 合併靜態初始化與動態輪詢同時發出的 `si.graphics()` 查詢。
const fetchGraphics = dedupeAsync(() => getSi().graphics());

/**
 * Query invariant CPU, memory, and GPU hardware specs once and cache the result.
 * Returns `null` without caching on error so a later request can retry.
 * 一次性併發查詢不隨時間變動的 CPU、總記憶體與顯示卡硬體規格並寫入快取。
 * 失敗時回傳 `null` 且不寫入快取，讓後續請求可重試。
 * @returns {Promise<Object|null>} Static hardware topology snapshot, or `null`.
 */
const fetchStaticOnce = dedupeAsync(async () => {
  try {
    const [cpu, graphics] = await Promise.all([getSi().cpu(), fetchGraphics()]);
    const controllers = cacheGpuTopology(graphics?.controllers);
    staticDataCache = {
      cpuModel: cleanCpuModel(cpu),
      cpuCores: cpu?.physicalCores || os.cpus().length,
      memTotal: os.totalmem(),
      gpus: controllers.map(formatStaticGpu)
    };
    return staticDataCache;
  } catch (error) {
    console.error('Error fetching static stats:', error);
    return null;
  }
});

// IPC `get-static-data`: return cached hardware topology or run `fetchStaticOnce()`.
// IPC `get-static-data`：回傳快取的靜態硬體規格，若尚未快取則執行首次查詢。
ipcMain.handle('get-static-data', async () => {
  return staticDataCache || fetchStaticOnce();
});

/**
 * Read physical memory currently in use, in bytes.
 * 讀取目前已使用的實體記憶體容量（單位為 bytes）。
 * @returns {Promise<number>} Used RAM in bytes.
 */
async function fetchMemUsed() {
  // shortcut: `os.totalmem() - os.freemem()` reads Windows physical RAM without WMI swap queries, switch to `si.mem()` when you add swap metrics.
  // 在 Windows 上直接以 `os.totalmem() - os.freemem()` 計算實體記憶體用量，避免呼叫 `si.mem()` 觸發額外查詢分頁檔的 WMI 開銷。
  if (process.platform === 'win32') {
    return os.totalmem() - os.freemem();
  }
  const mem = await getSi().mem();
  return mem?.used || 0;
}

// Refresh disk volume usage via `si.fsSize()` and cache non-empty results with a timestamp.
// 呼叫 `si.fsSize()` 更新磁碟區容量，僅在結果非空時寫入快取與時間戳記，避免暫時性 WMI 異常清空卡片。
const fetchDisksOnce = dedupeAsync(async () => {
  const disks = await getSi().fsSize();
  if (Array.isArray(disks) && disks.length > 0) {
    disksCache = disks;
    disksCacheTime = Date.now();
  }
  return disks || [];
});

/**
 * Return mounted volume usage from the 15-second TTL cache, or refresh via `si.fsSize()`.
 * 回傳 15 秒快取內的磁碟區使用量，快取過期時才重新查詢檔案系統。
 * @returns {Promise<Array<Object>>} Mounted disk usage records.
 */
function fetchDisks() {
  if (disksCache && Date.now() - disksCacheTime < DISK_CACHE_TTL_MS) {
    return Promise.resolve(disksCache);
  }
  return fetchDisksOnce();
}

/**
 * Query `nvidia-smi` for live NVIDIA GPU load, temperature, and VRAM usage in MiB.
 * Disables calls permanently on `ENOENT` and pauses for 60 seconds after two consecutive transient errors.
 * 呼叫 `nvidia-smi` 讀取 NVIDIA 顯示卡即時負載、溫度與顯示卡記憶體用量（MiB）。
 * 找不到執行檔（`ENOENT`）時永久停用，若連續兩次發生暫時性錯誤或逾時則冷卻 60 秒後自動恢復重試。
 * @returns {Promise<string|null>} Raw CSV stdout from `nvidia-smi`, or `null`.
 */
async function fetchNvidiaStats() {
  if (!nvidiaSmiAvailable || Date.now() < nvidiaSmiRetryAfter) return null;
  if (cachedGpuControllers && !cachedGpuControllers.some((g) => g.isNvidia)) {
    return null;
  }
  try {
    const { stdout } = await runExecFile('nvidia-smi', NVIDIA_SMI_ARGS, { timeout: 1000 });
    nvidiaSmiFailures = 0;
    nvidiaSmiRetryAfter = 0;
    return stdout || null;
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      nvidiaSmiAvailable = false;
    } else if (++nvidiaSmiFailures >= 2) {
      nvidiaSmiRetryAfter = Date.now() + NVIDIA_SMI_COOLDOWN_MS;
    }
    return null;
  }
}

/**
 * Merge CSV lines from `nvidia-smi` into the GPU list and convert MiB to bytes.
 * 解析 `nvidia-smi` 的 CSV 輸出並寫入對應的 NVIDIA 顯示卡項目，同時將顯示卡記憶體單位由 MiB 轉為 bytes。
 * @param {Array<Object>} gpus - Base GPU telemetry array.
 * @param {string|null} nvidiaOutput - Raw CSV output from `nvidia-smi`.
 * @returns {Array<Object>} Updated GPU telemetry array.
 */
function applyNvidiaStats(gpus, nvidiaOutput) {
  if (!nvidiaOutput) return gpus;
  const nvidiaGpus = gpus.filter((g) => isNvidiaModel(g.model));
  if (nvidiaGpus.length === 0) return gpus;

  for (const line of nvidiaOutput.trim().split('\n')) {
    const parts = line.split(',');
    if (parts.length < 4) continue;

    const target = nvidiaGpus[parseInt(parts[0], 10)];
    if (!target) continue;

    const load = parseFloat(parts[1]);
    const gpuTemp = parseFloat(parts[2]);
    const memMb = parseFloat(parts[3]);

    if (Number.isFinite(load)) target.utilization = load;
    if (Number.isFinite(gpuTemp)) target.temperature = gpuTemp;
    if (Number.isFinite(memMb)) target.memoryUsed = memMb * 1024 * 1024;
  }
  return gpus;
}

/**
 * Check whether every detected GPU is an NVIDIA adapter with active `nvidia-smi` support outside cooldown.
 * 檢查系統是否僅安裝 NVIDIA 顯示卡，且 `nvidia-smi` 可用並未處於錯誤冷卻期間。
 * @returns {boolean} `true` when `nvidia-smi` alone covers every GPU on the host.
 */
function canUseNvidiaSmiOnly() {
  return (
    nvidiaSmiAvailable &&
    Date.now() >= nvidiaSmiRetryAfter &&
    Array.isArray(cachedGpuControllers) &&
    cachedGpuControllers.length > 0 &&
    cachedGpuControllers.every((g) => g.isNvidia)
  );
}

/**
 * Read live utilization, temperature, and VRAM usage across all detected GPUs.
 * On NVIDIA-only hosts, query `nvidia-smi` directly and skip slow `si.graphics()` WMI queries.
 * 讀取所有顯示卡的即時使用率、溫度與顯示卡記憶體用量。
 * 若主機僅有 NVIDIA 顯示卡，直接查詢 `nvidia-smi` 並略過耗時的 `si.graphics()` WMI 查詢。混合顯示卡環境則併發查詢兩者後合併結果。
 * @returns {Promise<Array<Object>>} Live per-GPU telemetry list.
 */
async function fetchDynamicGpus() {
  if (canUseNvidiaSmiOnly()) {
    const nvidiaOutput = await fetchNvidiaStats();
    if (nvidiaOutput) {
      const gpus = cachedGpuControllers.map((g) => ({
        model: g.model,
        utilization: 0,
        temperature: 0,
        memoryUsed: 0
      }));
      return applyNvidiaStats(gpus, nvidiaOutput);
    }
  }

  const [graphics, nvidiaOutput] = await Promise.all([
    fetchGraphics(),
    fetchNvidiaStats()
  ]);
  const controllers = cacheGpuTopology(graphics?.controllers);
  const gpus = controllers.map((g) => ({
    model: g.model || '',
    utilization: g.utilizationGpu || 0,
    temperature: g.temperatureGpu || 0,
    memoryUsed: g.memoryUsed || 0
  }));

  return applyNvidiaStats(gpus, nvidiaOutput);
}

/**
 * Sum transfer rates and cumulative byte counters across all active network interfaces.
 * Clamp negative counter deltas to zero.
 * 加總所有網路介面的即時上下行速率與累計流量，並將異常負值歸零。
 * @param {Array<Object>} netStats - Raw interface array from `si.networkStats()`.
 * @returns {Object} Aggregated `{downloadSpeed, uploadSpeed, totalDownloaded, totalUploaded}` counters.
 */
function aggregateNetworkStats(netStats) {
  let downloadSpeed = 0;
  let uploadSpeed = 0;
  let totalDownloaded = 0;
  let totalUploaded = 0;

  if (Array.isArray(netStats)) {
    for (const iface of netStats) {
      downloadSpeed += Math.max(0, iface.rx_sec || 0);
      uploadSpeed += Math.max(0, iface.tx_sec || 0);
      totalDownloaded += Math.max(0, iface.rx_bytes || 0);
      totalUploaded += Math.max(0, iface.tx_bytes || 0);
    }
  }

  return { downloadSpeed, uploadSpeed, totalDownloaded, totalUploaded };
}

/**
 * Collect one full snapshot of live CPU, temperature, memory, GPU, disk, and network telemetry.
 * Runs independent queries in parallel via `Promise.all` and uses core 0 temperature when `temp.main` is absent.
 * 以 `Promise.all` 併發收集單次輪詢所需的 CPU 負載、溫度、記憶體、顯示卡、硬碟與網路即時指標。
 * 當主溫度欄位（`temp.main`）無有效讀數時，改取第一顆核心溫度作為代表值。
 * @returns {Promise<Object|null>} Live telemetry payload for `renderer`, or `null` on failure.
 */
const fetchDynamicOnce = dedupeAsync(async () => {
  try {
    const si = getSi();
    const [cpuLoad, temp, memUsed, gpus, disks, netStats] = await Promise.all([
      si.currentLoad(),
      si.cpuTemperature(),
      fetchMemUsed(),
      fetchDynamicGpus(),
      fetchDisks(),
      si.networkStats()
    ]);
    const rawTemp = temp?.main > 0 ? temp.main : temp?.cores?.[0] || 0;

    return {
      cpuLoad: cpuLoad?.currentLoad || 0,
      cpuTemp: rawTemp > 0 ? rawTemp : 0,
      memUsed,
      gpus,
      disks,
      network: aggregateNetworkStats(netStats)
    };
  } catch (error) {
    console.error('Error fetching dynamic stats:', error);
    return null;
  }
});

// IPC `get-dynamic-data`: deduplicated live metrics endpoint polled by `renderer`.
// IPC `get-dynamic-data`：供渲染行程定期輪詢的即時系統監控指標通道。
ipcMain.handle('get-dynamic-data', fetchDynamicOnce);
