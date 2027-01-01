(function () {
  'use strict';

  const recentMessages = new Map();
  window.dsdShake = function (el) {
    if (!el) return false;
    el.classList.remove('dsd-repeat-shake');
    void el.offsetWidth;
    el.classList.add('dsd-repeat-shake');
    el.addEventListener('animationend', () => el.classList.remove('dsd-repeat-shake'), { once: true });
    return true;
  };
  window.dsdShakeOnRepeat = function (el, key, windowMs) {
    if (!el) return false;
    const now = performance.now();
    const name = String(key == null ? (el.textContent || '') : key);
    const previous = recentMessages.get(name);
    recentMessages.set(name, now);
    if (recentMessages.size > 256) {
      for (const [oldKey, oldAt] of recentMessages) if (now - oldAt > 60000) recentMessages.delete(oldKey);
    }
    if (previous != null && now - previous <= (Number(windowMs) || 1800)) return window.dsdShake(el);
    return false;
  };

  const GROUPS = [
    {
      id: 'file', label: '文件', items: [
        { label: '打开主窗口', shortcut: 'Ctrl+O', command: 'open-main' },
        { separator: true },
        { label: '退出 DSDiveX', command: 'quit' },
      ],
    },
    {
      id: 'edit', label: '编辑', items: [
        { label: '撤销', shortcut: 'Ctrl+Z', command: 'undo' },
        { label: '重做', shortcut: 'Ctrl+Y', command: 'redo' },
        { separator: true },
        { label: '剪切', shortcut: 'Ctrl+X', command: 'cut' },
        { label: '复制', shortcut: 'Ctrl+C', command: 'copy' },
        { label: '粘贴', shortcut: 'Ctrl+V', command: 'paste' },
        { label: '全选', shortcut: 'Ctrl+A', command: 'select-all' },
      ],
    },
    {
      id: 'view', label: '视图', items: [
        { label: '重新加载', command: 'reload' },
        { label: '强制重新加载', command: 'force-reload' },
        { label: '开发者工具', command: 'devtools' },
        { separator: true },
        { label: '实际大小', command: 'zoom-reset' },
        { label: '放大', command: 'zoom-in' },
        { label: '缩小', command: 'zoom-out' },
        { separator: true },
        { label: '切换全屏', shortcut: 'F11', command: 'toggle-fullscreen' },
      ],
    },
    {
      id: 'window', label: '窗口', items: [
        { label: '最小化', command: 'minimize' },
        { label: '最大化 / 还原', command: 'maximize-toggle' },
        { label: '关闭', shortcut: 'Alt+F4', command: 'close' },
      ],
    },
    {
      id: 'help', label: '帮助', items: [
        { label: '使用说明', command: 'guide' },
        { label: '关于', command: 'about' },
      ],
    },
  ];

  function makeButton(className, text) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className;
    el.textContent = text;
    return el;
  }

  async function mount() {
    if (!window.dsapi || typeof window.dsapi.menuCommand !== 'function' || typeof window.dsapi.getRuntime !== 'function') return;
    let runtime = null;
    try { runtime = await window.dsapi.getRuntime(); } catch (_) {}
    if (runtime && runtime.platform && runtime.platform.isMac) return;

    const root = document.createElement('div');
    root.id = 'dsd-app-menubar';
    root.setAttribute('role', 'menubar');
    root.setAttribute('aria-label', '应用菜单');

    const brand = document.createElement('span');
    brand.className = 'dsd-menubar-brand';
    const logo = document.createElement('img');
    logo.src = '../assets/icons/app-icon-512.png';
    logo.alt = '';
    brand.appendChild(logo);
    brand.appendChild(document.createTextNode('DSDiveX'));
    root.appendChild(brand);

    let activeIndex = -1;
    const groupButtons = [];
    const popups = [];

    function closeAll(restoreFocus) {
      if (restoreFocus && activeIndex >= 0) {
        try { groupButtons[activeIndex].focus(); } catch (_) {}
      }
      const previous = activeIndex;
      activeIndex = -1;
      groupButtons.forEach((button) => button.setAttribute('aria-expanded', 'false'));
      popups.forEach((popup) => { popup.hidden = true; });
      if (restoreFocus && previous >= 0) return;
    }

    function positionPopup(index) {
      const button = groupButtons[index];
      const popup = popups[index];
      const rect = button.getBoundingClientRect();
      popup.hidden = false;
      const popupWidth = popup.offsetWidth || 204;
      const left = Math.max(8, Math.min(window.innerWidth - popupWidth - 8, rect.left));
      popup.style.left = Math.round(left) + 'px';
      popup.style.top = Math.round(rect.bottom + 3) + 'px';
      popup.style.setProperty('--menu-origin', Math.round(Math.max(12, rect.left - left + 18)) + 'px 0');
    }

    function openGroup(index, focusFirst) {
      groupButtons.forEach((button, i) => button.setAttribute('aria-expanded', i === index ? 'true' : 'false'));
      popups.forEach((popup, i) => { popup.hidden = i !== index; });
      activeIndex = index;
      positionPopup(index);
      if (focusFirst) {
        const first = popups[index].querySelector('.dsd-menubar-item');
        if (first) first.focus();
      }
    }

    GROUPS.forEach((group, index) => {
      const button = makeButton('dsd-menubar-group', group.label);
      button.setAttribute('role', 'menuitem');
      button.setAttribute('aria-haspopup', 'menu');
      button.setAttribute('aria-expanded', 'false');
      button.addEventListener('pointerenter', () => {
        if (activeIndex >= 0 && activeIndex !== index) openGroup(index, false);
      });
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        if (activeIndex === index) closeAll(false);
        else openGroup(index, false);
      });
      button.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openGroup(index, true);
        }
      });
      root.appendChild(button);
      groupButtons.push(button);

      const popup = document.createElement('div');
      popup.className = 'dsd-menubar-popup';
      popup.hidden = true;
      popup.setAttribute('role', 'menu');
      popup.setAttribute('aria-label', group.label);
      for (const item of group.items) {
        if (item.separator) {
          const sep = document.createElement('div');
          sep.className = 'dsd-menubar-separator';
          sep.setAttribute('role', 'separator');
          popup.appendChild(sep);
          continue;
        }
        const entry = makeButton('dsd-menubar-item', item.label);
        entry.setAttribute('role', 'menuitem');
        if (item.shortcut) {
          const shortcut = document.createElement('span');
          shortcut.className = 'dsd-menubar-shortcut';
          shortcut.textContent = item.shortcut;
          entry.appendChild(shortcut);
        }
        entry.addEventListener('click', () => {
          closeAll(false);
          Promise.resolve(window.dsapi.menuCommand(item.command)).catch(() => {});
        });
        entry.addEventListener('keydown', (event) => {
          const items = Array.from(popup.querySelectorAll('.dsd-menubar-item'));
          const pos = items.indexOf(entry);
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            items[(pos + 1) % items.length].focus();
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            items[(pos - 1 + items.length) % items.length].focus();
          } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            const delta = event.key === 'ArrowRight' ? 1 : -1;
            const next = (index + delta + GROUPS.length) % GROUPS.length;
            openGroup(next, true);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            closeAll(true);
          }
        });
        popup.appendChild(entry);
      }
      popups.push(popup);
    });

    const spacer = document.createElement('span');
    spacer.className = 'dsd-menubar-spacer';
    spacer.setAttribute('aria-hidden', 'true');
    root.appendChild(spacer);

    const controls = document.createElement('div');
    controls.className = 'dsd-window-controls';
    controls.setAttribute('aria-label', '窗口控制');
    const MAXIMIZE_ICON = '<rect x="2.3" y="2.3" width="7.4" height="7.4" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/>';
    const RESTORE_ICON = '<rect x="2.2" y="3.6" width="6.1" height="6.1" rx="1.05" fill="none" stroke="currentColor" stroke-width="1.2"/>' +
      '<path d="M4.1 3.6V2.3h5.6v5.5H8.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>';
    const windowButtons = [
      { action: 'minimize', label: '最小化', icon: '<path d="M2 6h8" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' },
      { action: 'maximize-toggle', label: '最大化', icon: MAXIMIZE_ICON, maximize: true },
      { action: 'close', label: '关闭', icon: '<path d="M2.7 2.7l6.6 6.6M9.3 2.7l-6.6 6.6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>', close: true },
    ];
    let maximizeButton = null;
    for (const item of windowButtons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'dsd-window-btn' + (item.close ? ' close' : '');
      button.dataset.windowAction = item.action;
      button.setAttribute('aria-label', item.label);
      button.title = item.label;
      button.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true">' + item.icon + '</svg>';
      if (item.maximize) maximizeButton = button;
      button.addEventListener('click', () => {
        closeAll(false);
        const command = Promise.resolve(window.dsapi.menuCommand(item.action)).catch(() => {});
        if (item.maximize) command.finally(refreshWindowState);
      });
      controls.appendChild(button);
    }
    function applyWindowState(state) {
      if (!maximizeButton) return;
      const restored = !!(state && (state.maximized || state.fullscreen));
      const mode = restored ? 'restore' : 'maximize';
      if (maximizeButton.dataset.windowMode === mode) return;
      maximizeButton.dataset.windowMode = mode;
      maximizeButton.setAttribute('aria-label', restored ? '还原' : '最大化');
      maximizeButton.title = restored ? '还原' : '最大化';
      maximizeButton.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true">' +
        (restored ? RESTORE_ICON : MAXIMIZE_ICON) + '</svg>';
    }
    async function refreshWindowState() {
      if (typeof window.dsapi.getWindowState !== 'function') return;
      try { applyWindowState(await window.dsapi.getWindowState()); } catch (_) {}
    }
    if (typeof window.dsapi.onWindowState === 'function') window.dsapi.onWindowState(applyWindowState);
    refreshWindowState();
    root.appendChild(controls);

    function bindWindowDragSurface(el) {
      let pressing = false;
      let dragging = false;
      let pointerId = null;
      let startX = 0;
      let startY = 0;
      let moveFrame = 0;
      let pendingX = 0;
      let pendingY = 0;
      el.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        if (event.detail >= 2) {
          event.preventDefault();
          return;
        }
        if (typeof window.dsapi.dragWindow !== 'function') return;
        event.preventDefault();
        pressing = true;
        dragging = false;
        pointerId = event.pointerId;
        startX = event.screenX;
        startY = event.screenY;
        pendingX = startX;
        pendingY = startY;
        try { el.setPointerCapture(pointerId); } catch (_) {}
      });
      el.addEventListener('pointermove', (event) => {
        if (!pressing || event.pointerId !== pointerId) return;
        event.preventDefault();
        if (!dragging) {
          if (Math.max(Math.abs(event.screenX - startX), Math.abs(event.screenY - startY)) < 4) return;
          dragging = true;
          window.dsapi.dragWindow('start', startX, startY);
        }
        pendingX = event.screenX;
        pendingY = event.screenY;
        // 高频指针事件按显示帧合并，避免一次拖动塞入大量重复 setBounds。
        if (!moveFrame) moveFrame = requestAnimationFrame(() => {
          moveFrame = 0;
          if (pressing && dragging) window.dsapi.dragWindow('move', pendingX, pendingY);
        });
      });
      const finish = (event) => {
        if (!pressing || (event && event.pointerId !== pointerId)) return;
        const wasDragging = dragging;
        pressing = false;
        dragging = false;
        if (moveFrame) { cancelAnimationFrame(moveFrame); moveFrame = 0; }
        try { el.releasePointerCapture(pointerId); } catch (_) {}
        pointerId = null;
        if (wasDragging) window.dsapi.dragWindow('end', 0, 0);
      };
      el.addEventListener('pointerup', finish);
      el.addEventListener('pointercancel', finish);
      el.addEventListener('lostpointercapture', finish);
      el.addEventListener('dblclick', (event) => {
        event.preventDefault();
        closeAll(false);
        Promise.resolve(window.dsapi.menuCommand('maximize-toggle')).catch(() => {}).finally(refreshWindowState);
      });
    }
    bindWindowDragSurface(brand);
    bindWindowDragSurface(spacer);

    document.body.prepend(root);
    popups.forEach((popup) => document.body.appendChild(popup));
    document.documentElement.classList.add('dsd-has-menubar');

    document.addEventListener('pointerdown', (event) => {
      if (root.contains(event.target) || popups.some((popup) => popup.contains(event.target))) return;
      closeAll(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && activeIndex >= 0) {
        event.preventDefault();
        closeAll(true);
      }
    });
    window.addEventListener('blur', () => closeAll(false));
    window.addEventListener('resize', () => closeAll(false));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
