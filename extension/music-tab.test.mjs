import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(extensionDir, 'music-tab.js'), 'utf8');
const ORIGIN = 'https://open.spotify.com';

function load() {
    const listeners = [];
    const posted = [];
    const sent = [];
    let onMessage = null;
    const window = {
        location: { origin: ORIGIN },
        addEventListener: (type, cb) => { if (type === 'message') listeners.push(cb); },
        postMessage: (data, origin) => posted.push({ data, origin })
    };
    const chrome = {
        runtime: {
            sendMessage: message => { sent.push(message); return Promise.resolve(); },
            onMessage: { addListener: cb => { onMessage = cb; } }
        }
    };
    const context = { window, chrome, setTimeout, clearTimeout };
    vm.runInNewContext(source, context);
    const fromPage = (data, { source: from = window, origin = ORIGIN } = {}) => {
        for (const cb of listeners) cb({ source: from, origin, data });
    };
    return { window, listeners, posted, sent, fromPage, onMessage: (...args) => onMessage(...args), context };
}

describe('music tab relay', () => {
    it('relays a background command to the page bridge and returns its reply', () => {
        const tab = load();
        const sendResponse = vi.fn();
        expect(tab.onMessage({ type: 'MUSIC_TAB_COMMAND', command: 'play', args: [1] }, {}, sendResponse)).toBe(true);
        expect(tab.posted).toHaveLength(1);
        const { data, origin } = tab.posted[0];
        expect(origin).toBe(ORIGIN);
        expect(data).toMatchObject({ __koalaMusic: 'command', command: 'play', args: [1] });
        tab.fromPage({ __koalaMusic: 'reply', id: data.id, result: { ok: true } });
        expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    });

    it('ignores other messages, foreign windows and foreign origins', () => {
        const tab = load();
        expect(tab.onMessage({ type: 'OTHER' }, {}, vi.fn())).toBe(false);
        const sendResponse = vi.fn();
        tab.onMessage({ type: 'MUSIC_TAB_COMMAND', command: 'pause', args: 'bad' }, {}, sendResponse);
        const { id, args } = tab.posted[0].data;
        expect(args).toEqual([]);
        tab.fromPage({ __koalaMusic: 'reply', id, result: { ok: 'spoof' } }, { source: {} });
        tab.fromPage({ __koalaMusic: 'reply', id, result: { ok: 'spoof' } }, { origin: 'https://evil.example' });
        tab.fromPage(null);
        expect(sendResponse).not.toHaveBeenCalled();
    });

    it('forwards bridge events to the background', () => {
        const tab = load();
        tab.fromPage({ __koalaMusic: 'event', event: { type: 'ended' } });
        expect(tab.sent).toEqual([{ type: 'MUSIC_TAB_EVENT', event: { type: 'ended' } }]);
    });

    it('answers with a timeout when the page never replies', () => {
        vi.useFakeTimers();
        try {
            const tab = load();
            tab.context.setTimeout = setTimeout;
            const sendResponse = vi.fn();
            tab.onMessage({ type: 'MUSIC_TAB_COMMAND', command: 'search', args: [] }, {}, sendResponse);
            vi.advanceTimersByTime(25000);
            expect(sendResponse).toHaveBeenCalledWith({ ok: false, reason: 'timeout' });
        } finally {
            vi.useRealTimers();
        }
    });

    it('installs only once per page', () => {
        const tab = load();
        vm.runInNewContext(source, tab.context);
        expect(tab.listeners).toHaveLength(1);
    });
});
