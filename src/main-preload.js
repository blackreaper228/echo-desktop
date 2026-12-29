const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoDesktop', {
  openShortcuts: () => ipcRenderer.send('desktop:open-shortcuts'),
  triggerUpdateAction: () => ipcRenderer.send('desktop:update-action'),
  getUpdateState: () => ipcRenderer.invoke('desktop:get-update-state'),
  onUpdateState: (cb) => ipcRenderer.on('desktop:update-state', (_event, state) => cb(state)),
});

const CALL_ACTIONS = [
  { id: 'toggleMic', title: 'Микрофон', desc: 'Включить или выключить микрофон в комнате', ariaKey: 'M' },
  { id: 'toggleDeafen', title: 'Звук (заглушить всех)', desc: 'Включить или выключить звук комнаты', ariaKey: 'V' },
  { id: 'saveClip', title: 'Сохранить клип', desc: 'Сохранить последний момент трансляции', ariaKey: 'C' },
  { id: 'toggleWindow', title: 'Показать / скрыть Echo', desc: 'Развернуть окно или свернуть в трей' },
];

const SOUNDPAD_ACTIONS = [1, 2, 3, 4, 5, 6].map((n) => ({
  id: `soundpad_${n}`,
  title: `Саундпад · Слот ${n}`,
  desc: `Воспроизвести звук из слота №${n} прямо в комнату`,
}));

const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
]);

function codeToElectronKey(code) {
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (/^Numpad([0-9])$/.test(code)) return 'num' + code.slice(6);
  const map = {
    Space: 'Space',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Tab: 'Tab',
    Enter: 'Return',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    NumpadAdd: 'numadd',
    NumpadSubtract: 'numsub',
    NumpadMultiply: 'nummult',
    NumpadDivide: 'numdiv',
    NumpadDecimal: 'numdec',
  };
  return map[code] || null;
}

function formatDisplay(accel) {
  if (!accel) return 'Не задано';
  return accel
    .replace(/CommandOrControl/g, 'Ctrl')
    .replace(/Super/g, 'Win')
    .replace(/num([0-9])/g, 'Num $1')
    .replace(/\+/g, ' + ');
}

let shortcutState = { shortcuts: {}, statuses: {}, soundpadScope: 'personal' };
let recordingId = null;
let modalOpen = false;
let appVersion = '';

function syncButtonTooltips() {
  const map = [
    { selector: 'button[aria-label*="микрофон" i]', id: 'toggleMic', orig: 'M' },
    { selector: 'button[aria-label*="звук" i]', id: 'toggleDeafen', orig: 'V' },
    { selector: 'button[aria-label*="клип" i]', id: 'saveClip', orig: 'C' },
  ];
  for (const item of map) {
    const btn = document.querySelector(item.selector);
    if (!btn) continue;
    if (!btn.dataset.echoAction) btn.dataset.echoAction = item.orig;
    const accel = shortcutState.shortcuts?.[item.id] || '';
    if (accel) {
      btn.setAttribute('aria-keyshortcuts', formatDisplay(accel));
    } else {
      btn.removeAttribute('aria-keyshortcuts');
    }
  }
}

// Block the web app's built-in bare M/V/C keydown handler so ONLY the user's configured global hotkeys fire.
window.addEventListener('keydown', (event) => {
  if (modalOpen) return;
  const target = event.target;
  if (target instanceof HTMLElement && (
    target.isContentEditable ||
    target.closest('input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"]')
  )) return;

  const key = /^Key[CMV]$/.test(event.code) ? event.code.slice(3).toLowerCase() : (event.key || '').toLowerCase();
  if ((key === 'm' || key === 'v' || key === 'c') && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    // Prevent Echo web's hardcoded M/V/C handler from firing independently of user's custom hotkeys
    event.stopImmediatePropagation();
  }
}, true);

function mountDesktopOverlay() {
  if (document.getElementById('echo-desktop-corner')) return;

  const style = document.createElement('style');
  style.id = 'echo-desktop-corner-style';
  style.textContent = `
    #echo-desktop-corner {
      position: fixed;
      top: 10px;
      right: 14px;
      z-index: 9990;
      display: flex;
      align-items: center;
      gap: 8px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      pointer-events: none;
    }
    #echo-desktop-corner button {
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 30px;
      padding: 0 12px;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 600;
      line-height: 1;
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease, transform 140ms ease, opacity 140ms ease;
    }
    #echo-desktop-hotkeys-btn {
      background: rgba(20, 19, 21, 0.88);
      color: #d4d4d8;
      border: 1px solid #28282b;
      backdrop-filter: blur(8px);
    }
    #echo-desktop-hotkeys-btn:hover {
      background: #252528;
      border-color: #3f3f46;
      color: #ffffff;
    }
    #echo-desktop-update-btn {
      background: #f5f5f5;
      color: #09090b;
      border: 1px solid #ffffff;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
    }
    #echo-desktop-update-btn:hover {
      background: #ffffff;
      transform: translateY(-0.5px);
    }
    #echo-desktop-update-btn[hidden] {
      display: none;
    }
    #echo-desktop-corner svg {
      width: 14px;
      height: 14px;
      flex: none;
    }
    .echo-call-header > div:last-child {
      margin-right: 112px;
    }
    body.echo-has-update .echo-call-header > div:last-child {
      margin-right: 290px;
    }
    @media (max-width: 639px) {
      .echo-call-header > div:last-child,
      body.echo-has-update .echo-call-header > div:last-child {
        margin-right: 0;
      }
    }

    /* Blurred in-app Hotkeys Modal */
    #echo-hotkeys-backdrop {
      position: fixed;
      inset: 0;
      z-index: 10000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #f4f4f5;
      opacity: 0;
      pointer-events: none;
      transition: opacity 160ms ease;
    }
    #echo-hotkeys-backdrop.open {
      opacity: 1;
      pointer-events: auto;
    }
    #echo-hotkeys-modal {
      width: min(640px, 100%);
      max-height: min(680px, calc(100vh - 40px));
      display: flex;
      flex-direction: column;
      background: #0c0c0e;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 20px;
      box-shadow: 0 32px 90px rgba(0, 0, 0, 0.78);
      overflow: hidden;
      transform: scale(0.97);
      transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
      user-select: none;
    }
    #echo-hotkeys-backdrop.open #echo-hotkeys-modal {
      transform: scale(1);
    }
    .ehm-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      padding: 18px 22px 14px;
      border-bottom: 1px solid #232327;
    }
    .ehm-header h2 {
      margin: 0 0 5px;
      font-size: 17px;
      font-weight: 600;
      color: #ffffff;
    }
    .ehm-header p {
      margin: 0;
      font-size: 12.5px;
      color: #a1a1aa;
      line-height: 1.45;
    }
    .ehm-x {
      width: 32px;
      height: 32px;
      flex: none;
      border-radius: 999px;
      border: 1px solid #28282b;
      background: #141315;
      color: #a1a1aa;
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
    }
    .ehm-x:hover { background: #27272a; color: #fff; }
    .ehm-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 22px 20px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .ehm-sec {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 10px;
      margin-bottom: 2px;
    }
    .ehm-sec:first-child { margin-top: 0; }
    .ehm-sec-title {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #71717a;
    }
    .ehm-scope {
      display: inline-flex;
      background: #141315;
      border: 1px solid #28282b;
      border-radius: 999px;
      padding: 2px;
      gap: 2px;
    }
    .ehm-scope button {
      border: 0;
      background: transparent;
      color: #a1a1aa;
      font-size: 11px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: pointer;
    }
    .ehm-scope button.active {
      background: #f4f4f5;
      color: #09090b;
    }
    .ehm-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 11px 14px;
      border-radius: 14px;
      background: #141315;
      border: 1px solid #252529;
    }
    .ehm-info { min-width: 0; flex: 1; }
    .ehm-title { font-size: 13.5px; font-weight: 600; color: #f4f4f5; }
    .ehm-desc { margin-top: 2px; font-size: 11.5px; color: #a1a1aa; }
    .ehm-status { margin-top: 4px; font-size: 11px; }
    .ehm-status.ok { color: #34d399; }
    .ehm-status.err { color: #f87171; }
    .ehm-ctrls { display: flex; align-items: center; gap: 7px; flex: none; }
    .ehm-key {
      min-width: 164px;
      height: 34px;
      padding: 0 12px;
      border-radius: 10px;
      border: 1px solid #3f3f46;
      background: #18181b;
      color: #f4f4f5;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .ehm-key:hover { border-color: #71717a; background: #27272a; }
    .ehm-key.empty { color: #71717a; font-family: inherit; font-weight: 500; }
    .ehm-key.recording {
      border-color: #34d399;
      background: #064e3b;
      color: #a7f3d0;
      font-family: inherit;
    }
    .ehm-clear {
      width: 32px;
      height: 34px;
      border-radius: 10px;
      border: 1px solid #28282b;
      background: #18181b;
      color: #a1a1aa;
      font-size: 16px;
      line-height: 1;
      cursor: pointer;
    }
    .ehm-clear:hover { background: #27272a; color: #fff; }
    .ehm-clear:disabled { opacity: 0.3; cursor: not-allowed; }
    .ehm-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 22px;
      border-top: 1px solid #232327;
      background: #09090b;
    }
    .ehm-btn {
      border: 1px solid #28282b;
      border-radius: 999px;
      padding: 7px 14px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .ehm-btn-ghost { background: #18181b; color: #d4d4d8; }
    .ehm-btn-ghost:hover { background: #27272a; }
    .ehm-btn-primary { background: #f4f4f5; color: #09090b; border-color: #f4f4f5; }
    .ehm-btn-primary:hover { background: #ffffff; }
    .ehm-hint { font-size: 11px; color: #71717a; }
  `;
  document.head.appendChild(style);

  // Corner bar
  const root = document.createElement('div');
  root.id = 'echo-desktop-corner';

  const updateBtn = document.createElement('button');
  updateBtn.id = 'echo-desktop-update-btn';
  updateBtn.type = 'button';
  updateBtn.hidden = true;
  updateBtn.addEventListener('click', () => ipcRenderer.send('desktop:update-action'));

  const hotkeysBtn = document.createElement('button');
  hotkeysBtn.id = 'echo-desktop-hotkeys-btn';
  hotkeysBtn.type = 'button';
  hotkeysBtn.title = 'Глобальные горячие клавиши (Ctrl + ,)';
  hotkeysBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect width="20" height="16" x="2" y="4" rx="2"/>
      <path d="M6 8h.001"/><path d="M10 8h.001"/><path d="M14 8h.001"/><path d="M18 8h.001"/>
      <path d="M8 12h.001"/><path d="M12 12h.001"/><path d="M16 12h.001"/><path d="M7 16h10"/>
    </svg>
    <span>Хоткеи</span>
  `;

  root.appendChild(updateBtn);
  root.appendChild(hotkeysBtn);
  document.body.appendChild(root);

  // Blurred in-app modal
  const backdrop = document.createElement('div');
  backdrop.id = 'echo-hotkeys-backdrop';
  backdrop.innerHTML = `
    <div id="echo-hotkeys-modal" role="dialog" aria-modal="true" aria-label="Глобальные горячие клавиши">
      <div class="ehm-header">
        <div>
          <h2>Горячие клавиши</h2>
          <p>Работают одинаково внутри Echo и в фоне (даже в играх). Нажмите на поле, чтобы записать комбинацию.</p>
        </div>
        <button type="button" class="ehm-x" id="ehm-close-x" aria-label="Закрыть">×</button>
      </div>
      <div class="ehm-body" id="ehm-body"></div>
      <div class="ehm-footer">
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" class="ehm-btn ehm-btn-ghost" id="ehm-reset">Сбросить</button>
          <button type="button" class="ehm-btn ehm-btn-ghost" id="ehm-check-upd">Проверить обновления</button>
        </div>
        <span class="ehm-hint" id="ehm-ver">Echo</span>
        <button type="button" class="ehm-btn ehm-btn-primary" id="ehm-done">Готово</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const bodyEl = backdrop.querySelector('#ehm-body');
  const verEl = backdrop.querySelector('#ehm-ver');
  const checkUpdBtn = backdrop.querySelector('#ehm-check-upd');

  function stopRecording() {
    if (recordingId !== null) {
      recordingId = null;
      ipcRenderer.send('shortcuts:recording', false);
      renderModal();
    }
  }

  function closeModal() {
    stopRecording();
    modalOpen = false;
    backdrop.classList.remove('open');
  }

  async function openModal() {
    shortcutState = await ipcRenderer.invoke('shortcuts:get');
    syncButtonTooltips();
    modalOpen = true;
    renderModal();
    backdrop.classList.add('open');
  }

  function renderRow(action) {
    const accel = shortcutState.shortcuts?.[action.id] || '';
    const status = shortcutState.statuses?.[action.id];
    const isRec = recordingId === action.id;

    const row = document.createElement('div');
    row.className = 'ehm-row';

    const info = document.createElement('div');
    info.className = 'ehm-info';
    info.innerHTML = `<div class="ehm-title">${action.title}</div><div class="ehm-desc">${action.desc}</div>`;
    if (accel && status) {
      const st = document.createElement('div');
      st.className = 'ehm-status ' + (status.ok ? 'ok' : 'err');
      st.textContent = status.ok ? 'Активен глобально' : (status.error || 'Занято другой программой');
      info.appendChild(st);
    }

    const ctrls = document.createElement('div');
    ctrls.className = 'ehm-ctrls';

    const keyBtn = document.createElement('button');
    keyBtn.type = 'button';
    keyBtn.className = 'ehm-key' + (isRec ? ' recording' : (!accel ? ' empty' : ''));
    keyBtn.textContent = isRec ? 'Нажмите клавиши…' : formatDisplay(accel);
    keyBtn.addEventListener('click', () => {
      if (recordingId === action.id) {
        stopRecording();
        return;
      }
      recordingId = action.id;
      ipcRenderer.send('shortcuts:recording', true);
      renderModal();
    });

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'ehm-clear';
    clearBtn.title = 'Очистить шорткат';
    clearBtn.textContent = '×';
    clearBtn.disabled = !accel;
    clearBtn.addEventListener('click', async () => {
      if (recordingId === action.id) stopRecording();
      const next = { ...shortcutState.shortcuts, [action.id]: '' };
      shortcutState = await ipcRenderer.invoke('shortcuts:save', { shortcuts: next });
      syncButtonTooltips();
      renderModal();
    });

    ctrls.appendChild(keyBtn);
    ctrls.appendChild(clearBtn);
    row.appendChild(info);
    row.appendChild(ctrls);
    return row;
  }

  function renderModal() {
    bodyEl.innerHTML = '';

    const sec1 = document.createElement('div');
    sec1.className = 'ehm-sec';
    sec1.innerHTML = '<span class="ehm-sec-title">Звонок и окно</span>';
    bodyEl.appendChild(sec1);
    for (const a of CALL_ACTIONS) bodyEl.appendChild(renderRow(a));

    const sec2 = document.createElement('div');
    sec2.className = 'ehm-sec';
    sec2.innerHTML = `
      <span class="ehm-sec-title">Саундпад (слоты 1–6)</span>
      <div class="ehm-scope" role="group">
        <button type="button" class="${shortcutState.soundpadScope !== 'room' ? 'active' : ''}" data-scope="personal">Личный</button>
        <button type="button" class="${shortcutState.soundpadScope === 'room' ? 'active' : ''}" data-scope="room">Комната</button>
      </div>
    `;
    sec2.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextScope = btn.dataset.scope;
        if (nextScope === shortcutState.soundpadScope) return;
        shortcutState = await ipcRenderer.invoke('shortcuts:save', { soundpadScope: nextScope });
        renderModal();
      });
    });
    bodyEl.appendChild(sec2);
    for (const a of SOUNDPAD_ACTIONS) bodyEl.appendChild(renderRow(a));
  }

  hotkeysBtn.addEventListener('click', () => void openModal());
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  backdrop.querySelector('#ehm-close-x').addEventListener('click', closeModal);
  backdrop.querySelector('#ehm-done').addEventListener('click', closeModal);
  backdrop.querySelector('#ehm-reset').addEventListener('click', async () => {
    stopRecording();
    shortcutState = await ipcRenderer.invoke('shortcuts:reset');
    syncButtonTooltips();
    renderModal();
  });
  checkUpdBtn.addEventListener('click', async () => {
    checkUpdBtn.disabled = true;
    checkUpdBtn.textContent = 'Проверяем…';
    await ipcRenderer.invoke('updater:check');
    checkUpdBtn.disabled = false;
    checkUpdBtn.textContent = 'Проверить обновления';
  });

  // Modal keyboard handler (recording + Escape to close)
  window.addEventListener('keydown', async (event) => {
    if (!modalOpen) return;

    if (recordingId) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (event.code === 'Escape') {
        stopRecording();
        return;
      }
      if (MODIFIER_CODES.has(event.code)) return;

      const key = codeToElectronKey(event.code);
      if (!key) return;

      const parts = [];
      if (event.ctrlKey) parts.push('Control');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey) parts.push('Shift');
      if (event.metaKey) parts.push('Super');
      parts.push(key);

      const accel = parts.join('+');
      const targetId = recordingId;
      recordingId = null;

      const next = { ...shortcutState.shortcuts };
      for (const [k, v] of Object.entries(next)) {
        if (k !== targetId && v === accel) next[k] = '';
      }
      next[targetId] = accel;

      shortcutState = await ipcRenderer.invoke('shortcuts:save', { shortcuts: next });
      ipcRenderer.send('shortcuts:recording', false);
      syncButtonTooltips();
      renderModal();
      return;
    }

    if (event.code === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
    }
  }, true);

  ipcRenderer.on('desktop:open-hotkeys-modal', () => {
    void openModal();
  });

  const downloadSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>`;
  const restartSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`;

  function applyUpdateState(state) {
    if (!state || state.phase === 'idle' || state.phase === 'checking' || state.phase === 'up-to-date') {
      updateBtn.hidden = true;
      document.body.classList.remove('echo-has-update');
      return;
    }
    updateBtn.hidden = false;
    document.body.classList.add('echo-has-update');
    if (state.phase === 'available') {
      updateBtn.disabled = false;
      updateBtn.innerHTML = `${downloadSvg}<span>Обновить · v${state.version || ''}</span>`;
    } else if (state.phase === 'downloading') {
      updateBtn.disabled = true;
      const pct = Math.round(state.percent || 0);
      updateBtn.innerHTML = `${downloadSvg}<span>Загрузка ${pct}%</span>`;
    } else if (state.phase === 'downloaded') {
      updateBtn.disabled = false;
      updateBtn.innerHTML = `${restartSvg}<span>Перезапустить Echo</span>`;
    }
  }

  ipcRenderer.on('desktop:update-state', (_event, state) => applyUpdateState(state));
  ipcRenderer.on('updater:status', (_event, payload) => {
    if (payload?.text) verEl.textContent = payload.text;
  });

  void ipcRenderer.invoke('app:version').then((v) => {
    appVersion = v;
    verEl.textContent = `Echo v${appVersion}`;
  }).catch(() => undefined);

  void ipcRenderer.invoke('desktop:get-update-state').then(applyUpdateState).catch(() => undefined);
  void ipcRenderer.invoke('shortcuts:get').then((st) => {
    shortcutState = st;
    syncButtonTooltips();
  }).catch(() => undefined);

  // Keep button tooltips in sync when Echo mounts/re-renders call controls
  const observer = new MutationObserver(() => syncButtonTooltips());
  observer.observe(document.body, { childList: true, subtree: true });
}

window.addEventListener('DOMContentLoaded', mountDesktopOverlay);
