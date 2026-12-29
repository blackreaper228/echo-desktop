const {
  app,
  BrowserWindow,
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

const DEFAULT_SHORTCUTS = {
  toggleMic: 'Control+Shift+M',
  toggleDeafen: 'Control+Shift+V',
  saveClip: 'Control+Shift+C',
  toggleWindow: '',
};

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let pickerWindow = null;
let shortcutsWindow = null;
let tray = null;
let isQuitting = false;
let isRecordingShortcuts = false;
let pendingPickerResolve = null;
let shortcutStatuses = {};
let isCheckingUpdate = false;
let manualUpdateCheck = false;

function broadcastUpdateStatus(text) {
  if (tray) tray.setToolTip(text ? `Echo — ${text}` : 'Echo');
  if (shortcutsWindow && !shortcutsWindow.isDestroyed()) {
    shortcutsWindow.webContents.send('updater:status', { text });
  }
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    broadcastUpdateStatus('Проверяем обновления…');
  });

  autoUpdater.on('update-available', async (info) => {
    isCheckingUpdate = false;
    broadcastUpdateStatus(`Доступна версия v${info.version}`);
    const parent = (shortcutsWindow && !shortcutsWindow.isDestroyed() ? shortcutsWindow : mainWindow) || undefined;
    const { response } = await dialog.showMessageBox(parent, {
      type: 'info',
      title: 'Доступно обновление Echo',
      message: `Вышла новая версия Echo v${info.version}`,
      detail: `Текущая версия: v${app.getVersion()}. Скачать и установить обновление сейчас?`,
      buttons: ['Скачать и установить', 'Позже'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      broadcastUpdateStatus(`Скачиваем v${info.version}…`);
      void autoUpdater.downloadUpdate().catch((err) => {
        broadcastUpdateStatus(`Echo v${app.getVersion()}`);
        void dialog.showMessageBox(parent, {
          type: 'error',
          title: 'Ошибка загрузки обновления',
          message: 'Не удалось скачать обновление.',
          detail: String(err?.message || err),
        });
      });
    } else {
      broadcastUpdateStatus(`Echo v${app.getVersion()}`);
    }
  });

  autoUpdater.on('update-not-available', () => {
    isCheckingUpdate = false;
    broadcastUpdateStatus(`Echo v${app.getVersion()} (актуальна)`);
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      const parent = (shortcutsWindow && !shortcutsWindow.isDestroyed() ? shortcutsWindow : mainWindow) || undefined;
      void dialog.showMessageBox(parent, {
        type: 'info',
        title: 'Обновлений нет',
        message: `У вас установлена последняя версия Echo (v${app.getVersion()})`,
        detail: 'Изменения веб-интерфейса комнаты прилетают автоматически при перезагрузке.',
      });
    }
  });

  autoUpdater.on('download-progress', (progress) => {
    const pct = Math.round(progress.percent || 0);
    broadcastUpdateStatus(`Загрузка обновления: ${pct}%`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(Math.min(1, Math.max(0, pct / 100)));
    }
  });

  autoUpdater.on('update-downloaded', async (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(-1);
    broadcastUpdateStatus(`Версия v${info.version} готова к установке`);
    const parent = (shortcutsWindow && !shortcutsWindow.isDestroyed() ? shortcutsWindow : mainWindow) || undefined;
    const { response } = await dialog.showMessageBox(parent, {
      type: 'info',
      title: 'Обновление готово',
      message: `Echo v${info.version} загружен`,
      detail: 'Перезапустить приложение, чтобы установить обновление прямо сейчас?',
      buttons: ['Перезапустить и установить', 'При следующем выходе'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      isQuitting = true;
      autoUpdater.quitAndInstall(false, true);
    }
  });

  autoUpdater.on('error', (err) => {
    isCheckingUpdate = false;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(-1);
    broadcastUpdateStatus(`Echo v${app.getVersion()}`);
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      const parent = (shortcutsWindow && !shortcutsWindow.isDestroyed() ? shortcutsWindow : mainWindow) || undefined;
      void dialog.showMessageBox(parent, {
        type: 'error',
        title: 'Не удалось проверить обновления',
        message: 'Ошибка при проверке обновлений.',
        detail: String(err?.message || err),
      });
    }
  });
}

async function checkForUpdates(manual = false) {
  if (!app.isPackaged) {
    if (manual) {
      const parent = (shortcutsWindow && !shortcutsWindow.isDestroyed() ? shortcutsWindow : mainWindow) || undefined;
      await dialog.showMessageBox(parent, {
        type: 'info',
        title: 'Режим разработки',
        message: 'Поиск обновлений работает в установленном .exe приложении.',
      });
    }
    return;
  }
  if (isCheckingUpdate) return;
  isCheckingUpdate = true;
  manualUpdateCheck = manual;
  try {
    await autoUpdater.checkForUpdates();
  } catch {
    isCheckingUpdate = false;
  }
}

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

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function triggerEchoButton(shortcutKey) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const script = `(() => {
    const btn = document.querySelector('button[aria-keyshortcuts="${shortcutKey}"]');
    if (btn && !btn.disabled) {
      btn.click();
      return true;
    }
    return false;
  })();`;
  void mainWindow.webContents.executeJavaScript(script, true).catch(() => undefined);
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

function openShortcutsWindow() {
  if (shortcutsWindow && !shortcutsWindow.isDestroyed()) {
    shortcutsWindow.show();
    shortcutsWindow.focus();
    return;
  }

  shortcutsWindow = new BrowserWindow({
    width: 620,
    height: 520,
    minWidth: 520,
    minHeight: 440,
    parent: mainWindow && mainWindow.isVisible() ? mainWindow : undefined,
    backgroundColor: '#09090b',
    title: 'Горячие клавиши — Echo',
    icon: getAppIconPath(),
    autoHideMenuBar: true,
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'shortcuts-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  shortcutsWindow.setMenuBarVisibility(false);
  shortcutsWindow.on('closed', () => {
    shortcutsWindow = null;
    if (isRecordingShortcuts) {
      isRecordingShortcuts = false;
      registerGlobalShortcuts();
    }
  });

  void shortcutsWindow.loadFile(path.join(__dirname, 'shortcuts.html'));
}

ipcMain.handle('shortcuts:get', () => {
  const { shortcuts } = loadSettings();
  return { shortcuts, statuses: shortcutStatuses };
});

ipcMain.handle('shortcuts:save', (_event, nextShortcuts) => {
  const current = loadSettings();
  const merged = {
    ...DEFAULT_SHORTCUTS,
    ...(current.shortcuts || {}),
    ...(nextShortcuts || {}),
  };
  saveSettings({ ...current, shortcuts: merged });
  isRecordingShortcuts = false;
  const statuses = registerGlobalShortcuts();
  return { shortcuts: merged, statuses };
});

ipcMain.handle('shortcuts:reset', () => {
  const current = loadSettings();
  const shortcuts = { ...DEFAULT_SHORTCUTS };
  saveSettings({ ...current, shortcuts });
  isRecordingShortcuts = false;
  const statuses = registerGlobalShortcuts();
  return { shortcuts, statuses };
});

ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('updater:check', async () => {
  await checkForUpdates(true);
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
      label: 'Горячие клавиши…',
      click: () => openShortcutsWindow(),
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
      },
    },
    { type: 'separator' },
    {
      label: 'Перезагрузить комнату',
      click: () => {
        if (mainWindow) mainWindow.loadURL(ECHO_URL);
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
    autoHideMenuBar: true,
    webPreferences: {
      partition: SESSION_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Minimal Alt-accessible menu so shortcuts settings are also reachable via Alt or Ctrl+,
  const appMenu = Menu.buildFromTemplate([
    {
      label: 'Echo',
      submenu: [
        {
          label: 'Горячие клавиши…',
          accelerator: 'CommandOrControl+,',
          click: () => openShortcutsWindow(),
        },
        {
          label: 'Проверить обновления…',
          click: () => void checkForUpdates(true),
        },
        {
          label: 'Перезагрузить комнату',
          accelerator: 'CommandOrControl+R',
          click: () => mainWindow?.loadURL(ECHO_URL),
        },
        { type: 'separator' },
        {
          label: 'Свернуть в трей',
          click: () => mainWindow?.hide(),
        },
        {
          label: 'Выйти из Echo',
          accelerator: 'Alt+F4',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(appMenu);
  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(ECHO_ORIGIN)) {
      return { action: 'allow' };
    }
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ECHO_ORIGIN) && !url.startsWith('file://')) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (validatedURL && validatedURL.startsWith('file://')) return;
    void mainWindow?.loadFile(path.join(__dirname, 'offline.html'));
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  void mainWindow.loadURL(ECHO_URL);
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
    setTimeout(() => void checkForUpdates(false), 8000);
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
