const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoDesktop', {
  openShortcuts: () => ipcRenderer.send('desktop:open-shortcuts'),
  triggerUpdateAction: () => ipcRenderer.send('desktop:update-action'),
  getUpdateState: () => ipcRenderer.invoke('desktop:get-update-state'),
  onUpdateState: (cb) => ipcRenderer.on('desktop:update-state', (_event, state) => cb(state)),
});

function mountDesktopOverlay() {
  if (document.getElementById('echo-desktop-corner')) return;

  const style = document.createElement('style');
  style.id = 'echo-desktop-corner-style';
  style.textContent = `
    #echo-desktop-corner {
      position: fixed;
      top: 10px;
      right: 14px;
      z-index: 9999;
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
    /* Nudge header status left slightly so it never touches the corner controls */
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
  `;
  document.head.appendChild(style);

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
  hotkeysBtn.addEventListener('click', () => ipcRenderer.send('desktop:open-shortcuts'));

  root.appendChild(updateBtn);
  root.appendChild(hotkeysBtn);
  document.body.appendChild(root);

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
  void ipcRenderer.invoke('desktop:get-update-state').then(applyUpdateState).catch(() => undefined);
}

window.addEventListener('DOMContentLoaded', mountDesktopOverlay);
