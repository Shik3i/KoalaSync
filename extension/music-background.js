// Music Sync wiring for the background service worker: the relay events, the
// music tab (Apple Music or Spotify web player) and the popup. The room logic
// itself lives in music-sync.js.

import { EVENTS, CONTROL_MODES, MUSIC_QUEUE_MAX_TRACKS } from '../shared/constants.js';
import { createMusicSync } from './music-sync.js';
import { parseMusicLink, parseSpotifyEmbed, spotifyEmbedUrl } from './music-links.js';
import { scoreCandidates, searchQuery } from './music-match.js';

const MUSIC_TAB_PATTERNS = ['https://music.apple.com/*', 'https://*.music.apple.com/*', 'https://open.spotify.com/*'];
const TAB_COMMAND_TIMEOUT_MS = 30000;

export function musicSourceForUrl(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (host === 'music.apple.com' || host.endsWith('.music.apple.com')) return 'apple';
        if (host === 'open.spotify.com') return 'spotify';
    } catch { /* not a URL */ }
    return null;
}

/**
 * ctx: {
 *   chrome, emitLive(event, data), addLog(text, level),
 *   roomInfo() -> { roomId, selfId, hostId, controlMode, controllers, peers, rttMs, connected },
 *   message(key, params) -> localized text
 * }
 */
export function createMusicController(ctx) {
    const { chrome } = ctx;
    function supported() {
        return typeof ctx.serverSupportsMusic === 'function' ? ctx.serverSupportsMusic() : true;
    }
    let tabId = null;
    let tabSource = null;
    let roomId = null;
    let attachGeneration = 0;
    let updateTimer = null;

    function sendToTab(command, ...args) {
        const target = tabId;
        if (target === null) return Promise.resolve({ ok: false, reason: 'no_tab' });
        return new Promise(resolve => {
            const timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), TAB_COMMAND_TIMEOUT_MS);
            chrome.tabs.sendMessage(target, { type: 'MUSIC_TAB_COMMAND', command, args }, { frameId: 0 })
                .then(result => resolve(result || { ok: false, reason: 'no_answer' }))
                .catch(error => resolve({ ok: false, reason: error?.message || 'tab_unreachable' }))
                .finally(() => clearTimeout(timer));
        });
    }

    const sync = createMusicSync({
        send(kind, data) {
            if (!supported()) return;
            ctx.emitLive(kind === 'queue' ? EVENTS.MUSIC_QUEUE : EVENTS.MUSIC_PLAYBACK, data);
        },
        room() {
            const info = ctx.roomInfo();
            if (!info) return null;
            return {
                selfId: info.selfId,
                hostId: info.hostId,
                controllers: info.controllers || [],
                everyone: info.controlMode !== CONTROL_MODES.HOST_ONLY,
                peers: info.peers || [],
                rttMs: info.rttMs || 0
            };
        },
        now: () => Date.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: id => clearTimeout(id),
        notify(note) {
            const key = note.status === 'missing' ? 'MUSIC_ALERT_MISSING' : 'MUSIC_ALERT_UNSURE';
            chrome.notifications.create(`music_${note.trackId}_${Date.now()}`, {
                type: 'basic',
                iconUrl: 'icons/icon128.png',
                title: 'KoalaSync',
                message: ctx.message(key, { title: note.title, name: note.name }),
                priority: 2
            });
        },
        log: text => ctx.addLog(text, 'info'),
        changed: scheduleUpdate
    });

    function scheduleUpdate() {
        if (updateTimer) return;
        updateTimer = setTimeout(() => {
            updateTimer = null;
            chrome.runtime.sendMessage({ type: 'MUSIC_UPDATE', view: currentView() }).catch(() => {});
        }, 150);
    }

    /** The popup's view, or null outside a room or on a relay without music. */
    function currentView() {
        const info = ctx.roomInfo();
        return info.roomId && supported() ? sync.view() : null;
    }

    /** Inject the page bridge; resolves true when it was already there. */
    async function injectInto(targetTabId) {
        const [probe] = await chrome.scripting.executeScript({
            target: { tabId: targetTabId, frameIds: [0] },
            world: 'MAIN',
            func: () => Boolean(window.__koalaMusicPlayerBridge)
        });
        const existing = probe?.result === true;
        if (!existing) {
            await chrome.scripting.executeScript({ target: { tabId: targetTabId, frameIds: [0] }, world: 'MAIN', files: ['music-players.js'] });
            await chrome.scripting.executeScript({
                target: { tabId: targetTabId, frameIds: [0] },
                world: 'MAIN',
                func: () => Boolean(globalThis.koalaMusicPlayers && globalThis.koalaMusicPlayers.installMusicPlayerBridge(window))
            });
        }
        await chrome.scripting.executeScript({ target: { tabId: targetTabId, frameIds: [0] }, files: ['music-tab.js'] });
        return existing;
    }

    async function attachTab(targetTabId) {
        const generation = ++attachGeneration;
        const tab = await chrome.tabs.get(targetTabId).catch(() => null);
        const source = tab ? musicSourceForUrl(tab.url) : null;
        if (!source) return { ok: false, reason: 'not_a_music_tab' };
        let existing = false;
        try {
            existing = await injectInto(targetTabId);
        } catch (error) {
            ctx.addLog(`Music tab injection failed: ${error?.message}`, 'warn');
            return { ok: false, reason: 'injection_failed' };
        }
        if (generation !== attachGeneration) return { ok: false, reason: 'superseded' };
        // Same live page as before: keep the player state as it is.
        if (existing && targetTabId === tabId && source === tabSource) return { ok: true, source };
        tabId = targetTabId;
        tabSource = source;
        chrome.storage.session.set({ musicTabId: tabId }).catch(() => {});
        sync.setTab({ source, command: sendToTab });
        ctx.addLog(`Music tab connected: ${source}`, 'info');
        return { ok: true, source };
    }

    function detachTab() {
        if (tabId === null) return;
        attachGeneration++;
        tabId = null;
        tabSource = null;
        chrome.storage.session.remove('musicTabId').catch(() => {});
        sync.setTab(null);
    }

    async function candidateTabs() {
        const tabs = await chrome.tabs.query({ url: MUSIC_TAB_PATTERNS }).catch(() => []);
        return tabs.map(tab => ({ id: tab.id, title: tab.title || '', source: musicSourceForUrl(tab.url), active: tab.active }));
    }

    // --- Turning links and pages into tracks --------------------------------

    async function tracksForLink(link) {
        if (link.source === 'spotify') {
            const response = await fetch(spotifyEmbedUrl(link), { credentials: 'omit' });
            if (!response.ok) return { ok: false, reason: 'link_unavailable' };
            const tracks = parseSpotifyEmbed(await response.text());
            return tracks.length ? { ok: true, tracks } : { ok: false, reason: 'link_empty' };
        }
        if (tabSource !== 'apple') return { ok: false, reason: 'apple_link_needs_apple_tab' };
        const kind = link.kind === 'track' ? 'song' : link.kind;
        const result = await sendToTab('catalog', kind, link.id);
        if (!result?.ok) return { ok: false, reason: result?.reason || 'link_unavailable' };
        return { ok: true, tracks: result.tracks.map(track => ({ source: 'apple', ...track })) };
    }

    async function currentTrack() {
        if (tabId === null) return { ok: false, reason: 'no_tab' };
        const info = await sendToTab('nowPlaying');
        if (!info?.ok) return { ok: false, reason: info?.reason || 'nothing_playing' };
        let track = info.track;
        if (!track.sourceId) {
            // Spotify only names the playing track's page, not its ID: look it
            // up in Spotify's own search.
            const results = await sendToTab('search', searchQuery(track));
            const match = scoreCandidates(track, results?.tracks);
            if (match.status === 'missing') return { ok: false, reason: 'not_found' };
            track = { ...track, sourceId: match.sourceId };
        }
        return { ok: true, tracks: [{ source: tabSource, ...track }] };
    }

    async function add(result) {
        if (!result.ok) return result;
        const tracks = result.tracks.slice(0, MUSIC_QUEUE_MAX_TRACKS);
        return sync.runCommand('add', { tracks });
    }

    async function handleCommand(action, args = {}) {
        if (!supported()) return { ok: false, reason: 'not_supported' };
        switch (action) {
        case 'connectTab':
            return attachTab(args.tabId);
        case 'disconnectTab':
            detachTab();
            return { ok: true };
        case 'addCurrent':
            return add(await currentTrack());
        case 'addLink': {
            const link = parseMusicLink(args.url);
            if (!link) return { ok: false, reason: 'invalid_link' };
            return add(await tracksForLink(link));
        }
        case 'addPage': {
            if (tabId === null) return { ok: false, reason: 'no_tab' };
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            const link = tab ? parseMusicLink(tab.url) : null;
            if (!link) return { ok: false, reason: 'page_not_a_list' };
            return add(await tracksForLink(link));
        }
        default:
            return sync.runCommand(action, args);
        }
    }

    return {
        sync,
        /** Returns true when the event was a music event. */
        handleServerEvent(event, data) {
            if (event === EVENTS.MUSIC_QUEUE) {
                sync.onQueue(data);
                return true;
            }
            if (event === EVENTS.MUSIC_PLAYBACK) {
                sync.onPlayback(data);
                return true;
            }
            return false;
        },
        /** Returns true when the message was handled here. */
        handleMessage(message, sender, sendResponse) {
            if (!message || typeof message.type !== 'string' || !message.type.startsWith('MUSIC_')) return false;
            if (message.type === 'MUSIC_TAB_EVENT') {
                if (sender?.tab?.id === tabId) sync.onTabEvent(message.event);
                sendResponse({ ok: true });
                return true;
            }
            if (message.type === 'MUSIC_GET') {
                candidateTabs().then(tabs => sendResponse({ ok: true, view: currentView(), tabs, tabId }));
                return true;
            }
            if (message.type === 'MUSIC_COMMAND') {
                handleCommand(message.action, message.args || {})
                    .then(result => sendResponse(result))
                    .catch(error => sendResponse({ ok: false, reason: error?.message || 'error' }));
                return true;
            }
            return false;
        },
        onRoomData() {
            // Called early in ROOM_DATA processing and again once it completed.
            // Only the first call for a new room resets and announces; the second
            // only refreshes peers and retries a pending tab restore.
            const info = ctx.roomInfo();
            const joined = info?.roomId !== roomId;
            if (joined) {
                sync.reset();
                roomId = info?.roomId || null;
            }
            sync.onPeersChanged();
            if (joined) sync.onPeerJoined();
            // After a service worker restart, pick the music tab up again.
            if (tabId === null) this.restore().catch(() => {});
        },
        onPeerJoined() {
            sync.onPeersChanged();
            sync.onPeerJoined();
        },
        onPeersChanged() {
            sync.onPeersChanged();
        },
        onRoomExit() {
            roomId = null;
            sync.reset();
        },
        onTabRemoved(removedTabId) {
            if (removedTabId === tabId) detachTab();
        },
        onTabUpdated(updatedTabId, changeInfo, tab) {
            if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;
            // A full reload drops the page bridge; Spotify's in-app routing does not.
            if (musicSourceForUrl(tab?.url) === tabSource) attachTab(updatedTabId);
            else detachTab();
        },
        async restore() {
            const stored = await chrome.storage.session.get('musicTabId').catch(() => ({}));
            if (Number.isInteger(stored?.musicTabId) && tabId === null) await attachTab(stored.musicTabId);
        }
    };
}
