const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoDesktop', {
  openSettings: () => ipcRenderer.send('desktop:open-settings'),
  triggerUpdateAction: () => ipcRenderer.send('desktop:update-action'),
  getUpdateState: () => ipcRenderer.invoke('desktop:get-update-state'),
  onUpdateState: (cb) => ipcRenderer.on('desktop:update-state', (_event, state) => cb(state)),
});

const CALL_ACTIONS = [
  { id: 'toggleMic', title: 'Микрофон', desc: 'Включить или выключить микрофон в комнате', orig: 'M' },
  { id: 'toggleDeafen', title: 'Звук (заглушить всех)', desc: 'Включить или выключить звук комнаты', orig: 'V' },
  { id: 'saveClip', title: 'Сохранить клип', desc: 'Сохранить последний момент трансляции', orig: 'C' },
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
    .replace(/CommandOrControl|Control/g, 'Ctrl')
    .replace(/Super/g, 'Win')
    .replace(/num([0-9])/g, 'Num $1')
    .replace(/\+/g, ' + ');
}

let shortcutState = { shortcuts: {}, statuses: {}, soundpadScope: 'personal' };
let autoStartState = { openAtLogin: false, startMinimized: false, isPackaged: true };
let recordingId = null;
let activeTab = 'general';
let applyActiveSettingsTab = null;
let appVersion = '';
let latestUpdateState = { phase: 'idle', version: null, currentVersion: '', percent: 0, transferred: 0, total: 0, bytesPerSecond: 0, releaseNotes: '', error: null };
let latestUpdateText = '';
let fallbackModalOpen = false;
let updateModalOpen = false;
const scrollTimers = new WeakMap();
const ACTION_META = {
  M: { selector: 'button[aria-label*="микрофон" i]', id: 'toggleMic', orig: 'M' },
  V: { selector: 'button[aria-label*="звук" i]', id: 'toggleDeafen', orig: 'V' },
  C: { selector: 'button[aria-label*="клип" i]', id: 'saveClip', orig: 'C' },
};
const cachedActionBtns = { M: null, V: null, C: null };
let deafenAttrObserver = null;
let observedDeafenBtn = null;
let lastKnownDeafened = null;
let lastDeafenTriggerAt = 0;

function isSettingsOpen() {
  return Boolean(document.querySelector('[data-echo-settings-modal="true"]')) || fallbackModalOpen;
}

function getActionButton(key) {
  const cached = cachedActionBtns[key];
  if (cached && cached.isConnected) return cached;
  const meta = ACTION_META[key];
  if (!meta) return null;
  const btn = document.querySelector(`button[data-echo-action="${key}"]`)
    || document.querySelector(meta.selector);
  cachedActionBtns[key] = btn || null;
  return cachedActionBtns[key];
}

function readDeafenedFromButton(btn) {
  if (!btn) return false;
  const pressed = btn.getAttribute('aria-pressed');
  if (pressed === 'false') return true;
  if (pressed === 'true') return false;
  return btn.getAttribute('data-tone') === 'danger';
}

function attachDeafenObserver(btn) {
  if (observedDeafenBtn === btn) return;
  if (deafenAttrObserver) {
    deafenAttrObserver.disconnect();
    deafenAttrObserver = null;
  }
  observedDeafenBtn = btn;
  if (!btn) {
    if (lastKnownDeafened) {
      lastKnownDeafened = false;
      ipcRenderer.send('desktop:deafen-state', { deafened: false, playSound: false });
    }
    return;
  }
  const initial = readDeafenedFromButton(btn);
  if (lastKnownDeafened !== initial) {
    lastKnownDeafened = initial;
    ipcRenderer.send('desktop:deafen-state', { deafened: initial, playSound: false });
  }
  deafenAttrObserver = new MutationObserver(() => {
    const next = readDeafenedFromButton(btn);
    if (next === lastKnownDeafened) return;
    lastKnownDeafened = next;
    const recentManual = (Date.now() - lastDeafenTriggerAt) < 350;
    ipcRenderer.send('desktop:deafen-state', { deafened: next, playSound: !recentManual });
  });
  deafenAttrObserver.observe(btn, { attributes: true, attributeFilter: ['aria-pressed', 'data-tone'] });
}

function syncButtonTooltips() {
  for (const key of ['M', 'V', 'C']) {
    const meta = ACTION_META[key];
    const btn = getActionButton(key);
    if (key === 'V') attachDeafenObserver(btn);
    if (!btn) continue;
    if (btn.dataset.echoAction !== meta.orig) btn.dataset.echoAction = meta.orig;
    const accel = shortcutState.shortcuts?.[meta.id] || '';
    if (accel) {
      const formatted = formatDisplay(accel);
      if (btn.getAttribute('aria-keyshortcuts') !== formatted) {
        btn.setAttribute('aria-keyshortcuts', formatted);
      }
    } else if (btn.hasAttribute('aria-keyshortcuts')) {
      btn.removeAttribute('aria-keyshortcuts');
    }
  }
}

// Instant deafen audio mute + distinct sound on click (both mouse clicks and hotkey clicks)
document.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const deafenBtn = target.closest('button[data-echo-action="V"], button[aria-label*="звук" i]');
  if (!deafenBtn || deafenBtn.disabled) return;
  const nextDeafened = !readDeafenedFromButton(deafenBtn);
  lastKnownDeafened = nextDeafened;
  lastDeafenTriggerAt = Date.now();
  ipcRenderer.send('desktop:deafen-state', { deafened: nextDeafened, playSound: true });
}, true);

// Trackless custom scrollbar: reveal thumb ONLY while actively scrolling
document.addEventListener('scroll', (event) => {
  const target = event.target === document ? document.documentElement : event.target;
  if (!(target instanceof Element)) return;
  target.classList.add('echo-scrolling');
  const prev = scrollTimers.get(target);
  if (prev) clearTimeout(prev);
  scrollTimers.set(target, setTimeout(() => {
    target.classList.remove('echo-scrolling');
  }, 750));
}, true);

// Block hardcoded web M/V/C shortcuts (Ctrl+K is handled in main process via before-input-event)
window.addEventListener('keydown', (event) => {
  if (recordingId) return;

  if (updateModalOpen) {
    if (event.code === 'Escape' && latestUpdateState?.phase !== 'installing') {
      event.preventDefault();
      closeUpdateModal();
    }
    return;
  }

  if (isSettingsOpen()) {
    if (event.code === 'Escape' && fallbackModalOpen) {
      event.preventDefault();
      closeFallbackModal();
    }
    return;
  }
  const target = event.target;
  if (target instanceof HTMLElement && (
    target.isContentEditable ||
    target.closest('input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"]')
  )) return;

  const key = /^Key[CMV]$/.test(event.code) ? event.code.slice(3).toLowerCase() : (event.key || '').toLowerCase();
  if ((key === 'm' || key === 'v' || key === 'c') && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    event.stopImmediatePropagation();
  }
}, true);

function stopRecording(rerender) {
  if (recordingId !== null) {
    recordingId = null;
    ipcRenderer.send('shortcuts:recording', false);
    if (rerender) rerender();
  }
}

function buildHotkeysPane(container, onRerender) {
  container.innerHTML = '';

  const renderRow = (action) => {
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
    keyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (recordingId === action.id) {
        stopRecording(onRerender);
        return;
      }
      recordingId = action.id;
      ipcRenderer.send('shortcuts:recording', true);
      onRerender();
    });

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'ehm-clear';
    clearBtn.title = 'Очистить шорткат';
    clearBtn.textContent = '×';
    clearBtn.disabled = !accel;
    clearBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (recordingId === action.id) stopRecording();
      const next = { ...shortcutState.shortcuts, [action.id]: '' };
      shortcutState = await ipcRenderer.invoke('shortcuts:save', { shortcuts: next });
      syncButtonTooltips();
      onRerender();
    });

    ctrls.appendChild(keyBtn);
    ctrls.appendChild(clearBtn);
    row.appendChild(info);
    row.appendChild(ctrls);
    return row;
  };

  const sec1 = document.createElement('div');
  sec1.className = 'ehm-sec';
  sec1.innerHTML = '<span class="ehm-sec-title">Звонок и окно</span>';
  container.appendChild(sec1);
  for (const a of CALL_ACTIONS) container.appendChild(renderRow(a));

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
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const nextScope = btn.dataset.scope;
      if (nextScope === shortcutState.soundpadScope) return;
      shortcutState = await ipcRenderer.invoke('shortcuts:save', { soundpadScope: nextScope });
      onRerender();
    });
  });
  container.appendChild(sec2);
  for (const a of SOUNDPAD_ACTIONS) container.appendChild(renderRow(a));

  const actionsBar = document.createElement('div');
  actionsBar.className = 'ehm-actions';
  actionsBar.innerHTML = `
    <button type="button" class="ehm-btn ehm-btn-ghost" data-act="reset">Сбросить хоткеи</button>
  `;
  actionsBar.querySelector('[data-act="reset"]').addEventListener('click', async (e) => {
    e.stopPropagation();
    stopRecording();
    shortcutState = await ipcRenderer.invoke('shortcuts:reset');
    syncButtonTooltips();
    onRerender();
  });
  container.appendChild(actionsBar);
}

function renderUpdateFooterElement(footer) {
  if (!footer) return;
  const btn = footer.querySelector('[data-act="update"]');
  const statusEl = footer.querySelector('[data-act="ver"]');
  if (!btn || !statusEl) return;

  const phase = latestUpdateState?.phase || 'idle';
  btn.classList.remove('esm-update-highlight');

  if (phase === 'checking') {
    btn.disabled = true;
    btn.textContent = 'Проверяем…';
  } else if (phase === 'available') {
    btn.disabled = false;
    btn.classList.add('esm-update-highlight');
    btn.textContent = `Скачать v${latestUpdateState.version || ''}`;
  } else if (phase === 'downloading') {
    btn.disabled = false;
    btn.textContent = `Загрузка ${Math.round(latestUpdateState.percent || 0)}%`;
  } else if (phase === 'downloaded') {
    btn.disabled = false;
    btn.classList.add('esm-update-highlight');
    btn.textContent = 'Перезапустить и обновить';
  } else if (phase === 'installing') {
    btn.disabled = true;
    btn.textContent = 'Устанавливаем…';
  } else {
    btn.disabled = false;
    btn.textContent = 'Проверить обновления';
  }

  statusEl.textContent = latestUpdateText || (appVersion ? `Echo v${appVersion}` : 'Echo');
}

function syncAllUpdateFooters() {
  document.querySelectorAll('.esm-footer').forEach(renderUpdateFooterElement);
}

function buildSettingsFooter() {
  const footer = document.createElement('div');
  footer.className = 'esm-footer';
  footer.innerHTML = `
    <button type="button" class="ehm-btn ehm-btn-ghost" data-act="update">Проверить обновления</button>
    <span class="ehm-hint" data-act="ver">Echo ${appVersion ? 'v' + appVersion : ''}</span>
  `;
  const updBtn = footer.querySelector('[data-act="update"]');
  updBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const phase = latestUpdateState?.phase || 'idle';
    if (phase === 'available' || phase === 'downloading' || phase === 'downloaded') {
      ipcRenderer.send('desktop:update-action');
      return;
    }
    updBtn.disabled = true;
    updBtn.textContent = 'Проверяем…';
    try {
      await ipcRenderer.invoke('updater:check');
    } finally {
      renderUpdateFooterElement(footer);
    }
  });
  renderUpdateFooterElement(footer);
  return footer;
}

function formatBytesMB(bytes) {
  if (!bytes || bytes <= 0) return '0 МБ';
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function closeUpdateModal() {
  if (latestUpdateState?.phase === 'installing') return;
  updateModalOpen = false;
  const modal = document.getElementById('echo-update-modal');
  if (modal) modal.classList.remove('open');
}

function renderUpdateModal() {
  const modal = document.getElementById('echo-update-modal');
  if (!modal) return;
  const st = latestUpdateState || { phase: 'idle' };
  const phase = st.phase || 'idle';
  const curVer = st.currentVersion || appVersion || '';
  const nextVer = st.version || '';

  const badgeEl = modal.querySelector('#eum-badge');
  const closeEl = modal.querySelector('#eum-close');
  const bodyEl = modal.querySelector('#eum-body');
  const actionsEl = modal.querySelector('#eum-actions');

  if (badgeEl) {
    if (nextVer && curVer) {
      badgeEl.textContent = `v${curVer} → v${nextVer}`;
    } else if (curVer) {
      badgeEl.textContent = `v${curVer}`;
    } else {
      badgeEl.textContent = 'Echo';
    }
  }
  if (closeEl) {
    closeEl.hidden = phase === 'installing';
  }

  const checkSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
  const dlSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>`;
  const errSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>`;
  const notesHtml = st.releaseNotes
    ? `<div class="eum-notes">${escapeHtml(st.releaseNotes)}</div>`
    : '';

  if (phase === 'checking') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-spin"><span class="eum-spinner"></span></div>
      <div class="eum-title">Проверяем обновления…</div>
      <div class="eum-desc">Ищем новую версию Echo на сервере релизов.</div>
    `;
    actionsEl.innerHTML = `<button type="button" class="ehm-btn ehm-btn-ghost" data-eum="close">Скрыть</button>`;
  } else if (phase === 'available') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-accent">${dlSvg}</div>
      <div class="eum-title">Доступен Echo v${escapeHtml(nextVer)}</div>
      <div class="eum-desc">Обновление скачается в фоне и установится тихо, без системных окон Windows.</div>
      ${notesHtml}
    `;
    actionsEl.innerHTML = `
      <button type="button" class="ehm-btn ehm-btn-ghost" data-eum="close">Позже</button>
      <button type="button" class="ehm-btn eum-btn-primary" data-eum="action">Скачать обновление</button>
    `;
  } else if (phase === 'downloading') {
    const pct = Math.min(100, Math.max(0, Math.round(st.percent || 0)));
    const statsParts = [];
    if (st.total > 0) statsParts.push(`${formatBytesMB(st.transferred)} / ${formatBytesMB(st.total)}`);
    if (st.bytesPerSecond > 0) statsParts.push(`${formatBytesMB(st.bytesPerSecond)}/с`);
    const statsText = statsParts.join(' · ') || 'Подготовка загрузки…';
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-accent">${dlSvg}</div>
      <div class="eum-title">Загружаем Echo v${escapeHtml(nextVer)}</div>
      <div class="eum-progress-wrap">
        <div class="eum-progress-bar"><div class="eum-progress-fill" style="width:${pct}%"></div></div>
        <div class="eum-progress-meta">
          <span>${escapeHtml(statsText)}</span>
          <span class="eum-pct">${pct}%</span>
        </div>
      </div>
    `;
    actionsEl.innerHTML = `<button type="button" class="ehm-btn ehm-btn-ghost" data-eum="close">Свернуть в фон</button>`;
  } else if (phase === 'downloaded') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-ok">${checkSvg}</div>
      <div class="eum-title">Echo v${escapeHtml(nextVer)} готов к установке</div>
      <div class="eum-desc">Приложение закроется на пару секунд, тихо обновится и запустится снова.</div>
      ${notesHtml}
    `;
    actionsEl.innerHTML = `
      <button type="button" class="ehm-btn ehm-btn-ghost" data-eum="close">Позже</button>
      <button type="button" class="ehm-btn eum-btn-primary" data-eum="action">Установить и перезапустить</button>
    `;
  } else if (phase === 'installing') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-spin"><span class="eum-spinner"></span></div>
      <div class="eum-title">Устанавливаем Echo v${escapeHtml(nextVer)}…</div>
      <div class="eum-desc">Применяем обновление и перезапускаем приложение.</div>
    `;
    actionsEl.innerHTML = '';
  } else if (phase === 'up-to-date') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-ok">${checkSvg}</div>
      <div class="eum-title">Установлена последняя версия</div>
      <div class="eum-desc">У вас актуальный Echo v${escapeHtml(curVer)}. Веб-интерфейс комнаты обновляется автоматически.</div>
    `;
    actionsEl.innerHTML = `<button type="button" class="ehm-btn eum-btn-primary" data-eum="close">Готово</button>`;
  } else if (phase === 'dev') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-accent">${dlSvg}</div>
      <div class="eum-title">Режим разработки</div>
      <div class="eum-desc">Автообновление работает в установленной версии Echo (.exe).</div>
    `;
    actionsEl.innerHTML = `<button type="button" class="ehm-btn eum-btn-primary" data-eum="close">Понятно</button>`;
  } else if (phase === 'error') {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-err">${errSvg}</div>
      <div class="eum-title">Не удалось обновить Echo</div>
      <div class="eum-desc">${escapeHtml(st.error || 'Проверьте подключение к интернету и попробуйте снова.')}</div>
    `;
    actionsEl.innerHTML = `
      <button type="button" class="ehm-btn ehm-btn-ghost" data-eum="close">Закрыть</button>
      <button type="button" class="ehm-btn eum-btn-primary" data-eum="action">Повторить</button>
    `;
  } else {
    bodyEl.innerHTML = `
      <div class="eum-icon eum-icon-ok">${checkSvg}</div>
      <div class="eum-title">Echo v${escapeHtml(curVer)}</div>
      <div class="eum-desc">Нажмите кнопку ниже, чтобы проверить наличие новой версии.</div>
    `;
    actionsEl.innerHTML = `
      <button type="button" class="ehm-btn ehm-btn-ghost" data-eum="close">Закрыть</button>
      <button type="button" class="ehm-btn eum-btn-primary" data-eum="check">Проверить обновления</button>
    `;
  }

  actionsEl.querySelectorAll('[data-eum="close"]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeUpdateModal();
    });
  });
  actionsEl.querySelectorAll('[data-eum="action"]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      ipcRenderer.send('desktop:update-action');
    });
  });
  actionsEl.querySelectorAll('[data-eum="check"]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      void ipcRenderer.invoke('updater:check');
    });
  });
}

function openUpdateModal(state) {
  if (state) latestUpdateState = state;
  const modal = document.getElementById('echo-update-modal');
  if (!modal) return;
  updateModalOpen = true;
  renderUpdateModal();
  modal.classList.add('open');
}

function renderAutoStartSection(section) {
  if (!section) return;
  const openToggle = section.querySelector('[data-autostart="openAtLogin"]');
  const minToggle = section.querySelector('[data-autostart="startMinimized"]');
  const minRow = section.querySelector('[data-autostart-row="startMinimized"]');
  if (openToggle) openToggle.checked = Boolean(autoStartState.openAtLogin);
  if (minToggle) {
    minToggle.checked = Boolean(autoStartState.startMinimized);
    minToggle.disabled = !autoStartState.openAtLogin;
  }
  if (minRow) {
    minRow.classList.toggle('disabled', !autoStartState.openAtLogin);
  }
}

function syncAllAutoStartSections() {
  document.querySelectorAll('.esm-autostart-sec').forEach(renderAutoStartSection);
}

function buildAutoStartSection() {
  const sec = document.createElement('div');
  sec.className = 'esm-autostart-sec';
  sec.innerHTML = `
    <div class="ehm-sec"><span class="ehm-sec-title">Приложение</span></div>
    <label class="ehm-row esm-toggle-row">
      <div class="ehm-info">
        <div class="ehm-title">Запускать при включении ПК</div>
        <div class="ehm-desc">Автоматически открывать Echo после входа в Windows</div>
      </div>
      <span class="esm-switch">
        <input type="checkbox" data-autostart="openAtLogin" />
        <span class="esm-slider"></span>
      </span>
    </label>
    <label class="ehm-row esm-toggle-row" data-autostart-row="startMinimized">
      <div class="ehm-info">
        <div class="ehm-title">Запускать свёрнутым в трей</div>
        <div class="ehm-desc">Скрывать окно в область уведомлений при автозапуске</div>
      </div>
      <span class="esm-switch">
        <input type="checkbox" data-autostart="startMinimized" />
        <span class="esm-slider"></span>
      </span>
    </label>
  `;

  const openInput = sec.querySelector('[data-autostart="openAtLogin"]');
  const minInput = sec.querySelector('[data-autostart="startMinimized"]');

  openInput.addEventListener('change', async (e) => {
    e.stopPropagation();
    autoStartState = await ipcRenderer.invoke('autostart:set', { openAtLogin: openInput.checked });
    syncAllAutoStartSections();
  });

  minInput.addEventListener('change', async (e) => {
    e.stopPropagation();
    autoStartState = await ipcRenderer.invoke('autostart:set', { startMinimized: minInput.checked });
    syncAllAutoStartSections();
  });

  renderAutoStartSection(sec);
  return sec;
}

let activeHotkeysRerender = null;

// Global recording keydown listener
window.addEventListener('keydown', async (event) => {
  if (!recordingId) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();

  if (event.code === 'Escape') {
    stopRecording(activeHotkeysRerender);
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
  if (activeHotkeysRerender) activeHotkeysRerender();
}, true);

function triggerRadixMenuButton(btn) {
  if (!btn || btn.disabled) return;
  // Radix DropdownMenuTrigger opens/toggles on pointerdown (button 0, ctrlKey false), NOT click
  btn.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: 1,
    pointerType: 'mouse',
    isPrimary: true,
    ctrlKey: false,
  }));
  btn.dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: 1,
    ctrlKey: false,
  }));
}

function closeDeviceSettingsModal() {
  stopRecording();
  const panel = document.querySelector('[data-echo-settings-modal="true"]');
  const backdrop = document.getElementById('echo-settings-backdrop');

  // Primary: Radix DismissableLayer closes cleanly on Escape keydown
  const escOpts = {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    which: 27,
    bubbles: true,
    cancelable: true,
  };
  (panel || document).dispatchEvent(new KeyboardEvent('keydown', escOpts));

  // Fallback: if Radix menu is still mounted, trigger outside pointerdown / trigger button
  setTimeout(() => {
    const stillOpen = document.querySelector('[data-echo-settings-modal="true"]');
    if (!stillOpen) {
      if (backdrop) backdrop.classList.remove('open');
      return;
    }
    document.body.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerType: 'mouse',
      isPrimary: true,
    }));
    const gearBtn = document.querySelector('button[aria-label="Настройки звонка"]');
    if (gearBtn && gearBtn.getAttribute('data-state') === 'open') {
      triggerRadixMenuButton(gearBtn);
    }
  }, 30);
}

function openUnifiedSettings(preferredTab = 'general') {
  activeTab = preferredTab;
  if (updateModalOpen) {
    if (event.code === 'Escape' && latestUpdateState?.phase !== 'installing') {
      event.preventDefault();
      closeUpdateModal();
    }
    return;
  }

  if (isSettingsOpen()) {
    if (!fallbackModalOpen && applyActiveSettingsTab) {
      applyActiveSettingsTab(preferredTab);
    }
    return;
  }
  const gearBtn = document.querySelector('button[aria-label="Настройки звонка"]');
  if (gearBtn && !gearBtn.disabled) {
    triggerRadixMenuButton(gearBtn);
    // Fallback if button is a PopoverTrigger or needs keyboard Enter
    setTimeout(() => {
      if (!isSettingsOpen() && gearBtn.getAttribute('data-state') !== 'open') {
        gearBtn.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
        }));
      }
      if (!isSettingsOpen() && gearBtn.getAttribute('data-state') !== 'open') {
        gearBtn.click();
      }
    }, 35);
    return;
  }
  void openFallbackModal();
}

function toggleUnifiedSettings(preferredTab = 'general') {
  if (updateModalOpen) {
    if (event.code === 'Escape' && latestUpdateState?.phase !== 'installing') {
      event.preventDefault();
      closeUpdateModal();
    }
    return;
  }

  if (isSettingsOpen()) {
    if (fallbackModalOpen) {
      closeFallbackModal();
    } else {
      closeDeviceSettingsModal();
    }
    return;
  }
  openUnifiedSettings(preferredTab);
}

function closeFallbackModal() {
  stopRecording();
  fallbackModalOpen = false;
  const fb = document.getElementById('echo-fallback-modal');
  if (fb) fb.classList.remove('open');
}

async function openFallbackModal() {
  const [st, as] = await Promise.all([
    ipcRenderer.invoke('shortcuts:get'),
    ipcRenderer.invoke('autostart:get'),
  ]);
  shortcutState = st;
  autoStartState = as;
  const fb = document.getElementById('echo-fallback-modal');
  const body = document.getElementById('echo-fallback-body');
  if (!fb || !body) return;
  fallbackModalOpen = true;
  const rerender = () => {
    buildHotkeysPane(body, rerender);
    body.prepend(buildAutoStartSection());
  };
  activeHotkeysRerender = rerender;
  rerender();
  fb.classList.add('open');
}

function enhanceDeviceSettingsModal(panel) {
  if (panel.dataset.echoSettingsModal === 'true') return;
  const firstLabel = panel.querySelector('[role="none"], div');
  if (!panel.textContent || !panel.textContent.includes('Параметры')) return;

  panel.dataset.echoSettingsModal = 'true';
  const popper = panel.closest('[data-radix-popper-content-wrapper]');
  if (popper) popper.setAttribute('data-echo-settings-popper', 'true');

  // Show blurred backdrop
  const backdrop = document.getElementById('echo-settings-backdrop');
  if (backdrop) backdrop.classList.add('open');

  // Group all existing Echo settings children inside a clean wrapper
  const originalNodes = [...panel.children];
  const generalPane = document.createElement('div');
  generalPane.className = 'esm-pane';
  for (const node of originalNodes) generalPane.appendChild(node);
  generalPane.appendChild(buildAutoStartSection());
  void ipcRenderer.invoke('autostart:get').then((st) => {
    autoStartState = st;
    syncAllAutoStartSections();
  }).catch(() => undefined);

  // Build unified modal header with tabs (Основные | Горячие клавиши) + close button
  const header = document.createElement('div');
  header.className = 'esm-header';
  header.innerHTML = `
    <div class="esm-tabs" role="tablist">
      <button type="button" role="tab" class="esm-tab" data-tab="general">Основные</button>
      <button type="button" role="tab" class="esm-tab" data-tab="hotkeys">Горячие клавиши</button>
    </div>
    <div class="esm-header-right">
      <kbd class="esm-kbd">Ctrl+K</kbd>
      <button type="button" class="esm-close" aria-label="Закрыть настройки">×</button>
    </div>
  `;

  const hotkeysPane = document.createElement('div');
  hotkeysPane.className = 'esm-pane ehm-pane';

  const rerenderHotkeys = () => buildHotkeysPane(hotkeysPane, rerenderHotkeys);
  activeHotkeysRerender = rerenderHotkeys;

  function applyTab(tab) {
    activeTab = tab;
    header.querySelectorAll('.esm-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    generalPane.hidden = tab !== 'general';
    hotkeysPane.hidden = tab !== 'hotkeys';
    if (tab === 'hotkeys') {
      void ipcRenderer.invoke('shortcuts:get').then((st) => {
        shortcutState = st;
        rerenderHotkeys();
      });
    } else {
      stopRecording();
    }
  }
  applyActiveSettingsTab = applyTab;

  header.querySelectorAll('.esm-tab').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      applyTab(btn.dataset.tab);
    });
  });

  header.querySelector('.esm-close').addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeDeviceSettingsModal();
  });

  const footer = buildSettingsFooter();

  panel.appendChild(header);
  panel.appendChild(generalPane);
  panel.appendChild(hotkeysPane);
  panel.appendChild(footer);
  applyTab(activeTab);
}

function mountDesktopOverlay() {
  if (document.getElementById('echo-settings-backdrop')) return;

  const style = document.createElement('style');
  style.id = 'echo-desktop-corner-style';
  style.textContent = `
    /* Custom trackless transparent scrollbar everywhere — appears ONLY while scrolling */
    * {
      scrollbar-width: thin;
      scrollbar-color: transparent transparent;
    }
    *.echo-scrolling {
      scrollbar-color: rgba(255, 255, 255, 0.24) transparent;
    }
    ::-webkit-scrollbar {
      width: 6px;
      height: 6px;
      background: transparent;
    }
    ::-webkit-scrollbar-track,
    ::-webkit-scrollbar-corner {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background-color: transparent;
      border-radius: 9999px;
      transition: background-color 220ms ease;
    }
    .echo-scrolling::-webkit-scrollbar-thumb {
      background-color: rgba(255, 255, 255, 0.24);
    }
    .echo-scrolling::-webkit-scrollbar-thumb:hover {
      background-color: rgba(255, 255, 255, 0.44);
    }

    /* Dark blurred backdrop behind unified Settings Modal (blur disabled when hidden to avoid GPU cost) */
    #echo-settings-backdrop,
    #echo-fallback-modal {
      position: fixed;
      inset: 0;
      z-index: 9990;
      background: rgba(0, 0, 0, 0.66);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      visibility: hidden;
      opacity: 0;
      pointer-events: none;
      transition: opacity 140ms ease, visibility 140ms ease;
    }
    #echo-settings-backdrop.open {
      visibility: visible;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      opacity: 1;
      pointer-events: auto;
    }

    /* Promote Echo's DeviceSettings Radix popper into a centered dark modal */
    [data-radix-popper-content-wrapper][data-echo-settings-popper="true"] {
      position: fixed !important;
      inset: 0 !important;
      transform: none !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      padding: 20px !important;
      z-index: 9995 !important;
      pointer-events: none !important;
    }
    [data-echo-settings-modal="true"] {
      pointer-events: auto !important;
      width: min(620px, calc(100vw - 40px)) !important;
      max-width: min(620px, calc(100vw - 40px)) !important;
      max-height: min(680px, calc(100vh - 48px)) !important;
      display: flex !important;
      flex-direction: column !important;
      background: #0c0c0e !important;
      border: 1px solid rgba(255, 255, 255, 0.14) !important;
      border-radius: 20px !important;
      padding: 0 !important;
      box-shadow: 0 32px 90px rgba(0, 0, 0, 0.78) !important;
      overflow: hidden !important;
      animation: none !important;
    }
    /* Ensure Radix Select popups appear above our centered Settings modal */
    [data-radix-popper-content-wrapper]:not([data-echo-settings-popper="true"]) {
      z-index: 10020 !important;
    }

    .esm-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 18px;
      border-bottom: 1px solid #232327;
      background: #0c0c0e;
      flex: none;
    }
    .esm-tabs {
      display: inline-flex;
      background: #141315;
      border: 1px solid #28282b;
      border-radius: 999px;
      padding: 3px;
      gap: 2px;
    }
    .esm-tab {
      border: 0;
      background: transparent;
      color: #a1a1aa;
      font-size: 12.5px;
      font-weight: 600;
      padding: 6px 14px;
      border-radius: 999px;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .esm-tab:hover { color: #f4f4f5; }
    .esm-tab.active {
      background: #f4f4f5;
      color: #09090b;
    }
    .esm-header-right {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .esm-kbd {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      color: #71717a;
      border: 1px solid #28282b;
      background: #141315;
      padding: 3px 7px;
      border-radius: 6px;
    }
    .esm-close {
      width: 30px;
      height: 30px;
      border-radius: 999px;
      border: 1px solid #28282b;
      background: #141315;
      color: #a1a1aa;
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
    }
    .esm-close:hover { background: #27272a; color: #fff; }
    .esm-pane {
      flex: 1;
      overflow-y: auto;
      padding: 18px 20px 20px;
    }
    .esm-pane[hidden] { display: none !important; }

    /* Hotkeys inside Settings modal */
    .ehm-pane {
      display: flex;
      flex-direction: column;
      gap: 9px;
      user-select: none;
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
      padding: 10px 14px;
      border-radius: 13px;
      background: #141315;
      border: 1px solid #252529;
    }
    .ehm-info { min-width: 0; flex: 1; }
    .ehm-title { font-size: 13px; font-weight: 600; color: #f4f4f5; }
    .ehm-desc { margin-top: 2px; font-size: 11.5px; color: #a1a1aa; }
    .ehm-status { margin-top: 3px; font-size: 11px; }
    .ehm-status.ok { color: #34d399; }
    .ehm-status.err { color: #f87171; }
    .ehm-ctrls { display: flex; align-items: center; gap: 7px; flex: none; }
    .ehm-key {
      min-width: 158px;
      height: 33px;
      padding: 0 11px;
      border-radius: 9px;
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
      width: 31px;
      height: 33px;
      border-radius: 9px;
      border: 1px solid #28282b;
      background: #18181b;
      color: #a1a1aa;
      font-size: 16px;
      line-height: 1;
      cursor: pointer;
    }
    .ehm-clear:hover { background: #27272a; color: #fff; }
    .ehm-clear:disabled { opacity: 0.3; cursor: not-allowed; }
    .ehm-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 8px;
      padding-top: 12px;
      border-top: 1px solid #232327;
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
    .ehm-hint { margin-left: auto; font-size: 11px; color: #71717a; }
    .esm-autostart-sec {
      display: flex;
      flex-direction: column;
      gap: 9px;
      margin-top: 16px;
      padding-top: 14px;
      border-top: 1px solid #232327;
      user-select: none;
    }
    #echo-fallback-body .esm-autostart-sec {
      margin-top: 0;
      margin-bottom: 8px;
      padding-top: 0;
      border-top: 0;
    }
    .esm-toggle-row {
      cursor: pointer;
      transition: opacity 140ms ease, border-color 140ms ease;
    }
    .esm-toggle-row:hover:not(.disabled) {
      border-color: #3f3f46;
    }
    .esm-toggle-row.disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .esm-switch {
      position: relative;
      display: inline-flex;
      width: 40px;
      height: 22px;
      flex: none;
    }
    .esm-switch input {
      opacity: 0;
      width: 0;
      height: 0;
      position: absolute;
    }
    .esm-slider {
      position: absolute;
      inset: 0;
      border-radius: 999px;
      background: #27272a;
      border: 1px solid #3f3f46;
      transition: background-color 150ms ease, border-color 150ms ease;
    }
    .esm-slider::before {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #a1a1aa;
      transition: transform 150ms ease, background-color 150ms ease;
    }
    .esm-switch input:checked + .esm-slider {
      background: #f4f4f5;
      border-color: #f4f4f5;
    }
    .esm-switch input:checked + .esm-slider::before {
      transform: translateX(18px);
      background: #09090b;
    }
    .esm-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 18px;
      border-top: 1px solid #232327;
      background: #0c0c0e;
      flex: none;
    }
    .esm-footer .ehm-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .esm-footer .ehm-btn:disabled {
      opacity: 0.65;
      cursor: default;
    }
    .esm-footer .esm-update-highlight {
      background: #f4f4f5;
      color: #09090b;
      border-color: #f4f4f5;
    }
    .esm-footer .esm-update-highlight:hover {
      background: #ffffff;
    }

    /* Fallback modal (when on login screen before room loads) */
    #echo-fallback-modal {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      z-index: 10000;
    }
    #echo-fallback-modal.open {
      visibility: visible;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      opacity: 1;
      pointer-events: auto;
    }
    #echo-fallback-card {
      width: min(620px, 100%);
      max-height: min(680px, calc(100vh - 48px));
      display: flex;
      flex-direction: column;
      background: #0c0c0e;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 20px;
      box-shadow: 0 32px 90px rgba(0, 0, 0, 0.78);
      overflow: hidden;
      color: #f4f4f5;
    }

    /* Custom Echo Updater Modal */
    #echo-update-modal {
      position: fixed;
      inset: 0;
      z-index: 10040;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(0, 0, 0, 0.7);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      visibility: hidden;
      opacity: 0;
      pointer-events: none;
      transition: opacity 150ms ease, visibility 150ms ease;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #echo-update-modal.open {
      visibility: visible;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      opacity: 1;
      pointer-events: auto;
    }
    #echo-update-card {
      width: min(440px, 100%);
      background: #0c0c0e;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 20px;
      box-shadow: 0 32px 90px rgba(0, 0, 0, 0.82);
      overflow: hidden;
      color: #f4f4f5;
      display: flex;
      flex-direction: column;
    }
    .eum-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 18px;
      border-bottom: 1px solid #232327;
    }
    .eum-header-left {
      display: flex;
      align-items: center;
      gap: 9px;
      font-size: 13.5px;
      font-weight: 600;
    }
    .eum-badge {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-weight: 600;
      color: #a1a1aa;
      background: #141315;
      border: 1px solid #28282b;
      padding: 3px 8px;
      border-radius: 999px;
    }
    .eum-body {
      padding: 22px 22px 18px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 10px;
    }
    .eum-icon {
      width: 44px;
      height: 44px;
      border-radius: 14px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #141315;
      border: 1px solid #28282b;
      color: #f4f4f5;
      margin-bottom: 2px;
    }
    .eum-icon svg {
      width: 20px;
      height: 20px;
    }
    .eum-icon-ok {
      background: rgba(16, 185, 129, 0.14);
      border-color: rgba(52, 211, 153, 0.35);
      color: #34d399;
    }
    .eum-icon-err {
      background: rgba(239, 68, 68, 0.14);
      border-color: rgba(248, 113, 113, 0.35);
      color: #f87171;
    }
    .eum-spinner {
      width: 20px;
      height: 20px;
      border: 2.2px solid rgba(255, 255, 255, 0.18);
      border-top-color: #f4f4f5;
      border-radius: 50%;
      animation: eum-spin 750ms linear infinite;
    }
    @keyframes eum-spin {
      to { transform: rotate(360deg); }
    }
    .eum-title {
      font-size: 16px;
      font-weight: 600;
      color: #f4f4f5;
    }
    .eum-desc {
      font-size: 12.5px;
      line-height: 1.5;
      color: #a1a1aa;
      max-width: 360px;
    }
    .eum-notes {
      width: 100%;
      max-height: 140px;
      overflow-y: auto;
      text-align: left;
      white-space: pre-wrap;
      font-size: 12px;
      line-height: 1.5;
      color: #d4d4d8;
      background: #141315;
      border: 1px solid #252529;
      border-radius: 12px;
      padding: 10px 12px;
      margin-top: 4px;
    }
    .eum-progress-wrap {
      width: 100%;
      margin-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .eum-progress-bar {
      width: 100%;
      height: 7px;
      border-radius: 999px;
      background: #1c1c20;
      border: 1px solid #28282b;
      overflow: hidden;
    }
    .eum-progress-fill {
      height: 100%;
      border-radius: 999px;
      background: #f4f4f5;
      transition: width 160ms ease;
    }
    .eum-progress-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11.5px;
      color: #a1a1aa;
    }
    .eum-pct {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-weight: 600;
      color: #f4f4f5;
    }
    .eum-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      padding: 12px 18px 14px;
      border-top: 1px solid #232327;
      background: #0c0c0e;
    }
    .eum-actions:empty {
      display: none;
    }
    .eum-btn-primary {
      background: #f4f4f5;
      color: #09090b;
      border-color: #f4f4f5;
    }
    .eum-btn-primary:hover {
      background: #ffffff;
    }
  `;
  document.head.appendChild(style);

  // Blurred backdrop for Echo's DeviceSettings modal
  const settingsBackdrop = document.createElement('div');
  settingsBackdrop.id = 'echo-settings-backdrop';
  settingsBackdrop.addEventListener('click', () => {
    closeDeviceSettingsModal();
  });
  document.body.appendChild(settingsBackdrop);

  // Fallback modal for when user presses Ctrl+K on login screen
  const fallbackModal = document.createElement('div');
  fallbackModal.id = 'echo-fallback-modal';
  fallbackModal.innerHTML = `
    <div id="echo-fallback-card" role="dialog" aria-modal="true" aria-label="Настройки Echo">
      <div class="esm-header">
        <div class="esm-tabs"><button type="button" class="esm-tab active">Горячие клавиши</button></div>
        <div class="esm-header-right">
          <kbd class="esm-kbd">Ctrl+K</kbd>
          <button type="button" class="esm-close" id="echo-fallback-close" aria-label="Закрыть">×</button>
        </div>
      </div>
      <div class="esm-pane ehm-pane" id="echo-fallback-body"></div>
    </div>
  `;
  fallbackModal.addEventListener('click', (e) => {
    if (e.target === fallbackModal) closeFallbackModal();
  });
  fallbackModal.querySelector('#echo-fallback-close').addEventListener('click', closeFallbackModal);
  fallbackModal.querySelector('#echo-fallback-card').appendChild(buildSettingsFooter());
  document.body.appendChild(fallbackModal);

  // Custom Echo Update Modal (replaces all native Windows dialogs + shows download progress)
  const updateModal = document.createElement('div');
  updateModal.id = 'echo-update-modal';
  updateModal.innerHTML = `
    <div id="echo-update-card" role="dialog" aria-modal="true" aria-label="Обновление Echo">
      <div class="eum-header">
        <div class="eum-header-left">
          <span>Обновление Echo</span>
          <span class="eum-badge" id="eum-badge">Echo</span>
        </div>
        <button type="button" class="esm-close" id="eum-close" aria-label="Закрыть">×</button>
      </div>
      <div class="eum-body" id="eum-body"></div>
      <div class="eum-actions" id="eum-actions"></div>
    </div>
  `;
  updateModal.addEventListener('click', (e) => {
    if (e.target === updateModal) closeUpdateModal();
  });
  updateModal.querySelector('#eum-close').addEventListener('click', closeUpdateModal);
  document.body.appendChild(updateModal);

  ipcRenderer.on('desktop:open-settings-modal', (_event, tab) => {
    openUnifiedSettings(tab || 'general');
  });
  ipcRenderer.on('desktop:toggle-settings-modal', (_event, tab) => {
    toggleUnifiedSettings(tab || 'general');
  });
  ipcRenderer.on('desktop:open-update-modal', (_event, state) => {
    openUpdateModal(state);
  });
  ipcRenderer.on('desktop:trigger-action', (_event, shortcutKey) => {
    const btn = getActionButton(shortcutKey);
    if (btn && !btn.disabled) btn.click();
  });
  ipcRenderer.on('desktop:update-state', (_event, state) => {
    latestUpdateState = state || { phase: 'idle', version: null, percent: 0 };
    syncAllUpdateFooters();
    if (updateModalOpen) renderUpdateModal();
  });
  ipcRenderer.on('autostart:state', (_event, st) => {
    if (st) {
      autoStartState = st;
      syncAllAutoStartSections();
    }
  });
  ipcRenderer.on('updater:status', (_event, payload) => {
    if (payload?.text) {
      latestUpdateText = payload.text;
      syncAllUpdateFooters();
    }
  });

  void ipcRenderer.invoke('app:version').then((v) => {
    appVersion = v;
    syncAllUpdateFooters();
  }).catch(() => undefined);
  void ipcRenderer.invoke('desktop:get-update-state').then((st) => {
    if (st) {
      latestUpdateState = st;
      syncAllUpdateFooters();
    }
  }).catch(() => undefined);
  void ipcRenderer.invoke('shortcuts:get').then((st) => {
    shortcutState = st;
    syncButtonTooltips();
  }).catch(() => undefined);
  void ipcRenderer.invoke('autostart:get').then((st) => {
    if (st) {
      autoStartState = st;
      syncAllAutoStartSections();
    }
  }).catch(() => undefined);

  // Observe DOM (rAF-coalesced to avoid layout/query storms during live calls)
  let domSyncScheduled = false;
  function runDomSync() {
    domSyncScheduled = false;
    if (!cachedActionBtns.M?.isConnected || !cachedActionBtns.V?.isConnected || !cachedActionBtns.C?.isConnected) {
      syncButtonTooltips();
    }
    const panels = document.querySelectorAll('.echo-call-settings');
    let hasOpenSettings = false;
    for (const p of panels) {
      if (p.dataset.echoSettingsModal === 'true') {
        hasOpenSettings = true;
      } else if (p.textContent && p.textContent.includes('Параметры')) {
        enhanceDeviceSettingsModal(p);
        hasOpenSettings = true;
      }
    }
    if (!hasOpenSettings) {
      applyActiveSettingsTab = null;
      settingsBackdrop.classList.remove('open');
      if (!fallbackModalOpen && recordingId) stopRecording();
    }
  }

  const observer = new MutationObserver(() => {
    if (domSyncScheduled) return;
    domSyncScheduled = true;
    requestAnimationFrame(runDomSync);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

window.addEventListener('DOMContentLoaded', mountDesktopOverlay);
