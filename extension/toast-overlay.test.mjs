import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const overlaySource = fs.readFileSync(path.join(extensionDir, 'toast-overlay.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(extensionDir, 'popup.js'), 'utf8');
const popupHtmlSource = fs.readFileSync(path.join(extensionDir, 'popup.html'), 'utf8');
const localeDir = path.join(extensionDir, 'locales');

const toastKeys = [
    'LABEL_OVERLAY_TOASTS',
    'LABEL_OVERLAY_TOASTS_TOOLTIP',
    'TOAST_TAB_AUTO_SELECTED',
    'TOAST_TAB_AUTO_SELECTED_EMPTY'
];

function createFakeDomHarness({ popoverSupported = true, initialStorage = {}, reducedMotion = false, throwOnStorageGet = false } = {}) {
    const timers = new Map();
    let nextTimerId = 1;
    let now = 0;

    const docListeners = new Map();
    const runtimeListeners = [];
    const storageListeners = [];
    const themeListeners = [];
    const mutationObservers = [];

    function makeStyle() {
        const props = new Map();
        return {
            cssText: '',
            setProperty(name, value) { props.set(name, String(value)); },
            getPropertyValue(name) { return props.get(name) || ''; },
            removeProperty(name) { props.delete(name); }
        };
    }

    function makeClassList() {
        const set = new Set();
        return {
            add(...names) { for (const n of names) set.add(n); },
            remove(...names) { for (const n of names) set.delete(n); },
            contains(name) { return set.has(name); }
        };
    }

    function makeElement(tagName) {
        const attrs = new Map();
        const el = {
            tagName: String(tagName).toUpperCase(),
            id: '',
            className: '',
            textContent: '',
            dataset: {},
            children: [],
            parentNode: null,
            style: makeStyle(),
            classList: makeClassList(),
            shadowRoot: null,
            popoverOpen: false,
            popoverCalls: [],
            get isConnected() {
                let node = this;
                while (node) {
                    if (node === documentElement || node === shadowRootHost) return true;
                    node = node.parentNode;
                }
                return false;
            },
            setAttribute(k, v) { attrs.set(k, String(v)); },
            getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
            append(...nodes) {
                for (const node of nodes) {
                    if (node.parentNode) node.remove();
                    node.parentNode = this;
                    this.children.push(node);
                }
            },
            remove() {
                if (!this.parentNode) return;
                const siblings = this.parentNode.children;
                const idx = siblings.indexOf(this);
                if (idx !== -1) siblings.splice(idx, 1);
                this.parentNode = null;
            },
            attachShadow() {
                const sr = {
                    children: [],
                    append(...nodes) {
                        for (const node of nodes) {
                            node.parentNode = this;
                            this.children.push(node);
                        }
                    }
                };
                this.shadowRoot = sr;
                return sr;
            },
            matches(selector) {
                return selector === ':popover-open' && this.popoverOpen;
            }
        };
        if (popoverSupported) {
            el.popover = '';
            el.showPopover = () => {
                el.popoverOpen = true;
                el.popoverCalls.push('show');
            };
            el.hidePopover = () => {
                el.popoverOpen = false;
                el.popoverCalls.push('hide');
            };
        }
        return el;
    }

    const shadowRootHost = null;
    const documentElement = makeElement('html');
    documentElement.namespaceURI = 'http://www.w3.org/1999/xhtml';

    const document = {
        documentElement,
        fullscreenElement: null,
        createElement: makeElement,
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, new Set());
            docListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            docListeners.get(type)?.delete(fn);
        }
    };

    const windowObj = {
        matchMedia(query) {
            const isLight = query.includes('prefers-color-scheme: light');
            return {
                matches: isLight ? false : reducedMotion,
                addEventListener(type, fn) { if (type === 'change') themeListeners.push(fn); },
                removeEventListener(type, fn) {
                    const idx = themeListeners.indexOf(fn);
                    if (idx !== -1) themeListeners.splice(idx, 1);
                }
            };
        }
    };

    class FakeMutationObserver {
        constructor(callback) {
            this.callback = callback;
            this.disconnected = false;
            this.target = null;
            mutationObservers.push(this);
        }
        observe(target) { this.target = target; }
        disconnect() { this.disconnected = true; }
        trigger() { if (!this.disconnected) this.callback(); }
    }

    const chrome = {
        storage: {
            local: {
                get(_keys, cb) {
                    if (throwOnStorageGet) throw new Error('Extension context invalidated');
                    cb(initialStorage);
                }
            },
            onChanged: {
                addListener(fn) { storageListeners.push(fn); },
                removeListener(fn) {
                    const idx = storageListeners.indexOf(fn);
                    if (idx !== -1) storageListeners.splice(idx, 1);
                }
            }
        },
        runtime: {
            onMessage: {
                addListener(fn) { runtimeListeners.push(fn); },
                removeListener(fn) {
                    const idx = runtimeListeners.indexOf(fn);
                    if (idx !== -1) runtimeListeners.splice(idx, 1);
                }
            }
        }
    };

    const context = {
        window: windowObj,
        document,
        chrome,
        MutationObserver: FakeMutationObserver,
        requestAnimationFrame(cb) { cb(); },
        setTimeout(fn, ms) {
            const id = nextTimerId++;
            timers.set(id, { fn, at: now + ms });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        globalThis: null
    };
    context.globalThis = context;

    vm.runInNewContext(overlaySource, context);

    const host = documentElement.children[0];
    const stack = host.shadowRoot.children[1];
    const statusList = stack.children[0];
    const toastList = stack.children[1];

    function advanceTime(ms) {
        now += ms;
        let ran = true;
        while (ran) {
            ran = false;
            for (const [id, entry] of Array.from(timers.entries())) {
                if (entry.at <= now) {
                    timers.delete(id);
                    entry.fn();
                    ran = true;
                }
            }
        }
    }

    function sendRuntime(message) {
        for (const fn of [...runtimeListeners]) fn(message);
    }

    function changeStorage(changes, area = 'local') {
        for (const fn of [...storageListeners]) fn(changes, area);
    }

    function fireFullscreen(el) {
        document.fullscreenElement = el;
        for (const fn of [...(docListeners.get('fullscreenchange') || [])]) fn();
    }

    return {
        window: windowObj,
        document,
        host,
        stack,
        statusList,
        toastList,
        docListeners,
        runtimeListeners,
        storageListeners,
        themeListeners,
        mutationObservers,
        makeElement,
        advanceTime,
        sendRuntime,
        changeStorage,
        fireFullscreen
    };
}

function entryText(el) {
    return el.children[1].children[0].textContent;
}

function entryDetail(el) {
    return el.children[1].children[1]?.textContent || '';
}

describe('KoalaHUD behavioral tests', () => {
    it('enforces max 3 toasts, deduplicates IDs, and coalesces in place while resetting timer', () => {
        const h = createFakeDomHarness({ reducedMotion: true });
        const hud = h.window.koalaSyncHud;

        expect(hud.showToast({ id: 't1', kind: 'joined', text: 'A joined', duration: 2000 })).toBe(true);
        expect(hud.showToast({ id: 't1', kind: 'joined', text: 'A joined duplicate', duration: 2000 })).toBe(false);
        expect(hud.showToast({ id: 't2', kind: 'play', text: 'B play', coalesceKey: 'playback:b', duration: 2000 })).toBe(true);
        h.advanceTime(1500);
        // Coalescing updates the existing toast text and resets its hide timer.
        expect(hud.showToast({ id: 't3', kind: 'pause', text: 'B pause', coalesceKey: 'playback:b', duration: 2000 })).toBe(true);
        expect(h.toastList.children).toHaveLength(2);
        expect(entryText(h.toastList.children[1])).toBe('B pause');

        h.advanceTime(1000);
        // t1 (2000ms) expired; t3 was reset at 1500ms so expires at 3500ms.
        expect(h.toastList.children).toHaveLength(1);
        expect(entryText(h.toastList.children[0])).toBe('B pause');

        hud.showToast({ id: 't4', kind: 'seek', text: 'C seek', detail: '→ 1:23', duration: 3000 });
        hud.showToast({ id: 't5', kind: 'joined', text: 'D joined', duration: 3000 });
        hud.showToast({ id: 't6', kind: 'left', text: 'E left', duration: 3000 });
        // Max 3 visible: oldest (B pause) evicted.
        expect(h.toastList.children).toHaveLength(3);
        expect(h.toastList.children.map(entryText)).toEqual(['C seek', 'D joined', 'E left']);
        expect(entryDetail(h.toastList.children[0])).toBe('→ 1:23');
    });

    it('manages persistent HUD status slots independently of overlayToasts setting', () => {
        const h = createFakeDomHarness({ reducedMotion: true });
        h.sendRuntime({ type: 'HUD_STATUS', slot: 'lobby', status: { kind: 'lobby', text: 'Waiting', detail: '1/2' } });
        h.sendRuntime({ type: 'HUD_STATUS', slot: 'connection', status: { kind: 'reconnecting', text: 'Reconnecting...' } });
        h.sendRuntime({ type: 'HUD_TOAST', toast: { id: 'p1', kind: 'play', text: 'Alice played' } });

        expect(h.statusList.children).toHaveLength(2);
        expect(h.toastList.children).toHaveLength(1);
        expect(h.host.popoverOpen).toBe(true);

        // Disabling activity popups clears transient toasts but keeps live status pills.
        h.changeStorage({ overlayToasts: { newValue: false } });
        expect(h.toastList.children).toHaveLength(0);
        expect(h.statusList.children).toHaveLength(2);
        expect(h.host.popoverOpen).toBe(true);

        h.sendRuntime({ type: 'HUD_TOAST', toast: { id: 'p2', kind: 'pause', text: 'Blocked' } });
        expect(h.toastList.children).toHaveLength(0);

        // Clearing all status pills hides the popover cleanly.
        h.sendRuntime({ type: 'HUD_STATUS', slot: 'lobby', status: null });
        h.sendRuntime({ type: 'HUD_STATUS', slot: 'connection', status: null });
        expect(h.statusList.children).toHaveLength(0);
        expect(h.host.popoverOpen).toBe(false);
    });

    it('keeps HUD in top layer on raw <video> fullscreen and re-promotes on fullscreenchange', () => {
        const h = createFakeDomHarness({ popoverSupported: true, reducedMotion: true });
        h.window.koalaSyncHud.showToast({ id: 'fs1', kind: 'play', text: 'Play' });
        expect(h.host.popoverOpen).toBe(true);

        const videoEl = h.makeElement('video');
        h.fireFullscreen(videoEl);
        // Must stay mounted on documentElement (never inside <video>) and re-promote popover.
        expect(h.host.parentNode).toBe(h.document.documentElement);
        expect(h.host.popoverCalls.slice(-2)).toEqual(['hide', 'show']);
        expect(h.host.popoverOpen).toBe(true);
    });

    it('shifts left when right-docked chat opens and reacts to dock attribute mutations', () => {
        const h = createFakeDomHarness({ reducedMotion: true });
        expect(h.stack.style.getPropertyValue('--hud-right-offset')).toBe('0px');

        h.document.documentElement.setAttribute('data-koalasync-chat-dock', 'right');
        h.document.documentElement.style.setProperty('--koalasync-chat-dock-width', '360px');
        h.mutationObservers[0].trigger();
        expect(h.stack.style.getPropertyValue('--hud-right-offset')).toBe('360px');

        h.document.documentElement.setAttribute('data-koalasync-chat-dock', 'left');
        h.mutationObservers[0].trigger();
        expect(h.stack.style.getPropertyValue('--hud-right-offset')).toBe('0px');
    });

    it('cleans up host, listeners, observers, and globals on destroy', () => {
        const h = createFakeDomHarness({ reducedMotion: true });
        h.window.koalaSyncHud.showToast({ id: 'd1', kind: 'play', text: 'Bye' });
        h.window.koalaSyncHud.setStatus('lobby', { kind: 'lobby', text: 'Wait' });
        h.sendRuntime({ type: 'HUD_DESTROY' });

        expect(h.toastList.children).toHaveLength(0);
        expect(h.statusList.children).toHaveLength(0);
        expect(h.host.parentNode).toBeNull();
        expect(h.runtimeListeners).toHaveLength(0);
        expect(h.storageListeners).toHaveLength(0);
        expect(h.themeListeners).toHaveLength(0);
        expect(h.docListeners.get('fullscreenchange').size).toBe(0);
        expect(h.mutationObservers.every(o => o.disconnected)).toBe(true);
        expect(h.window.koalaSyncHud).toBeNull();
        expect(h.window.koalaSyncToastOverlay).toBeNull();
    });

    it('survives synchronous storage invalidation during startup', () => {
        expect(() => {
            const h = createFakeDomHarness({ throwOnStorageGet: true, reducedMotion: true });
            expect(h.window.koalaSyncHud.showToast({ id: 'inv1', kind: 'play', text: 'Still alive' })).toBe(true);
        }).not.toThrow();
    });
});

describe('KoalaHUD integration contract', () => {
    it('skips SVG and other non-HTML documents before creating the host', () => {
        const guard = "document.documentElement?.namespaceURI !== 'http://www.w3.org/1999/xhtml'";
        expect(overlaySource).toContain(guard);
        expect(overlaySource.indexOf(guard)).toBeLessThan(overlaySource.indexOf("document.createElement('div')"));
        expect(() => vm.runInNewContext(overlaySource, {
            document: { documentElement: { namespaceURI: 'http://www.w3.org/2000/svg' } }
        })).not.toThrow();
    });

    it('uses isolated Shadow DOM, pointer-events none, top-right placement, and no innerHTML', () => {
        expect(overlaySource).toContain("attachShadow({ mode: 'open' })");
        expect(overlaySource).toContain("'pointer-events:none'");
        expect(overlaySource).toContain('top: 16px;');
        expect(overlaySource).toContain('right: 16px;');
        expect(overlaySource).toContain('transform: translate3d(calc(-1 * var(--hud-right-offset)), 0, 0);');
        expect(overlaySource).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|\.outerHTML\s*=/);
        expect(overlaySource).toContain('entry.textEl.textContent = payload.text');
    });

    it('uses cached settings, session snapshot guards, seq IDs, and excludes own events', () => {
        expect(backgroundSource).toContain('function readHudSettings()');
        expect(backgroundSource).toContain('function captureHudTargetSnapshot()');
        expect(backgroundSource).toContain('function isHudTargetSnapshotCurrent(snapshot');
        expect(backgroundSource).toContain("const idToken = Number.isFinite(options.seq) ? `seq:${options.seq}` : `${safeTimestamp}:${++hudToastCounter}`;");
        expect(backgroundSource).toContain("detail = `\\u2192 ${formatToastTime(options.targetTime)}`;");
        expect(backgroundSource).toContain('if (senderId === peerId) return;');
        expect(backgroundSource).toContain("if (status !== 'reconnecting' && status !== 'offline')");
        expect(backgroundSource).toContain("text: getMessage(isOffline ? 'STATUS_DISCONNECTED' : 'STATUS_RECONNECTING')");
        expect(backgroundSource).toContain('expectedPeersCount: Array.isArray(episodeSyncV2.participants) ? episodeSyncV2.participants.length : null');
        expect(backgroundSource).toContain('autoSelectSuppressedRoomId: null');
        expect(backgroundSource).toContain('destroyTopFrameUi = true');
        expect(backgroundSource).toContain('destroyTopFrameUi: false');
        expect(backgroundSource).toContain("if (selectionSource === 'auto' && previousTabId !== selectedTabId)");
        expect(popupSource).toContain('localData.overlayToasts !== false');
        expect(popupHtmlSource).toContain('id="overlayToasts" checked');
        expect(popupSource).toContain("const AUTO_SELECT_SUPPRESSED_KEY = 'autoSelectSuppressedRoomId';");
        expect(popupSource).toContain('await writeAutoSelectSuppressed(tabId === null);');
        expect(popupSource).toContain('if (autoSelectSuppressed)');
        expect(popupSource).toContain("cleanTitle.slice(0, 60)");
        expect(contentSource).toContain('window.koalaSyncHud?.destroy?.()');

        const contentEventStart = backgroundSource.indexOf("} else if (message.type === 'CONTENT_EVENT') {");
        const contentEventEnd = backgroundSource.indexOf("} else if (message.type === '", contentEventStart + 10);
        const contentEventBlock = backgroundSource.slice(contentEventStart, contentEventEnd);
        expect(contentEventBlock).not.toContain('sendOverlayToast');
    });

    it('wires join, leave, remote playback, auto-select, lobby status, and reconnect status', () => {
        expect(backgroundSource).toContain("sendOverlayToastForEvent('joined', data.peerId");
        expect(backgroundSource).toContain("sendOverlayToastForEvent('left', data.peerId");
        expect(backgroundSource).toContain('if (event !== EVENTS.FORCE_SYNC_PREPARE)');
        expect(backgroundSource).toContain('sendOverlayToastForEvent(event, data.senderId, data.actionTimestamp');
        expect(backgroundSource).toContain('syncHudLobbyStatus(lobby);');
        expect(backgroundSource).toContain('syncHudConnectionStatus(status);');
        expect(backgroundSource).toContain("{ selectionSource: 'auto' }");
        expect(backgroundSource).toContain("files: ['toast-overlay.js']");
        expect(backgroundSource).toContain("{ type: 'HUD_DESTROY' }");
        expect(contentSource).toContain("id === 'koalasync-toast-overlay-host'");
        expect(backgroundSource).not.toContain('eventNotifications');
        expect(overlaySource).not.toContain('eventNotifications');
    });

    it('contains all overlay toast locale keys in all 15 languages without em/en dashes', () => {
        const localeFiles = fs.readdirSync(localeDir).filter(file => file.endsWith('.json')).sort();
        expect(localeFiles).toHaveLength(15);
        for (const file of localeFiles) {
            const messages = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'));
            for (const key of toastKeys) {
                expect(messages[key], `${file}: ${key}`).toBeTypeOf('string');
                expect(messages[key], `${file}: ${key}`).not.toBe('');
                expect(messages[key], `${file}: ${key}`).not.toMatch(/[—–]/);
            }
        }
    });
});
