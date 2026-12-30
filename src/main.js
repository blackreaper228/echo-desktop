const {
  app,
  BrowserWindow,
  WebContentsView,
  Tray,
  Menu,
  dialog,
  nativeImage,
  session,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  shell,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('node:path');
const fs = require('node:fs');

const ECHO_URL = 'https://echo.zaum.xyz/v2';
const ECHO_ORIGIN = 'https://echo.zaum.xyz';
const SESSION_PARTITION = 'persist:echo';
const TITLEBAR_HEIGHT = 36;

const DEFAULT_SHORTCUTS = {
  toggleMic: 'Control+Shift+M',
  toggleDeafen: 'Control+Shift+V',
  saveClip: 'Control+Shift+C',
  toggleWindow: '',
  soundpad_1: '',
  soundpad_2: '',
  soundpad_3: '',
  soundpad_4: '',
  soundpad_5: '',
  soundpad_6: '',
};

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let echoView = null;
let isHtmlFullscreen = false;
let pickerWindow = null;
let shortcutsWindow = null;
let tray = null;
let isQuitting = false;
let isRecordingShortcuts = false;
let pendingPickerResolve = null;
let shortcutStatuses = {};
let isCheckingUpdate = false;
let manualUpdateCheck = false;
let updateState = {
  phase: 'idle',
  version: null,
  currentVersion: '',
  percent: 0,
  transferred: 0,
  total: 0,
  bytesPerSecond: 0,
  releaseNotes: '',
  error: null,
};

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      openAtLogin: false,
      startMinimized: false,
      soundpadScope: parsed.soundpadScope === 'room' ? 'room' : 'personal',
      ...parsed,
      shortcuts: {
        ...DEFAULT_SHORTCUTS,
        ...(parsed.shortcuts || {}),
      },
    };
  } catch {
    return {
      openAtLogin: false,
      startMinimized: false,
      soundpadScope: 'personal',
      shortcuts: { ...DEFAULT_SHORTCUTS },
    };
  }
}

function saveSettings(settings) {
  try {
    fs.writeFileSync(getSettingsPath(), JSON.stringify(settings, null, 2), 'utf8');
  } catch {
    // Ignore write failure
  }
}

function applyAutoStart(settings) {
  if (!app.isPackaged) return;
  const args = settings.startMinimized ? ['--hidden'] : [];
  app.setLoginItemSettings({
    openAtLogin: Boolean(settings.openAtLogin),
    path: process.execPath,
    args,
  });
}

function getAppIconPath() {
  const ico = path.join(__dirname, '..', 'build', 'icon.ico');
  const png = path.join(__dirname, '..', 'build', 'icon.png');
  return fs.existsSync(ico) ? ico : png;
}

function getTrayIcon() {
  const png = path.join(__dirname, '..', 'build', 'icon.png');
  const img = nativeImage.createFromPath(png);
  return img.resize({ width: 16, height: 16 });
}

function getEchoWebContents() {
  if (!echoView || echoView.webContents.isDestroyed()) return null;
  return echoView.webContents;
}

function syncEchoViewBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || !echoView) return;
  const [width, height] = mainWindow.getContentSize();
  if (isHtmlFullscreen || mainWindow.isFullScreen()) {
    echoView.setBounds({ x: 0, y: 0, width, height });
  } else {
    echoView.setBounds({
      x: 0,
      y: TITLEBAR_HEIGHT,
      width,
      height: Math.max(0, height - TITLEBAR_HEIGHT),
    });
  }
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  getEchoWebContents()?.focus();
}

function formatReleaseNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') {
    return notes.replace(/<[^>]+>/g, '').trim();
  }
  if (Array.isArray(notes)) {
    return notes
      .map((entry) => (typeof entry === 'string' ? entry : entry?.note || ''))
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();
  }
  return '';
}

function openUpdateModal() {
  showMainWindow();
  const wc = getEchoWebContents();
  if (wc) wc.send('desktop:open-update-modal', updateState);
}

function setUpdateState(next, statusText) {
  updateState = { ...updateState, currentVersion: app.getVersion(), ...next };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:update-state', updateState);
  }
  const wc = getEchoWebContents();
  if (wc) {
    wc.send('desktop:update-state', updateState);
    if (statusText) wc.send('updater:status', { text: statusText });
  }
  if (tray) tray.setToolTip(statusText ? `Echo — ${statusText}` : 'Echo');
}

function installDownloadedUpdate() {
  if (updateState.phase !== 'downloaded') return;
  setUpdateState(
    { phase: 'installing', percent: 100, error: null },
    `Устанавливаем Echo v${updateState.version || ''}…`
  );
  openUpdateModal();
  setTimeout(() => {
    isQuitting = true;
    // isSilent = true (no native NSIS wizard), isForceRunAfter = true (auto-relaunch Echo)
    autoUpdater.quitAndInstall(true, true);
  }, 450);
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    setUpdateState({ phase: 'checking', error: null }, 'Проверяем обновления…');
  });

  autoUpdater.on('update-available', (info) => {
    isCheckingUpdate = false;
    setUpdateState(
      {
        phase: 'available',
        version: info.version,
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        error: null,
      },
      `Доступно обновление v${info.version}`
    );
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      openUpdateModal();
    }
  });

  autoUpdater.on('update-not-available', () => {
    isCheckingUpdate = false;
    setUpdateState(
      { phase: 'up-to-date', version: null, percent: 0, error: null },
      `Echo v${app.getVersion()} (актуальна)`
    );
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      openUpdateModal();
    }
  });

  autoUpdater.on('download-progress', (progress) => {
    const pct = Math.round(progress.percent || 0);
    setUpdateState(
      {
        phase: 'downloading',
        percent: pct,
        transferred: Number(progress.transferred || 0),
        total: Number(progress.total || 0),
        bytesPerSecond: Number(progress.bytesPerSecond || 0),
        error: null,
      },
      `Загрузка обновления: ${pct}%`
    );
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(Math.min(1, Math.max(0, pct / 100)));
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(-1);
    setUpdateState(
      {
        phase: 'downloaded',
        version: info.version,
        percent: 100,
        releaseNotes: formatReleaseNotes(info.releaseNotes) || updateState.releaseNotes,
        error: null,
      },
      `Echo v${info.version} готов к установке`
    );
  });

  autoUpdater.on('error', (err) => {
    isCheckingUpdate = false;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(-1);
    const errText = String(err?.message || err || 'Неизвестная ошибка');
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      setUpdateState({ phase: 'error', percent: 0, error: errText }, `Echo v${app.getVersion()}`);
      openUpdateModal();
    } else {
      setUpdateState({ phase: 'idle', percent: 0, error: null }, `Echo v${app.getVersion()}`);
    }
  });
}

function startDownloadUpdate() {
  if (updateState.phase !== 'available' && updateState.phase !== 'error') return;
  setUpdateState(
    { phase: 'downloading', percent: 0, transferred: 0, total: 0, bytesPerSecond: 0, error: null },
    `Скачиваем v${updateState.version || ''}…`
  );
  openUpdateModal();
  void autoUpdater.downloadUpdate().catch((err) => {
    const errText = String(err?.message || err || 'Не удалось скачать обновление');
    setUpdateState({ phase: 'error', percent: 0, error: errText }, `Echo v${app.getVersion()}`);
    openUpdateModal();
  });
}

async function checkForUpdates(manual = false) {
  if (!app.isPackaged) {
    if (manual) {
      setUpdateState({ phase: 'dev', error: null }, `Echo v${app.getVersion()} (dev)`);
      openUpdateModal();
    }
    return;
  }
  if (updateState.phase === 'downloading' || updateState.phase === 'installing') {
    if (manual) openUpdateModal();
    return;
  }
  if (updateState.phase === 'downloaded') {
    if (manual) openUpdateModal();
    return;
  }
  if (isCheckingUpdate) {
    if (manual) openUpdateModal();
    return;
  }
  isCheckingUpdate = true;
  manualUpdateCheck = manual;
  if (manual) {
    setUpdateState({ phase: 'checking', error: null }, 'Проверяем обновления…');
    openUpdateModal();
  }
  try {
    await autoUpdater.checkForUpdates();
  } catch {
    isCheckingUpdate = false;
  }
}

function triggerEchoButton(shortcutKey) {
  const wc = getEchoWebContents();
  if (!wc) return;
  wc.send('desktop:trigger-action', shortcutKey);
}

function triggerSoundpadSlot(slotNumber, scope) {
  const wc = getEchoWebContents();
  if (!wc) return;
  const safeScope = scope === 'room' ? 'room' : 'personal';
  const script = `(async () => {
    const trigger = document.querySelector('button[aria-label="Саундпад"]');
    if (!trigger || trigger.disabled) return false;
    const wasOpen = trigger.getAttribute('data-state') === 'open';
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    if (!wasOpen) trigger.click();

    let grid = null;
    for (let i = 0; i < 15; i++) {
      grid = document.getElementById('echo-soundpad-slots');
      if (grid) break;
      await wait(20);
    }
    if (!grid) return false;

    const tab = document.getElementById('echo-soundpad-tab-${safeScope}');
    if (tab && tab.getAttribute('aria-selected') !== 'true') {
      tab.click();
      await wait(120);
    }

    const buttons = grid.querySelectorAll('button');
    const target = buttons[${slotNumber - 1}];
    if (target && target.dataset.empty !== 'true' && !target.disabled) {
      target.click();
    }

    if (!wasOpen) {
      await wait(40);
      if (trigger.getAttribute('data-state') === 'open') trigger.click();
    }
    return true;
  })();`;
  void wc.executeJavaScript(script, true).catch(() => undefined);
}

function runAction(actionId) {
  if (actionId === 'toggleMic') {
    triggerEchoButton('M');
  } else if (actionId === 'toggleDeafen') {
    triggerEchoButton('V');
  } else if (actionId === 'saveClip') {
    triggerEchoButton('C');
  } else if (actionId === 'toggleWindow') {
    if (!mainWindow) return;
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showMainWindow();
    }
  } else if (/^soundpad_([1-6])$/.test(actionId)) {
    const slotNum = Number(actionId.split('_')[1]);
    const { soundpadScope } = loadSettings();
    triggerSoundpadSlot(slotNum, soundpadScope);
  }
}

function registerGlobalShortcuts() {
  globalShortcut.unregisterAll();
  shortcutStatuses = {};
  if (isRecordingShortcuts) return shortcutStatuses;

  const { shortcuts } = loadSettings();
  for (const [actionId, accel] of Object.entries(shortcuts)) {
    if (!accel) continue;
    try {
      const ok = globalShortcut.register(accel, () => runAction(actionId));
      shortcutStatuses[actionId] = ok
        ? { ok: true }
        : { ok: false, error: 'Комбинация занята другой программой' };
    } catch {
      shortcutStatuses[actionId] = { ok: false, error: 'Неподдерживаемая комбинация' };
    }
  }
  return shortcutStatuses;
}

function openSettingsModal(tab = 'general') {
  showMainWindow();
  const wc = getEchoWebContents();
  if (wc) wc.send('desktop:open-settings-modal', tab);
}

function toggleSettingsModal(tab = 'general') {
  showMainWindow();
  const wc = getEchoWebContents();
  if (wc) wc.send('desktop:toggle-settings-modal', tab);
}

ipcMain.on('window:minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});

ipcMain.on('window:toggle-maximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
});

ipcMain.on('window:close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

ipcMain.handle('window:is-maximized', () => {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized());
});

ipcMain.handle('shortcuts:get', () => {
  const { shortcuts, soundpadScope } = loadSettings();
  return { shortcuts, soundpadScope, statuses: shortcutStatuses };
});

ipcMain.handle('shortcuts:save', (_event, payload) => {
  const current = loadSettings();
  const nextShortcuts = payload?.shortcuts
    ? { ...DEFAULT_SHORTCUTS, ...(current.shortcuts || {}), ...payload.shortcuts }
    : current.shortcuts;
  const nextScope = payload?.soundpadScope
    ? (payload.soundpadScope === 'room' ? 'room' : 'personal')
    : current.soundpadScope;
  saveSettings({ ...current, shortcuts: nextShortcuts, soundpadScope: nextScope });
  isRecordingShortcuts = false;
  const statuses = registerGlobalShortcuts();
  return { shortcuts: nextShortcuts, soundpadScope: nextScope, statuses };
});

ipcMain.handle('shortcuts:reset', () => {
  const current = loadSettings();
  const shortcuts = { ...DEFAULT_SHORTCUTS };
  saveSettings({ ...current, shortcuts, soundpadScope: 'personal' });
  isRecordingShortcuts = false;
  const statuses = registerGlobalShortcuts();
  return { shortcuts, soundpadScope: 'personal', statuses };
});

function notifyAutoStartState(settings) {
  const wc = getEchoWebContents();
  if (wc) {
    wc.send('autostart:state', {
      openAtLogin: Boolean(settings.openAtLogin),
      startMinimized: Boolean(settings.startMinimized),
      isPackaged: app.isPackaged,
    });
  }
}

ipcMain.handle('autostart:get', () => {
  const { openAtLogin, startMinimized } = loadSettings();
  return {
    openAtLogin: Boolean(openAtLogin),
    startMinimized: Boolean(startMinimized),
    isPackaged: app.isPackaged,
  };
});

ipcMain.handle('autostart:set', (_event, payload) => {
  const current = loadSettings();
  const next = {
    ...current,
    openAtLogin:
      payload?.openAtLogin !== undefined
        ? Boolean(payload.openAtLogin)
        : Boolean(current.openAtLogin),
    startMinimized:
      payload?.startMinimized !== undefined
        ? Boolean(payload.startMinimized)
        : Boolean(current.startMinimized),
  };
  saveSettings(next);
  applyAutoStart(next);
  updateTrayMenu();
  notifyAutoStartState(next);
  return {
    openAtLogin: Boolean(next.openAtLogin),
    startMinimized: Boolean(next.startMinimized),
    isPackaged: app.isPackaged,
  };
});

ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('updater:check', async () => {
  await checkForUpdates(true);
});

ipcMain.handle('desktop:get-update-state', () => ({
  ...updateState,
  currentVersion: app.getVersion(),
}));

ipcMain.on('desktop:open-settings', () => {
  openSettingsModal('general');
});

ipcMain.on('desktop:deafen-state', (_event, payload) => {
  const deafened = Boolean(payload?.deafened);
  const wc = getEchoWebContents();
  if (wc) {
    wc.setAudioMuted(deafened);
  }
  if (payload?.playSound && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('sound:deafen', deafened);
  }
});

ipcMain.on('desktop:update-action', () => {
  if (updateState.phase === 'available') {
    startDownloadUpdate();
  } else if (updateState.phase === 'downloading' || updateState.phase === 'installing') {
    openUpdateModal();
  } else if (updateState.phase === 'downloaded') {
    installDownloadedUpdate();
  } else if (updateState.phase === 'error') {
    void checkForUpdates(true);
  }
});

ipcMain.on('shortcuts:recording', (_event, active) => {
  isRecordingShortcuts = Boolean(active);
  if (isRecordingShortcuts) {
    globalShortcut.unregisterAll();
  } else {
    registerGlobalShortcuts();
  }
});

function updateTrayMenu() {
  if (!tray) return;
  const settings = loadSettings();
  const menu = Menu.buildFromTemplate([
    {
      label: 'Открыть Echo',
      click: () => showMainWindow(),
    },
    {
      label: 'Настройки и хоткеи…',
      click: () => openSettingsModal('hotkeys'),
    },
    {
      label: `Проверить обновления (v${app.getVersion()})…`,
      click: () => void checkForUpdates(true),
    },
    { type: 'separator' },
    {
      label: 'Запускать при включении Windows',
      type: 'checkbox',
      checked: Boolean(settings.openAtLogin),
      click: (item) => {
        const next = { ...loadSettings(), openAtLogin: item.checked };
        saveSettings(next);
        applyAutoStart(next);
        updateTrayMenu();
        notifyAutoStartState(next);
      },
    },
    {
      label: 'Запускать свёрнутым в трей',
      type: 'checkbox',
      checked: Boolean(settings.startMinimized),
      enabled: Boolean(settings.openAtLogin),
      click: (item) => {
        const next = { ...loadSettings(), startMinimized: item.checked };
        saveSettings(next);
        applyAutoStart(next);
        updateTrayMenu();
        notifyAutoStartState(next);
      },
    },
    { type: 'separator' },
    {
      label: 'Перезагрузить комнату',
      click: () => {
        getEchoWebContents()?.loadURL(ECHO_URL);
      },
    },
    {
      label: 'Выйти из Echo',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(getTrayIcon());
  tray.setToolTip('Echo');
  tray.on('click', () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) {
      mainWindow.focus();
    } else {
      showMainWindow();
    }
  });
  updateTrayMenu();
}

async function openScreenPicker(sources) {
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    pickerWindow.focus();
    return null;
  }

  return new Promise((resolve) => {
    pendingPickerResolve = resolve;

    pickerWindow = new BrowserWindow({
      width: 740,
      height: 540,
      minWidth: 580,
      minHeight: 420,
      parent: mainWindow || undefined,
      modal: Boolean(mainWindow),
      backgroundColor: '#09090b',
      title: 'Выбор экрана для демонстрации — Echo',
      icon: getAppIconPath(),
      autoHideMenuBar: true,
      resizable: true,
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    pickerWindow.setMenuBarVisibility(false);

    const payload = sources.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.id.startsWith('screen:') ? 'screen' : 'window',
      thumbnail: s.thumbnail.toDataURL(),
      appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    }));

    pickerWindow.webContents.once('did-finish-load', () => {
      pickerWindow?.webContents.send('picker:sources', payload);
    });

    pickerWindow.on('closed', () => {
      pickerWindow = null;
      if (pendingPickerResolve) {
        const done = pendingPickerResolve;
        pendingPickerResolve = null;
        done(null);
      }
    });

    void pickerWindow.loadFile(path.join(__dirname, 'picker.html'));
  });
}

ipcMain.on('picker:select', (_event, selection) => {
  if (pendingPickerResolve) {
    const done = pendingPickerResolve;
    pendingPickerResolve = null;
    done(selection);
  }
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    pickerWindow.close();
  }
});

ipcMain.on('picker:cancel', () => {
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    pickerWindow.close();
  }
});

function configureEchoSession() {
  const echoSession = session.fromPartition(SESSION_PARTITION);

  const allowedPermissions = new Set([
    'media',
    'audioCapture',
    'videoCapture',
    'display-capture',
    'mediaKeySystem',
    'notifications',
    'fullscreen',
    'clipboard-read',
    'clipboard-sanitized-write',
    'speaker-selection',
  ]);

  echoSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const url = webContents.getURL();
    if (url.startsWith(ECHO_ORIGIN) && allowedPermissions.has(permission)) {
      callback(true);
      return;
    }
    callback(false);
  });

  echoSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const origin = requestingOrigin || webContents?.getURL() || '';
    if (origin.startsWith(ECHO_ORIGIN) && allowedPermissions.has(permission)) {
      return true;
    }
    return false;
  });

  echoSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 360, height: 202 },
        fetchWindowIcons: true,
      });

      const filtered = sources.filter(
        (s) => s.name !== 'Выбор экрана для демонстрации — Echo'
      );
      if (!filtered.length) {
        callback({});
        return;
      }

      const choice = await openScreenPicker(filtered);
      if (!choice || !choice.id) {
        callback({});
        return;
      }

      const selected = filtered.find((s) => s.id === choice.id);
      if (!selected) {
        callback({});
        return;
      }

      if (choice.withAudio && process.platform === 'win32') {
        callback({ video: selected, audio: 'loopback' });
      } else {
        callback({ video: selected });
      }
    } catch {
      callback({});
    }
  });
}

function attachWindowShortcuts(wc) {
  wc.on('before-input-event', (event, input) => {
    if (isRecordingShortcuts) return;
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    const isCtrl = input.control || input.meta;
    const keyLower = (input.key || '').toLowerCase();
    const isK = input.code === 'KeyK' || keyLower === 'k' || keyLower === 'л';
    const isR = input.code === 'KeyR' || keyLower === 'r' || keyLower === 'к';
    if (isCtrl && !input.alt && !input.shift && isK) {
      event.preventDefault();
      toggleSettingsModal('general');
    } else if (isCtrl && !input.alt && !input.shift && isR) {
      event.preventDefault();
      getEchoWebContents()?.loadURL(ECHO_URL);
    }
  });
}

function createMainWindow(startHidden) {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: !startHidden,
    backgroundColor: '#09090b',
    title: 'Echo',
    icon: getAppIconPath(),
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'titlebar-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  Menu.setApplicationMenu(null);
  mainWindow.setMenuBarVisibility(false);

  echoView = new WebContentsView({
    webPreferences: {
      partition: SESSION_PARTITION,
      preload: path.join(__dirname, 'main-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.contentView.addChildView(echoView);
  syncEchoViewBounds();

  const notifyMaximized = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:maximized-change', mainWindow.isMaximized());
    }
    syncEchoViewBounds();
  };

  mainWindow.on('resize', syncEchoViewBounds);
  mainWindow.on('show', syncEchoViewBounds);
  mainWindow.once('ready-to-show', syncEchoViewBounds);
  mainWindow.on('maximize', notifyMaximized);
  mainWindow.on('unmaximize', notifyMaximized);
  mainWindow.on('restore', notifyMaximized);
  mainWindow.on('enter-full-screen', syncEchoViewBounds);
  mainWindow.on('leave-full-screen', syncEchoViewBounds);

  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:focus-change', true);
    }
    getEchoWebContents()?.focus();
  });

  mainWindow.on('blur', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:focus-change', false);
    }
  });

  attachWindowShortcuts(mainWindow.webContents);
  attachWindowShortcuts(echoView.webContents);

  echoView.webContents.on('enter-html-full-screen', () => {
    isHtmlFullscreen = true;
    syncEchoViewBounds();
  });

  echoView.webContents.on('leave-html-full-screen', () => {
    isHtmlFullscreen = false;
    syncEchoViewBounds();
  });

  echoView.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(ECHO_ORIGIN)) {
      return { action: 'allow' };
    }
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  echoView.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ECHO_ORIGIN) && !url.startsWith('file://')) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  echoView.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      echoView?.webContents.setAudioMuted(false);
    }
  });

  echoView.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (validatedURL && validatedURL.startsWith('file://')) return;
    void echoView?.webContents.loadFile(path.join(__dirname, 'offline.html'));
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  void mainWindow.loadFile(path.join(__dirname, 'titlebar.html'));
  void echoView.webContents.loadURL(ECHO_URL);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('ru.eecho.desktop');
    const settings = loadSettings();
    applyAutoStart(settings);
    configureEchoSession();
    createTray();

    const launchedHidden = process.argv.includes('--hidden') && settings.startMinimized;
    createMainWindow(launchedHidden);
    registerGlobalShortcuts();
    setupAutoUpdater();
    setTimeout(() => void checkForUpdates(false), 6000);
    // Also re-check quietly every 30 minutes
    setInterval(() => void checkForUpdates(false), 30 * 60 * 1000);
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
