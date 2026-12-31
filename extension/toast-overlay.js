(function initKoalaSyncHud() {
    if (document.documentElement?.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;

    if (window.koalaSyncHud?.refresh) {
        window.koalaSyncHud.refresh();
        return;
    }

    const HOST_ID = 'koalasync-toast-overlay-host';
    const PAGE_DOCK_ATTRIBUTE = 'data-koalasync-chat-dock';
    const PAGE_DOCK_WIDTH_VAR = '--koalasync-chat-dock-width';
    const MAX_TOASTS = 3;
    const MAX_STATUS_SLOTS = 3;
    const MAX_SEEN_IDS = 120;
    const DEFAULT_DURATION_MS = 3000;
    const EXIT_ANIMATION_MS = 170;
    const MIN_DURATION_MS = 1200;
    const MAX_DURATION_MS = 6000;
    const ICONS = Object.freeze({
        play: '\u25B6',
        pause: '\u275A\u275A',
        seek: '\u2194',
        joined: '\u2192',
        left: '\u2190',
        force_sync_execute: '\u21C4',
        tab_auto_selected: '\u2713',
        lobby: '\u23F3',
        countdown: '\u23F1',
        reconnecting: '\u21BB',
        info: '\u2022',
        warn: '\u26A0'
    });
    const KINDS = new Set(Object.keys(ICONS));

    const systemTheme = window.matchMedia('(prefers-color-scheme: light)');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    let destroyed = false;
    let enabled = true;
    let themeMode = 'system';
    let themePalette = 'eucalyptus';
    let dockObserver = null;
    let observedDockTarget = null;
    const seenIds = new Set();
    const seenIdOrder = [];
    const activeToasts = [];
    const statusSlots = new Map();

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = [
        'all:initial',
        'position:fixed',
        'inset:0',
        'width:100%',
        'height:100%',
        'max-width:none',
        'max-height:none',
        'margin:0',
        'padding:0',
        'border:0',
        'background:transparent',
        'overflow:visible',
        'z-index:2147483647',
        'pointer-events:none',
        'contain:layout style paint',
        'transform:translateZ(0)'
    ].join(';') + ';';
    const supportsPopover = 'popover' in host && typeof host.showPopover === 'function';
    if (supportsPopover) {
        try {
            host.popover = 'manual';
        } catch (_) {
            // Fall back to regular fixed positioning.
        }
    }

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
        :host { all: initial; }
        * { box-sizing: border-box; }
        #stack {
            --bg: oklch(0.205 0.025 155 / 0.92);
            --bg-status: oklch(0.18 0.022 155 / 0.88);
            --accent: oklch(0.73 0.13 155);
            --text: oklch(0.97 0.01 90);
            --text-muted: oklch(0.80 0.02 90);
            --border: oklch(0.88 0.025 145 / 0.20);
            --warn: oklch(0.76 0.14 65);
            --leave: oklch(0.74 0.12 25);
            --hud-right-offset: 0px;
            --dur-fast: 160ms;
            --dur-base: 210ms;
            --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
            --ease-in: cubic-bezier(0.4, 0, 1, 1);
            position: fixed;
            top: 16px;
            right: 16px;
            transform: translate3d(calc(-1 * var(--hud-right-offset)), 0, 0);
            display: flex;
            flex-direction: column;
            align-items: flex-end;
            gap: 8px;
            max-width: min(320px, calc(100vw - 24px - var(--hud-right-offset)));
            pointer-events: none;
            font: 600 13px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            color: var(--text);
            transition: transform var(--dur-base) var(--ease-out);
            will-change: transform;
        }
        #stack[data-theme="light"] {
            --bg: oklch(0.985 0.008 105 / 0.94);
            --bg-status: oklch(0.97 0.008 105 / 0.92);
            --accent: oklch(0.48 0.13 155);
            --text: oklch(0.20 0.03 140);
            --text-muted: oklch(0.44 0.03 135);
            --border: oklch(0.28 0.035 140 / 0.18);
            --warn: oklch(0.58 0.16 55);
            --leave: oklch(0.54 0.16 25);
        }
        #stack[data-palette="cyber"] {
            --bg: oklch(0.19 0.04 265 / 0.92);
            --bg-status: oklch(0.17 0.038 265 / 0.88);
            --accent: oklch(0.66 0.19 275);
            --border: oklch(0.9 0.03 265 / 0.22);
        }
        #stack[data-palette="cyber"][data-theme="light"] {
            --bg: oklch(0.985 0.008 265 / 0.94);
            --bg-status: oklch(0.97 0.008 265 / 0.92);
            --accent: oklch(0.50 0.20 275);
            --border: oklch(0.30 0.05 265 / 0.18);
        }
        #stack[data-palette="graphite"] {
            --bg: oklch(0.17 0.005 260 / 0.92);
            --bg-status: oklch(0.15 0.004 260 / 0.88);
            --accent: oklch(0.90 0.006 260);
            --border: oklch(0.92 0.008 260 / 0.20);
        }
        #stack[data-palette="graphite"][data-theme="light"] {
            --bg: oklch(0.985 0.003 260 / 0.94);
            --bg-status: oklch(0.97 0.003 260 / 0.92);
            --accent: oklch(0.26 0.006 260);
            --border: oklch(0.20 0.006 260 / 0.18);
        }
        .status-list, .toast-list {
            display: flex;
            flex-direction: column;
            align-items: flex-end;
            gap: 8px;
            max-width: 100%;
            pointer-events: none;
        }
        .status-list:empty, .toast-list:empty { display: none; }
        .toast, .status-pill {
            position: relative;
            overflow: hidden;
            display: flex;
            align-items: center;
            gap: 9px;
            max-width: 100%;
            padding: 9px 13px 9px 11px;
            border-radius: 11px;
            border: 1px solid var(--border);
            border-left: 3px solid var(--accent);
            background: var(--bg);
            color: var(--text);
            box-shadow: 0 10px 28px rgb(0 0 0 / 0.34);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            pointer-events: none;
            user-select: none;
            overflow-wrap: anywhere;
            transform: translate3d(0, 0, 0) scale(1);
            opacity: 1;
            transition: opacity var(--dur-base) var(--ease-out), transform var(--dur-base) var(--ease-out);
        }
        .status-pill {
            padding: 7px 12px 7px 10px;
            border-radius: 999px;
            background: var(--bg-status);
            border-left-width: 1px;
        }
        .toast[data-kind="pause"], .status-pill[data-kind="reconnecting"], .status-pill[data-kind="warn"] { border-left-color: var(--warn); }
        .status-pill[data-kind="reconnecting"], .status-pill[data-kind="warn"] { border-color: color-mix(in oklch, var(--warn), transparent 45%); }
        .status-pill[data-kind="countdown"] { border-left-width: 3px; border-left-color: var(--accent); border-color: color-mix(in oklch, var(--accent), transparent 45%); }
        .status-pill[data-kind="countdown"][data-warn="true"] { border-left-color: var(--warn); border-color: color-mix(in oklch, var(--warn), transparent 45%); }
        .status-pill[data-kind="countdown"] .text { font-variant-numeric: tabular-nums; letter-spacing: 0.03em; font-weight: 700; }
        .status-pill[data-kind="countdown"][data-warn="true"] .icon { color: var(--warn); }
        .toast[data-kind="left"] { border-left-color: var(--leave); }
        .toast.entering, .status-pill.entering { opacity: 0; transform: translate3d(14px, -4px, 0) scale(0.96); }
        .toast.leaving, .status-pill.leaving {
            opacity: 0;
            transform: translate3d(10px, 0, 0) scale(0.97);
            transition: opacity var(--dur-fast) var(--ease-in), transform var(--dur-fast) var(--ease-in);
        }
        .toast.bumped { animation: hud-bump 200ms var(--ease-out); }
        .progress {
            position: absolute;
            left: 0;
            right: 0;
            bottom: 0;
            height: 2px;
            background: var(--accent);
            opacity: 0.5;
            transform-origin: left center;
            animation: hud-progress linear forwards;
        }
        .toast[data-kind="pause"] .progress { background: var(--warn); }
        .toast[data-kind="left"] .progress { background: var(--leave); }
        .icon {
            flex: none;
            width: 18px;
            text-align: center;
            font-size: 12px;
            line-height: 1;
            color: var(--accent);
        }
        .status-pill[data-kind="reconnecting"] .icon {
            display: inline-block;
            animation: hud-spin 1.8s linear infinite;
        }
        @keyframes hud-bump {
            0% { transform: translate3d(0, 0, 0) scale(1); }
            40% { transform: translate3d(0, 0, 0) scale(1.035); }
            100% { transform: translate3d(0, 0, 0) scale(1); }
        }
        @keyframes hud-progress {
            from { transform: scaleX(1); }
            to { transform: scaleX(0); }
        }
        @keyframes hud-spin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
        }
        .toast[data-kind="pause"] .icon, .status-pill[data-kind="reconnecting"] .icon, .status-pill[data-kind="warn"] .icon { color: var(--warn); }
        .toast[data-kind="left"] .icon { color: var(--leave); }
        .body {
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 1px;
        }
        .text {
            font-size: 13px;
            font-weight: 600;
            line-height: 1.3;
        }
        .status-pill .text { font-size: 12px; }
        .detail {
            font-size: 11px;
            font-weight: 500;
            line-height: 1.25;
            color: var(--text-muted);
        }
        @media (prefers-reduced-motion: reduce) {
            #stack, .toast, .status-pill { transition: none !important; animation: none !important; }
            .toast.entering, .toast.leaving, .status-pill.entering, .status-pill.leaving { transform: none !important; }
            .toast.bumped, .status-pill[data-kind="reconnecting"] .icon { animation: none !important; }
            .progress { display: none !important; }
        }
    `;

    const stack = document.createElement('div');
    stack.id = 'stack';
    const statusList = document.createElement('div');
    statusList.className = 'status-list';
    statusList.setAttribute('role', 'status');
    statusList.setAttribute('aria-live', 'polite');
    const toastList = document.createElement('div');
    toastList.className = 'toast-list';
    toastList.setAttribute('role', 'status');
    toastList.setAttribute('aria-live', 'polite');
    toastList.setAttribute('aria-atomic', 'false');
    stack.append(statusList, toastList);
    shadow.append(style, stack);

    function fullscreenContainer() {
        const el = document.fullscreenElement;
        if (!el) return document.documentElement;
        const tag = el.tagName ? el.tagName.toUpperCase() : '';
        if (tag === 'VIDEO' || tag === 'IFRAME' || tag === 'AUDIO') return document.documentElement;
        return el;
    }

    function promoteTopLayer() {
        if (!supportsPopover || !host.isConnected) return;
        try {
            if (typeof host.hidePopover === 'function') host.hidePopover();
        } catch (_) {
            // Not currently open.
        }
        try {
            host.showPopover();
        } catch (_) {
            // Popover may be blocked in restricted contexts; fixed z-index remains active.
        }
    }

    function hasVisibleContent() {
        return activeToasts.length > 0 || statusSlots.size > 0;
    }

    function syncHostVisibility() {
        if (!supportsPopover || !host.isConnected) return;
        if (hasVisibleContent()) {
            try {
                if (!host.matches?.(':popover-open')) host.showPopover();
            } catch (_) {
                promoteTopLayer();
            }
        } else {
            try {
                if (typeof host.hidePopover === 'function') host.hidePopover();
            } catch (_) {
                // Already closed.
            }
        }
    }

    function readDockOffsetPx() {
        const candidates = [document.fullscreenElement, document.documentElement].filter(Boolean);
        for (const target of candidates) {
            if (target.getAttribute?.(PAGE_DOCK_ATTRIBUTE) === 'right') {
                const raw = target.style?.getPropertyValue?.(PAGE_DOCK_WIDTH_VAR) || '';
                const parsed = Number.parseFloat(raw);
                if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
            }
        }
        return 0;
    }

    function applyDockOffset() {
        const offset = readDockOffsetPx();
        stack.style.setProperty('--hud-right-offset', `${offset}px`);
    }

    function observeDockTarget() {
        if (typeof globalThis.MutationObserver !== 'function') return;
        const target = document.fullscreenElement || document.documentElement;
        if (!target || target === observedDockTarget) return;
        if (dockObserver) {
            dockObserver.disconnect();
            dockObserver = null;
        }
        observedDockTarget = target;
        dockObserver = new globalThis.MutationObserver(() => {
            if (!destroyed) applyDockOffset();
        });
        dockObserver.observe(target, {
            attributes: true,
            attributeFilter: [PAGE_DOCK_ATTRIBUTE, 'style']
        });
    }

    function ensureMounted(forcePromote = false) {
        if (destroyed) return;
        const parent = fullscreenContainer();
        let moved = false;
        if (parent && host.parentNode !== parent) {
            parent.append(host);
            moved = true;
        }
        observeDockTarget();
        applyDockOffset();
        if (hasVisibleContent() && (moved || forcePromote)) {
            promoteTopLayer();
        } else {
            syncHostVisibility();
        }
    }

    function applyTheme() {
        const light = themeMode === 'light' || (themeMode === 'system' && systemTheme.matches);
        stack.dataset.theme = light ? 'light' : 'dark';
        stack.dataset.palette = ['eucalyptus', 'cyber', 'graphite'].includes(themePalette) ? themePalette : 'eucalyptus';
    }

    function rememberId(id) {
        if (typeof id !== 'string' || !id) return true;
        if (seenIds.has(id)) return false;
        seenIds.add(id);
        seenIdOrder.push(id);
        while (seenIdOrder.length > MAX_SEEN_IDS) {
            seenIds.delete(seenIdOrder.shift());
        }
        return true;
    }

    function createEntryElements(baseClass) {
        const el = document.createElement('div');
        el.className = baseClass;
        const iconEl = document.createElement('span');
        iconEl.className = 'icon';
        iconEl.setAttribute('aria-hidden', 'true');
        const bodyEl = document.createElement('div');
        bodyEl.className = 'body';
        const textEl = document.createElement('span');
        textEl.className = 'text';
        const detailEl = document.createElement('span');
        detailEl.className = 'detail';
        const progressEl = document.createElement('span');
        progressEl.className = 'progress';
        progressEl.setAttribute('aria-hidden', 'true');
        bodyEl.append(textEl);
        el.append(iconEl, bodyEl);
        if (baseClass.startsWith('toast')) el.append(progressEl);
        return { el, iconEl, bodyEl, textEl, detailEl, progressEl };
    }

    function populateEntry(entry, payload, fallbackKind) {
        const kind = KINDS.has(payload.kind) ? payload.kind : fallbackKind;
        entry.el.dataset.kind = kind;
        entry.iconEl.textContent = ICONS[kind] || '';
        entry.textEl.textContent = payload.text;
        const detail = typeof payload.detail === 'string' ? payload.detail.trim() : '';
        if (detail) {
            entry.detailEl.textContent = detail;
            if (!entry.detailEl.isConnected) entry.bodyEl.append(entry.detailEl);
        } else if (entry.detailEl.isConnected) {
            entry.detailEl.remove();
        }
    }

    function removeToastEntry(entry, immediate = false) {
        const idx = activeToasts.indexOf(entry);
        if (idx === -1) return;
        if (entry.hideTimer) {
            clearTimeout(entry.hideTimer);
            entry.hideTimer = null;
        }
        if (entry.removeTimer) {
            clearTimeout(entry.removeTimer);
            entry.removeTimer = null;
        }
        if (immediate || reducedMotion.matches) {
            activeToasts.splice(idx, 1);
            entry.el.remove();
            syncHostVisibility();
            return;
        }
        if (entry.leaving) return;
        entry.leaving = true;
        entry.el.classList.add('leaving');
        entry.removeTimer = setTimeout(() => {
            const currentIdx = activeToasts.indexOf(entry);
            if (currentIdx !== -1) activeToasts.splice(currentIdx, 1);
            entry.el.remove();
            syncHostVisibility();
        }, EXIT_ANIMATION_MS);
    }

    function dismissAll() {
        while (activeToasts.length > 0) {
            removeToastEntry(activeToasts[0], true);
        }
    }

    function scheduleHide(entry, durationMs) {
        if (entry.hideTimer) clearTimeout(entry.hideTimer);
        if (entry.removeTimer) {
            clearTimeout(entry.removeTimer);
            entry.removeTimer = null;
        }
        entry.leaving = false;
        entry.el.classList.remove('leaving');
        entry.hideTimer = setTimeout(() => removeToastEntry(entry), durationMs);
    }

    function restartProgressBar(entry, durationMs) {
        if (!entry.progressEl || reducedMotion.matches) return;
        entry.progressEl.style.animation = 'none';
        void entry.progressEl.offsetWidth;
        entry.progressEl.style.animation = `hud-progress ${durationMs}ms linear forwards`;
    }

    function pulseBump(entry) {
        if (reducedMotion.matches) return;
        entry.el.classList.remove('bumped');
        void entry.el.offsetWidth;
        entry.el.classList.add('bumped');
    }

    function showToast(toast) {
        if (destroyed || !enabled || !toast || typeof toast.text !== 'string') return false;
        const text = toast.text.trim();
        if (!text) return false;
        if (!rememberId(toast.id)) return false;

        ensureMounted();
        if (!host.isConnected) return false;

        const rawDuration = Number(toast.duration);
        const duration = Number.isFinite(rawDuration)
            ? Math.min(Math.max(rawDuration, MIN_DURATION_MS), MAX_DURATION_MS)
            : DEFAULT_DURATION_MS;
        const coalesceKey = typeof toast.coalesceKey === 'string' && toast.coalesceKey
            ? toast.coalesceKey
            : null;
        const normalized = {
            kind: toast.kind,
            text,
            detail: typeof toast.detail === 'string' ? toast.detail : ''
        };

        if (coalesceKey) {
            const existing = activeToasts.find(item => item.coalesceKey === coalesceKey);
            if (existing) {
                populateEntry(existing, normalized, 'info');
                scheduleHide(existing, duration);
                restartProgressBar(existing, duration);
                pulseBump(existing);
                syncHostVisibility();
                return true;
            }
        }

        while (activeToasts.length >= MAX_TOASTS) {
            removeToastEntry(activeToasts[0], true);
        }

        const nodes = createEntryElements(reducedMotion.matches ? 'toast' : 'toast entering');
        const entry = { ...nodes, coalesceKey, hideTimer: null, removeTimer: null, leaving: false };
        populateEntry(entry, normalized, 'info');
        toastList.append(entry.el);
        activeToasts.push(entry);
        syncHostVisibility();

        if (!reducedMotion.matches) {
            globalThis.requestAnimationFrame(() => {
                if (!destroyed && entry.el.isConnected) entry.el.classList.remove('entering');
            });
        }
        restartProgressBar(entry, duration);
        scheduleHide(entry, duration);
        return true;
    }

    function formatCountdownText(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        const pad = n => String(n).padStart(2, '0');
        return `T- ${pad(h)}:${pad(m)}:${pad(s)}`;
    }

    function stopEntryCountdown(entry) {
        if (entry?.countdownTimer) {
            globalThis.clearTimeout(entry.countdownTimer);
            entry.countdownTimer = null;
        }
        if (entry) entry.countdownTargetAt = null;
    }

    function tickEntryCountdown(entry) {
        if (!entry || destroyed || !Number.isFinite(entry.countdownTargetAt)) return;
        const remaining = entry.countdownTargetAt - Date.now();
        entry.textEl.textContent = entry.countdownPrefix
            ? `${entry.countdownPrefix} ${formatCountdownText(remaining)}`
            : formatCountdownText(remaining);
        if (remaining <= 0) {
            stopEntryCountdown(entry);
            return;
        }
        if (document.hidden) return;
        const nextDelay = Math.max(120, Math.min(1000, remaining % 1000 || 1000));
        entry.countdownTimer = globalThis.setTimeout(() => tickEntryCountdown(entry), nextDelay);
    }

    function clearStatus(slot) {
        if (typeof slot !== 'string' || !slot) return false;
        const existing = statusSlots.get(slot);
        if (!existing) return false;
        stopEntryCountdown(existing);
        statusSlots.delete(slot);
        existing.el.remove();
        syncHostVisibility();
        return true;
    }

    function setStatus(slot, payload) {
        if (destroyed || typeof slot !== 'string' || !slot) return false;
        if (!payload || typeof payload.text !== 'string' || !payload.text.trim()) {
            return clearStatus(slot);
        }
        ensureMounted();
        if (!host.isConnected) return false;

        let entry = statusSlots.get(slot);
        if (!entry) {
            while (statusSlots.size >= MAX_STATUS_SLOTS) {
                const oldestSlot = statusSlots.keys().next().value;
                clearStatus(oldestSlot);
            }
            const nodes = createEntryElements(reducedMotion.matches ? 'status-pill' : 'status-pill entering');
            nodes.el.dataset.slot = slot;
            entry = { ...nodes, countdownTimer: null, countdownTargetAt: null, countdownPrefix: '' };
            statusSlots.set(slot, entry);
            statusList.append(entry.el);
            if (!reducedMotion.matches) {
                globalThis.requestAnimationFrame(() => {
                    if (!destroyed && entry.el.isConnected) entry.el.classList.remove('entering');
                });
            }
        }
        stopEntryCountdown(entry);
        if (payload.warn === true) {
            entry.el.setAttribute('data-warn', 'true');
        } else {
            entry.el.setAttribute('data-warn', 'false');
        }
        populateEntry(entry, {
            kind: payload.kind,
            text: payload.text.trim(),
            detail: typeof payload.detail === 'string' ? payload.detail : ''
        }, 'info');
        if (Number.isFinite(payload.targetAt) && payload.targetAt > Date.now() - 1000) {
            entry.countdownTargetAt = payload.targetAt;
            entry.countdownPrefix = typeof payload.prefix === 'string' ? payload.prefix.trim() : '';
            tickEntryCountdown(entry);
        }
        syncHostVisibility();
        return true;
    }

    function handleVisibilityChange() {
        if (destroyed || document.hidden) return;
        for (const entry of statusSlots.values()) {
            if (Number.isFinite(entry.countdownTargetAt)) {
                if (entry.countdownTimer) {
                    globalThis.clearTimeout(entry.countdownTimer);
                    entry.countdownTimer = null;
                }
                tickEntryCountdown(entry);
            }
        }
    }

    function refresh() {
        if (destroyed) return;
        ensureMounted();
        applyTheme();
    }

    function handleFullscreenChange() {
        ensureMounted(true);
    }

    function handleSystemTheme() {
        if (themeMode === 'system') applyTheme();
    }

    function handleStorage(changes, area) {
        if (destroyed || area !== 'local') return;
        if (changes.overlayToasts) {
            enabled = changes.overlayToasts.newValue !== false;
            if (!enabled) dismissAll();
        }
        if (changes.themeMode) themeMode = changes.themeMode.newValue || 'system';
        if (changes.themePalette) themePalette = changes.themePalette.newValue || 'eucalyptus';
        if (changes.themeMode || changes.themePalette) applyTheme();
    }

    function handleRuntime(message) {
        if (message?.type === 'HUD_TOAST' || message?.type === 'OVERLAY_TOAST') {
            showToast(message.toast);
        } else if (message?.type === 'HUD_STATUS') {
            if (message.status) setStatus(message.slot, message.status);
            else clearStatus(message.slot);
        } else if (message?.type === 'HUD_DESTROY' || message?.type === 'TOAST_DESTROY' || message?.type === 'TARGET_DEACTIVATE') {
            destroy();
        }
    }

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        dismissAll();
        for (const slot of Array.from(statusSlots.keys())) {
            clearStatus(slot);
        }
        seenIds.clear();
        seenIdOrder.length = 0;
        if (dockObserver) {
            dockObserver.disconnect();
            dockObserver = null;
        }
        observedDockTarget = null;
        document.removeEventListener('fullscreenchange', handleFullscreenChange);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        systemTheme.removeEventListener('change', handleSystemTheme);
        try { chrome.storage.onChanged.removeListener(handleStorage); } catch (_) { /* invalidated context */ }
        try { chrome.runtime.onMessage.removeListener(handleRuntime); } catch (_) { /* invalidated context */ }
        host.remove();
        if (window.koalaSyncHud === api) window.koalaSyncHud = null;
        if (window.koalaSyncToastOverlay === api) window.koalaSyncToastOverlay = null;
    }

    const api = { showToast, setStatus, clearStatus, dismissAll, refresh, destroy };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    systemTheme.addEventListener('change', handleSystemTheme);
    chrome.storage.onChanged.addListener(handleStorage);
    chrome.runtime.onMessage.addListener(handleRuntime);

    ensureMounted();
    applyTheme();
    try {
        chrome.storage.local.get(['overlayToasts', 'themeMode', 'themePalette'], data => {
            if (destroyed) return;
            enabled = data.overlayToasts !== false;
            themeMode = data.themeMode || 'system';
            themePalette = data.themePalette || 'eucalyptus';
            applyTheme();
            if (!enabled) dismissAll();
        });
    } catch (_) {
        // Extension context invalidated during startup; keep safe defaults.
    }

    window.koalaSyncHud = api;
    window.koalaSyncToastOverlay = api;
})();
