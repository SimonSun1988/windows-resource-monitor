/**
 * @fileoverview Renderer UI controller for the desktop hardware telemetry widget.
 * Caches DOM nodes once, runs startup IPC queries in parallel, and skips unchanged DOM writes.
 * 桌面硬體監控小工具的渲染行程控制器：啟動時快取所有 DOM 節點、並行查詢靜態與動態資料，並略過未變動的畫面寫入。
 */

// ============================================================================
// Constants & SVG Icon Paths / 常數定義與 SVG 圖示路徑
// ============================================================================

const POLL_INTERVAL_MS = 2000;
const CRITICAL_CPU_THRESHOLD = 85;
const HIGH_CONTRAST_OPACITY_LIMIT = 0.6;
const DEFAULT_OPACITY_PERCENT = 90;
const MIN_OPACITY_PERCENT = 10;
const MAX_OPACITY_PERCENT = 100;
const MAX_CPU_MODEL_LENGTH = 36;
const MAX_DEBUG_LOGS = 50;
const BYTES_PER_KB = 1024;
const BYTES_PER_GB = 1024 ** 3;
const MIN_DISK_SIZE_BYTES = BYTES_PER_GB;

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const SPEED_UNITS = ['B/s', 'KB/s', 'MB/s', 'GB/s'];

const SVG_NS = 'http://www.w3.org/2000/svg';
const GPU_ICON_PATH = 'M2,4H5V6H20A2,2 0 0,1 22,8V16A2,2 0 0,1 20,18H15V20H9V18H5V20H3V6H2V4Z M5,8V16H20V8H5Z M10.5,9.5A2.5,2.5 0 1,1 10.5,14.5A2.5,2.5 0 1,1 10.5,9.5Z M15,10H18V11.5H15V10Z M15,12.5H18V14H15V12.5Z';
const DISK_ICON_PATH = 'M6,3H18A2,2 0 0,1 20,5V19A2,2 0 0,1 18,21H6A2,2 0 0,1 4,19V5A2,2 0 0,1 6,3Z M6,5V14H18V5H6Z M12,7A2.5,2.5 0 1,1 12,12A2.5,2.5 0 1,1 12,7Z M6,16V19H18V16H6Z M15,17H17V18H15V17Z';

// ============================================================================
// Cached DOM References & Renderer State / DOM 節點快取與執行期狀態
// ============================================================================

const dom = {
  body: document.body,
  container: document.querySelector('.container'),
  closeBtn: document.getElementById('closeBtn'),
  opacitySlider: document.getElementById('opacitySlider'),
  startupLabel: document.querySelector('.switch'),
  startupToggle: document.getElementById('startupToggle'),
  debugToggle: document.getElementById('debugToggle'),
  debugPanel: document.getElementById('debug-panel'),
  debugContent: document.getElementById('debug-content'),
  resizeHandle: document.querySelector('.resize-handle'),
  cpuCard: document.querySelector('.cpu-card'),
  cpuLoad: document.getElementById('cpu-load'),
  cpuBar: document.getElementById('cpu-bar'),
  cpuModel: document.getElementById('cpu-model'),
  cpuTemp: document.getElementById('cpu-temp'),
  memUsed: document.getElementById('mem-used'),
  memBar: document.getElementById('mem-bar'),
  memTotal: document.getElementById('mem-total'),
  gpuWrapper: document.getElementById('gpu-wrapper'),
  netSpeed: document.getElementById('net-speed'),
  netDownload: document.getElementById('net-download'),
  netUpload: document.getElementById('net-upload'),
  netTotalDown: document.getElementById('net-total-down'),
  netTotalUp: document.getElementById('net-total-up'),
  diskWrapper: document.getElementById('disk-wrapper')
};

// Track last written strings in WeakMaps to skip redundant DOM mutations without layout reads.
// 以 WeakMap 記錄各節點最後寫入的值，不讀取 DOM 即可略過重複寫入，且動態卡片移除後自動回收記憶體。
const lastTextByEl = new WeakMap();
const lastTitleByEl = new WeakMap();
const lastWidthByEl = new WeakMap();

let staticData = null;
let latestStats = null;
let gpuCardRefs = [];
let diskCardRefs = [];

let isHighContrast = false;
let isCpuCritical = false;
let isDebugVisible = false;
let isResizing = false;
let pendingOpacityValue = null;
let opacityFrameId = null;

const debugLogs = [];
let pollTimerId = null;
let isPollInFlight = false;
let hasPendingImmediatePoll = false;

// ============================================================================
// UI Event Binding & Window Controls / 事件綁定與視窗控制項
// ============================================================================

/**
 * Bind toolbar controls, main-process debug log listener, resize pointer capture, and visibility listeners.
 * 綁定工具列按鈕、主行程除錯訊息、視窗縮放指標事件與頁面可見度監聽器。
 */
function bindEvents() {
  dom.closeBtn.addEventListener('click', () => {
    window.api.closeApp();
  });

  dom.opacitySlider.addEventListener('input', (e) => {
    scheduleOpacityUpdate(e.target.value);
  });

  dom.debugToggle.addEventListener('click', toggleDebugPanel);
  dom.startupToggle.addEventListener('change', handleStartupToggle);

  window.api.onDebugLog((msg) => {
    addDebugLog(`[MAIN] ${msg}`);
  });

  dom.resizeHandle.addEventListener('pointerdown', startWindowResize);
  dom.resizeHandle.addEventListener('pointerup', (e) => stopWindowResize(e, 'pointerup'));
  dom.resizeHandle.addEventListener('pointercancel', (e) => stopWindowResize(e, 'pointercancel'));
  dom.resizeHandle.addEventListener('lostpointercapture', (e) => stopWindowResize(e, 'lostpointercapture'));

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('blur', () => stopWindowResize(null, 'window blur'));
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('keydown', handleDocumentKeydown);
  }
}

/**
 * Close the debug drawer when the user presses `Escape`.
 * 當除錯面板開啟時，按下 `Escape` 鍵即可收合面板。
 */
function handleDocumentKeydown(e) {
  if (e && e.key === 'Escape' && isDebugVisible) {
    setDebugPanelOpen(false);
  }
}

/**
 * Coalesce high-frequency range slider input events to one update per animation frame.
 * 將滑鼠拖曳滑桿的高頻率輸入事件合併至每個動畫影格最多更新一次，減少毛玻璃重繪負擔。
 */
function scheduleOpacityUpdate(sliderValue) {
  pendingOpacityValue = sliderValue;
  if (typeof requestAnimationFrame !== 'function') {
    applyOpacity(pendingOpacityValue);
    return;
  }
  if (opacityFrameId !== null) return;
  opacityFrameId = requestAnimationFrame(() => {
    opacityFrameId = null;
    applyOpacity(pendingOpacityValue);
  });
}

/**
 * Write `--bg-opacity` independently from `--surface-rgb` and toggle high-contrast mode below 60%.
 * 僅更新 `--bg-opacity` 透明度變數以保持底色色相一致，並在低於 60% 時啟用高對比文字。
 */
function applyOpacity(sliderValue) {
  const parsed = Number(sliderValue);
  const percent = Number.isFinite(parsed) && parsed > 0
    ? Math.min(MAX_OPACITY_PERCENT, Math.max(MIN_OPACITY_PERCENT, parsed))
    : DEFAULT_OPACITY_PERCENT;
  const opacity = percent / 100;

  dom.container.style.setProperty('--bg-opacity', String(opacity));
  setTitleIfChanged(dom.opacitySlider, `Opacity: ${Math.round(percent)}%`);

  const shouldUseHighContrast = opacity < HIGH_CONTRAST_OPACITY_LIMIT;
  if (shouldUseHighContrast === isHighContrast) return;
  isHighContrast = shouldUseHighContrast;

  if (shouldUseHighContrast) dom.body.classList.add('high-contrast');
  else dom.body.classList.remove('high-contrast');
}

/**
 * Toggle the visibility of the debug log drawer.
 * 切換除錯紀錄面板的開啟與收合狀態。
 */
function toggleDebugPanel() {
  setDebugPanelOpen(!isDebugVisible);
}

/**
 * Update debug drawer visibility, `aria-pressed` state, and buffered log output.
 * 同步更新除錯面板顯示狀態、無障礙屬性 `aria-pressed`，並在開啟時一次寫入暫存紀錄。
 */
function setDebugPanelOpen(nextOpen) {
  isDebugVisible = Boolean(nextOpen);
  dom.debugPanel.style.display = isDebugVisible ? 'block' : 'none';
  if (dom.debugToggle.setAttribute) {
    dom.debugToggle.setAttribute('aria-pressed', String(isDebugVisible));
  }
  setTitleIfChanged(dom.debugToggle, isDebugVisible ? 'Hide Debug Logs (Esc)' : 'Toggle Debug Logs');

  if (isDebugVisible) {
    dom.body.classList.add('debug-visible');
    flushDebugLogs();
  } else {
    dom.body.classList.remove('debug-visible');
  }
}

/**
 * Sync the startup switch tooltip on both the hidden checkbox and its visible label wrapper.
 * 同步更新開機自動啟動開關與外層標籤的提示文字。
 */
function syncStartupTooltip(isEnabled) {
  const tip = `Launch at Startup: ${isEnabled ? 'On' : 'Off'}`;
  setTitleIfChanged(dom.startupToggle, tip);
  setTitleIfChanged(dom.startupLabel, tip);
}

/**
 * Format a `Date` object as `HH:MM:SS` without `Intl` locale allocation overhead.
 * 直接以兩位數補零格式化 `HH:MM:SS` 時間戳記，避免重複建立 `Intl` 語系物件的開銷。
 */
function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Render buffered debug log lines into the drawer and scroll `#debug-panel` to the latest entry.
 * 將環狀暫存區的除錯紀錄寫入面板，並將 `#debug-panel` 捲動至最底部。
 */
function flushDebugLogs() {
  dom.debugContent.textContent = debugLogs.join('\n');
  dom.debugPanel.scrollTop = dom.debugPanel.scrollHeight;
}

/**
 * Append a log entry to the bounded ring buffer and skip DOM writes while the drawer stays closed.
 * 將除錯訊息推入上限 50 筆的暫存區，面板關閉期間不寫入 DOM 也不讀取 `scrollHeight`。
 */
function addDebugLog(msg) {
  debugLogs.push(`[${formatTimestamp()}] ${msg}`);
  if (debugLogs.length > MAX_DEBUG_LOGS) {
    debugLogs.shift();
  }
  if (isDebugVisible) {
    flushDebugLogs();
  }
}

/**
 * Toggle the Windows startup task in the main process and revert the switch on permission failure.
 * 請求主行程建立或移除工作排程器啟動工作，若權限不足失敗則自動還原開關狀態。
 */
async function handleStartupToggle(e) {
  const desiredState = Boolean(e.target.checked);
  dom.startupToggle.disabled = true;
  syncStartupTooltip(desiredState);
  try {
    const actualState = await window.api.toggleStartup(desiredState);
    if (typeof actualState === 'boolean') {
      dom.startupToggle.checked = actualState;
    }
  } catch (err) {
    console.error('Error toggling startup setting:', err);
    dom.startupToggle.checked = !desiredState;
  } finally {
    dom.startupToggle.disabled = false;
    syncStartupTooltip(Boolean(dom.startupToggle.checked));
  }
}

/**
 * Capture the primary pointer on the corner grip and start main-process window resize polling.
 * 在右下角控制點擷取滑鼠主鍵指標，並通知主行程開始視窗縮放輪詢。
 */
function startWindowResize(e) {
  if (isResizing || (e.button !== undefined && e.button !== 0)) return;
  isResizing = true;
  addDebugLog('[RENDERER] pointerdown on resize handle');
  e.preventDefault();

  if (dom.resizeHandle.setPointerCapture && e.pointerId !== undefined) {
    try {
      dom.resizeHandle.setPointerCapture(e.pointerId);
    } catch (_) {
      // Ignore capture failure when the pointer leaves the active surface early.
      // 若指標在擷取前已離開視窗表面則直接略過例外。
    }
  }
  window.api.startResize();
}

/**
 * Release pointer capture safely and always stop main-process resize polling.
 * 安全釋放指標擷取，無論瀏覽器是否已提前釋放指標，皆確保通知主行程停止縮放輪詢。
 */
function stopWindowResize(e, reason) {
  if (!isResizing) return;
  isResizing = false;
  addDebugLog(`[RENDERER] ${reason} on resize handle`);

  if (e && e.pointerId !== undefined && dom.resizeHandle.releasePointerCapture) {
    try {
      if (!dom.resizeHandle.hasPointerCapture || dom.resizeHandle.hasPointerCapture(e.pointerId)) {
        dom.resizeHandle.releasePointerCapture(e.pointerId);
      }
    } catch (_) {
      // The browser may already release pointer capture. Stop main-process resize polling anyway.
      // 瀏覽器可能已提前釋放指標擷取，仍須繼續通知主行程停止縮放輪詢。
    }
  }
  window.api.stopResize();
}

// ============================================================================
// Startup & Non-Overlapping Visibility-Aware Polling / 並行啟動與不重疊輪詢排程
// ============================================================================

/**
 * Start startup setting, static hardware, and live telemetry requests in parallel.
 * 並行發出開機設定、靜態硬體規格與首次即時監控查詢，避免緩慢的靜態 WMI 查詢卡住首波資料顯示。
 */
function init() {
  applyOpacity(dom.opacitySlider ? dom.opacitySlider.value : DEFAULT_OPACITY_PERCENT);
  syncStartupTooltip(Boolean(dom.startupToggle && dom.startupToggle.checked));

  const startupTask = window.api.getStartupSetting()
    .then((isStartup) => {
      const enabled = Boolean(isStartup);
      dom.startupToggle.checked = enabled;
      syncStartupTooltip(enabled);
    })
    .catch((err) => {
      console.error('Error fetching startup setting:', err);
    });

  const staticTask = window.api.getStaticData()
    .then((data) => {
      if (data) applyStaticData(data);
    })
    .catch((err) => {
      console.error('Error fetching static data:', err);
    });

  runPollCycle();
  return Promise.all([startupTask, staticTask]);
}

/**
 * Cancel any scheduled poll timer so at most one timer exists at any time.
 * 清除待執行的輪詢計時器，確保同一時間最多只存在一個排程計時器。
 */
function clearPollTimer() {
  if (pollTimerId !== null) {
    clearTimeout(pollTimerId);
    pollTimerId = null;
  }
}

/**
 * Schedule the next poll cycle only while the widget remains visible on screen.
 * 僅在視窗可見時排程下一次輪詢，隱藏至系統匣期間不安排計時器。
 */
function scheduleNextPoll() {
  clearPollTimer();
  if (document.hidden) return;
  pollTimerId = setTimeout(runPollCycle, POLL_INTERVAL_MS);
}

/**
 * Run one telemetry poll with an in-flight guard so slow system queries never overlap.
 * 透過執行中鎖定旗標保護單次輪詢，避免系統查詢耗時較長時發生重疊請求堆積。
 */
async function runPollCycle() {
  clearPollTimer();
  if (document.hidden) return;
  if (isPollInFlight) {
    hasPendingImmediatePoll = true;
    return;
  }

  isPollInFlight = true;
  try {
    await updateStats();
  } finally {
    isPollInFlight = false;
    if (hasPendingImmediatePoll && !document.hidden) {
      hasPendingImmediatePoll = false;
      runPollCycle();
    } else {
      hasPendingImmediatePoll = false;
      scheduleNextPoll();
    }
  }
}

/**
 * Pause polling when hidden in the system tray and refresh immediately when shown again.
 * 視窗隱藏至系統匣時立即停止輪詢以節省資源，重新顯示時立即觸發更新。
 */
function handleVisibilityChange() {
  if (document.hidden) {
    hasPendingImmediatePoll = false;
    clearPollTimer();
  } else {
    runPollCycle();
  }
}

/**
 * Get the latest dynamic telemetry snapshot from the main process and update the UI.
 * 向主行程取得最新動態監控資料並更新畫面。
 */
async function updateStats() {
  try {
    const stats = await window.api.getDynamicData();
    if (!stats) return;
    applyDynamicStats(stats);
  } catch (err) {
    console.error(err);
  }
}

// ============================================================================
// Telemetry Section Renderers / 各硬體區塊畫面更新
// ============================================================================

/**
 * Apply static CPU, RAM capacity, and GPU cards, then backfill any earlier dynamic snapshot.
 * 套用處理器型號、記憶體總量與顯示卡卡片，若動態資料較早抵達則立即補上記憶體比例與顯示卡數值。
 */
function applyStaticData(data) {
  staticData = data;
  const rawModel = (data.cpuModel || '').trim();
  const cores = Number.isFinite(data.cpuCores) && data.cpuCores > 0 ? data.cpuCores : 0;
  const truncatedModel = rawModel.substring(0, MAX_CPU_MODEL_LENGTH);
  const cpuLabel = truncatedModel
    ? (cores ? `${truncatedModel} · ${cores}C` : truncatedModel)
    : '...';
  const cpuTooltip = rawModel
    ? (cores ? `${rawModel} (${cores} Cores)` : rawModel)
    : '';

  setTextIfChanged(dom.cpuModel, cpuLabel);
  setTitleIfChanged(dom.cpuModel, cpuTooltip);

  if (data.memTotal > 0) {
    const memTotalGB = (data.memTotal / BYTES_PER_GB).toFixed(1);
    setTextIfChanged(dom.memTotal, `${memTotalGB} GB`);
  }

  renderGpuCards(Array.isArray(data.gpus) ? data.gpus : []);

  if (latestStats) {
    renderRamStats(latestStats);
    renderGpuStats(latestStats.gpus);
  }
}

/**
 * Store the latest dynamic snapshot and update CPU, RAM, GPU, network, and disk sections.
 * 儲存最新動態快照，依序更新處理器、記憶體、顯示卡、網路與硬碟區塊。
 */
function applyDynamicStats(stats) {
  latestStats = stats;
  renderCpuStats(stats);
  renderRamStats(stats);
  renderGpuStats(stats.gpus);
  renderNetworkStats(stats.network);
  renderDiskStats(stats.disks);
}

/**
 * Update CPU utilization, temperature, and the critical load (> 85%) visual state.
 * 更新處理器使用率、溫度，以及負載超過 85% 時的警戒狀態樣式。
 */
function renderCpuStats(stats) {
  const cpuLoad = clampPercent(Math.round(stats.cpuLoad || 0));
  const cpuTemp = Math.round(stats.cpuTemp || 0);

  setTextIfChanged(dom.cpuLoad, `${cpuLoad}%`);
  setBarWidthIfChanged(dom.cpuBar, cpuLoad);
  setTextIfChanged(dom.cpuTemp, cpuTemp > 0 ? `${cpuTemp}°C` : '--');

  const shouldBeCritical = cpuLoad > CRITICAL_CPU_THRESHOLD;
  if (shouldBeCritical !== isCpuCritical && dom.cpuCard) {
    isCpuCritical = shouldBeCritical;
    if (shouldBeCritical) dom.cpuCard.classList.add('critical');
    else dom.cpuCard.classList.remove('critical');
  }
}

/**
 * Update RAM usage text immediately and wait for `staticData.memTotal` before sizing the bar.
 * 立即更新已用記憶體容量，待取得 `staticData.memTotal` 後再計算進度條比例，避免啟動瞬間出現 100% 或 `NaN%`。
 */
function renderRamStats(stats) {
  const memUsed = Math.max(0, stats.memUsed || 0);
  const memUsedGB = (memUsed / BYTES_PER_GB).toFixed(1);
  setTextIfChanged(dom.memUsed, `${memUsedGB} GB`);

  if (staticData && staticData.memTotal > 0) {
    const memPercent = clampPercent((memUsed / staticData.memTotal) * 100);
    setBarWidthIfChanged(dom.memBar, memPercent.toFixed(1));
  }
}

/**
 * Build GPU cards once from static hardware inventory and cache child element references.
 * 依據靜態硬體清單一次性建立顯示卡卡片，並快取內部數值與進度條節點供後續輪詢直接寫入。
 */
function renderGpuCards(gpus) {
  dom.gpuWrapper.textContent = '';
  gpuCardRefs = [];
  if (gpus.length === 0) return;

  const target = document.createDocumentFragment ? document.createDocumentFragment() : dom.gpuWrapper;

  gpus.forEach((gpu, index) => {
    const ref = createMetricCard({
      cardClass: 'card gpu-card',
      cardId: `gpu-card-${index}`,
      iconPath: GPU_ICON_PATH,
      labelText: `GPU ${index + 1}`,
      valueId: `gpu-load-${index}`,
      initialValue: '0%',
      barId: `gpu-bar-${index}`,
      leftSubText: gpu.name || '',
      leftSubTitle: gpu.model || '',
      rightSubId: `gpu-temp-${index}`,
      rightSubText: '--°C'
    });

    const vendor = detectGpuVendor(gpu);
    if (vendor) ref.card.setAttribute('data-vendor', vendor);

    gpuCardRefs.push({
      card: ref.card,
      loadEl: ref.valueEl,
      barEl: ref.barEl,
      tempEl: ref.rightSubEl
    });
    target.appendChild(ref.card);
  });

  if (target !== dom.gpuWrapper) {
    dom.gpuWrapper.appendChild(target);
  }
}

/**
 * Update cached GPU card nodes with live utilization and core temperature.
 * 使用已快取的顯示卡節點更新即時核心使用率與溫度。
 */
function renderGpuStats(gpus) {
  if (!Array.isArray(gpus) || gpuCardRefs.length === 0) return;

  // shortcut: matches GPUs by filtered controller index, key by bus/PCI ID if eGPU hot-plug reorders controllers.
  // 捷徑作法：目前依過濾後的控制器索引配對顯示卡；若日後支援外接顯示卡熱插拔導致順序變動，改以匯流排或 PCI ID 對應。
  const count = Math.min(gpus.length, gpuCardRefs.length);
  for (let i = 0; i < count; i++) {
    const gpu = gpus[i];
    const ref = gpuCardRefs[i];
    const load = clampPercent(Math.round(gpu.utilization || 0));
    const temp = Math.round(gpu.temperature || 0);

    setTextIfChanged(ref.loadEl, `${load}%`);
    setBarWidthIfChanged(ref.barEl, load);
    setTextIfChanged(ref.tempEl, temp > 0 ? `${temp}°C` : '--');
  }
}

/**
 * Update live download speed, upload speed, combined throughput, and cumulative byte totals.
 * 更新即時下載速率、上傳速率、總吞吐速率與累計傳輸流量。
 */
function renderNetworkStats(network) {
  if (!network) return;
  const downSpeed = Math.max(0, network.downloadSpeed || 0);
  const upSpeed = Math.max(0, network.uploadSpeed || 0);

  setTextIfChanged(dom.netDownload, formatSpeed(downSpeed));
  setTextIfChanged(dom.netUpload, formatSpeed(upSpeed));
  setTextIfChanged(dom.netSpeed, formatSpeed(downSpeed + upSpeed));
  setTextIfChanged(dom.netTotalDown, `DL: ${formatBytes(network.totalDownloaded)}`);
  setTextIfChanged(dom.netTotalUp, `UL: ${formatBytes(network.totalUploaded)}`);
}

/**
 * Build a descriptive hover tooltip with mount path, filesystem type, and byte capacity.
 * 組合包含掛載路徑、檔案系統格式與容量的硬碟懸停提示字串。
 */
function formatDiskTooltip(disk) {
  const mountLabel = disk.mount && disk.mount !== disk.fs ? `${disk.fs} (${disk.mount})` : `${disk.fs}`;
  const fsType = disk.type ? ` · ${disk.type}` : '';
  return `${mountLabel}${fsType} — ${formatBytes(disk.used)} / ${formatBytes(disk.size)}`;
}

/**
 * Sync disk cards (> 1 GB volumes), remove unplugged drives, and update cached usage nodes.
 * 同步大於 1 GB 的硬碟卡片，自動移除已拔除的外接磁碟並更新已快取的容量節點。
 */
function renderDiskStats(disks) {
  if (!Array.isArray(disks)) return;
  const validDisks = disks.filter((d) => d && d.size > MIN_DISK_SIZE_BYTES);

  while (diskCardRefs.length > validDisks.length) {
    const removed = diskCardRefs.pop();
    if (removed.card.remove) removed.card.remove();
    else if (dom.diskWrapper.removeChild) dom.diskWrapper.removeChild(removed.card);
  }

  // shortcut: reuses disk card slots by index, key by mount point if removable drives reorder frequently.
  // 捷徑作法：目前依索引重用硬碟卡片槽位；若外接磁碟頻繁變動順序，改以掛載點作為鍵值對應。
  validDisks.forEach((disk, index) => {
    const usedText = `Used: ${formatBytes(disk.used)}`;
    const totalText = `Total: ${formatBytes(disk.size)}`;
    const diskTooltip = formatDiskTooltip(disk);

    let ref = diskCardRefs[index];
    if (!ref) {
      const created = createMetricCard({
        cardClass: 'card disk-card',
        cardId: `disk-card-${index}`,
        iconPath: DISK_ICON_PATH,
        labelText: `DISK (${disk.fs})`,
        valueId: `disk-use-${index}`,
        initialValue: '0%',
        barId: `disk-bar-${index}`,
        leftSubId: `disk-name-${index}`,
        leftSubText: usedText,
        leftSubTitle: diskTooltip,
        rightSubId: `disk-total-${index}`,
        rightSubText: totalText
      });
      ref = {
        card: created.card,
        labelEl: created.labelEl,
        useEl: created.valueEl,
        barEl: created.barEl,
        usedEl: created.leftSubEl,
        totalEl: created.rightSubEl
      };
      diskCardRefs.push(ref);
      dom.diskWrapper.appendChild(ref.card);
    }

    const use = clampPercent(Math.round(disk.use || 0));
    setTextIfChanged(ref.labelEl, `DISK (${disk.fs})`);
    setTextIfChanged(ref.useEl, `${use}%`);
    setBarWidthIfChanged(ref.barEl, use);
    setTextIfChanged(ref.usedEl, usedText);
    setTitleIfChanged(ref.usedEl, diskTooltip);
    setTextIfChanged(ref.totalEl, totalText);
  });
}

// ============================================================================
// DOM Card Builders & Formatting Utilities / 卡片建構輔助與數值格式化函式
// ============================================================================

/**
 * Create a GPU or disk card via DOM APIs (avoiding `innerHTML` parsing) and return element refs.
 * 使用原生 DOM API 建立顯示卡或硬碟卡片（避免 `innerHTML` 字串解析），並回傳內部節點參照。
 */
function createMetricCard(config) {
  const card = document.createElement('div');
  card.className = config.cardClass;
  card.id = config.cardId;

  const header = document.createElement('div');
  header.className = 'card-header';

  const headerLeft = document.createElement('div');
  headerLeft.className = 'card-header-left';
  headerLeft.appendChild(createSvgIcon(config.iconPath));

  const labelEl = document.createElement('span');
  labelEl.className = 'label';
  setTextIfChanged(labelEl, config.labelText);
  headerLeft.appendChild(labelEl);

  const valueEl = document.createElement('span');
  valueEl.className = 'value';
  valueEl.id = config.valueId;
  setTextIfChanged(valueEl, config.initialValue);

  header.appendChild(headerLeft);
  header.appendChild(valueEl);

  const barContainer = document.createElement('div');
  barContainer.className = 'bar-container';

  const barEl = document.createElement('div');
  barEl.className = 'bar-fill';
  barEl.id = config.barId;
  barContainer.appendChild(barEl);

  const subStat = document.createElement('div');
  subStat.className = 'sub-stat';

  const leftSubEl = document.createElement('span');
  if (config.leftSubId) leftSubEl.id = config.leftSubId;
  if (config.leftSubTitle) setTitleIfChanged(leftSubEl, config.leftSubTitle);
  setTextIfChanged(leftSubEl, config.leftSubText);

  const rightSubEl = document.createElement('span');
  rightSubEl.className = 'sub-value';
  if (config.rightSubId) rightSubEl.id = config.rightSubId;
  setTextIfChanged(rightSubEl, config.rightSubText);

  subStat.appendChild(leftSubEl);
  subStat.appendChild(rightSubEl);

  card.appendChild(header);
  card.appendChild(barContainer);
  card.appendChild(subStat);

  return { card, labelEl, valueEl, barEl, leftSubEl, rightSubEl };
}

/**
 * Build a decorative 24x24 inline SVG icon in the SVG namespace with `aria-hidden="true"`.
 * 建立 `aria-hidden="true"` 的 24x24 裝飾用 SVG 圖示節點。
 */
function createSvgIcon(pathData) {
  const createEl = (tag) => (
    document.createElementNS ? document.createElementNS(SVG_NS, tag) : document.createElement(tag)
  );
  const svg = createEl('svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = createEl('path');
  path.setAttribute('d', pathData);
  svg.appendChild(path);
  return svg;
}

/**
 * Map a GPU model or vendor string to its CSS brand accent (`nvidia`, `amd`, `intel`, or empty).
 * 依顯示卡型號或廠商名稱判斷品牌主題屬性（優先比對型號字串以涵蓋各家板卡廠命名）。
 */
function detectGpuVendor(gpu) {
  const model = (gpu.model || '').toLowerCase();
  const vendor = (gpu.vendor || '').toLowerCase();

  if (/geforce|nvidia|rtx|gtx|quadro/.test(model)) return 'nvidia';
  if (/radeon|amd|ryzen|firepro/.test(model)) return 'amd';
  if (/intel|arc|uhd|iris/.test(model)) return 'intel';

  if (vendor.includes('nvidia')) return 'nvidia';
  if (vendor.includes('amd') || vendor.includes('advanced micro')) return 'amd';
  if (vendor.includes('intel')) return 'intel';
  return '';
}

/**
 * Write `textContent` only when the string differs from the cached value for that element.
 * 僅在文字內容與上次快取值不同時才寫入 `textContent`，避免觸發多餘的樣式重算。
 */
function setTextIfChanged(el, text) {
  if (!el || lastTextByEl.get(el) === text) return;
  lastTextByEl.set(el, text);
  el.textContent = text;
}

/**
 * Write `title` tooltip text only when the string differs from the cached value.
 * 僅在提示文字與上次快取值不同時才更新 `title` 屬性。
 */
function setTitleIfChanged(el, title) {
  if (!el || lastTitleByEl.get(el) === title) return;
  lastTitleByEl.set(el, title);
  el.title = title;
}

/**
 * Write `style.width` percentage only when the formatted width differs from the cached value.
 * 僅在百分比寬度改變時才更新 `style.width`，避免未變動時觸發 CSS 過渡與重繪。
 */
function setBarWidthIfChanged(el, percent) {
  if (!el) return;
  const width = `${percent}%`;
  if (lastWidthByEl.get(el) === width) return;
  lastWidthByEl.set(el, width);
  el.style.width = width;
}

/**
 * Clamp a numeric percentage into `[0, 100]` and return `0` for non-finite inputs.
 * 將百分比數值限制在 `0` 到 `100` 之間，遇到非有限數值時回傳 `0`。
 */
function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/**
 * Format a byte count into human-readable IEC binary units (`B` through `PB`).
 * 將位元組數值換算為易讀的容量單位（`B` 至 `PB`），小於 1 或異常值統一回傳 `0 B`。
 */
function formatBytes(bytes, decimals = 1) {
  if (!Number.isFinite(bytes) || bytes < 1) return '0 B';
  const precision = decimals < 0 ? 0 : decimals;
  const unitIndex = Math.min(
    Math.floor(Math.log(bytes) / Math.log(BYTES_PER_KB)),
    BYTE_UNITS.length - 1
  );
  return `${parseFloat((bytes / (BYTES_PER_KB ** unitIndex)).toFixed(precision))} ${BYTE_UNITS[unitIndex]}`;
}

/**
 * Format a throughput rate in bytes per second into `B/s` through `GB/s`.
 * 將每秒位元組傳輸率換算為 `B/s` 至 `GB/s`，小於 1 或異常值統一回傳 `0 B/s`。
 */
function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec < 1) return '0 B/s';
  const unitIndex = Math.min(
    Math.floor(Math.log(bytesPerSec) / Math.log(BYTES_PER_KB)),
    SPEED_UNITS.length - 1
  );
  return `${parseFloat((bytesPerSec / (BYTES_PER_KB ** unitIndex)).toFixed(1))} ${SPEED_UNITS[unitIndex]}`;
}

bindEvents();
init();
