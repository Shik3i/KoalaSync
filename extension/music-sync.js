// Music Sync room logic (work packages 3 to 7, see docs/MUSIC_SYNC.md).
//
// One instance lives in the background service worker. It mirrors the relay
// queue and playback state, matches queued tracks in this listener's own web
// player, drives that player through the page bridge, and, when this peer is
// the room leader (the host), starts tracks once everyone is ready and picks
// the next track. Everything outside is injected, so the logic runs in tests.
//
// deps:
//   send(event, data)          emit to the relay ('queue' | 'playback')
//   room()                     { selfId, hostId, controllers, everyone, peers: [{ peerId, username }], rttMs }
//   tab                        { command(name, ...args) -> Promise<result>, source } or null
//   now(), setTimeout(fn, ms), clearTimeout(id)
//   notify(text), log(text), changed()

import { scoreCandidates, searchQuery } from './music-match.js';

export const MUSIC_BARRIER_TIMEOUT_MS = 10000;
export const MUSIC_TICK_INTERVAL_MS = 4000;
export const MUSIC_DRIFT_LIMIT_MS = 350;
export const MUSIC_ADD_BATCH = 8;
export const MUSIC_ADD_PACE_MS = 500;
const MUSIC_LOCAL_GRACE_MS = 1500;
const MUSIC_SEEK_COOLDOWN_MS = 6000;
const MATCH_BATCH = 50;
const AUTO_DJ_RECENT = 3;

function emptyQueue() {
    return { revision: 0, tracks: [], suggestions: [] };
}

export function createMusicSync(deps) {
    const queue = emptyQueue();
    let snapshotParts = null;
    let playback = null;           // last relay state + receivedAt
    const peers = new Map();       // peerId -> { source, matches: Map, ready }
    const myMatches = new Map();   // trackId -> { status, sourceId }
    let tab = null;
    let local = { trackId: null, sourceId: null, skipping: false, ignoreUntil: 0, lastSeekAt: -Infinity };
    let applyChain = Promise.resolve();
    let applyGeneration = 0;
    let matching = false;
    let pendingMatchReports = [];
    let reportTimer = null;
    let barrier = null;
    let tickTimer = null;
    let addQueue = [];
    let addTimer = null;
    let requestCounter = 0;
    const pendingAutoplay = new Map(); // requestId -> positionAt
    const alerts = [];
    const alerted = new Set();
    const recentlyPlayed = [];

    const now = () => deps.now();
    const room = () => deps.room() || { selfId: null, hostId: null, controllers: [], everyone: true, peers: [], rttMs: 0 };

    function amController() {
        const info = room();
        return info.everyone || info.selfId === info.hostId || (info.controllers || []).includes(info.selfId);
    }

    function amLeader() {
        const info = room();
        return Boolean(info.selfId) && info.selfId === info.hostId;
    }

    function peerEntry(peerId) {
        if (!peers.has(peerId)) peers.set(peerId, { source: null, matches: new Map(), ready: null });
        return peers.get(peerId);
    }

    function trackById(id) {
        return queue.tracks.find(track => track.id === id)
            || queue.suggestions.find(track => track.id === id)
            || null;
    }

    function nextRequestId(prefix) {
        requestCounter += 1;
        return `${prefix}${requestCounter}`;
    }

    // --- Participation and the clock ---------------------------------------

    function statusFor(peerId, trackId) {
        const info = room();
        if (peerId === info.selfId) {
            if (!tab) return null;
            return myMatches.get(trackId)?.status || null;
        }
        const entry = peers.get(peerId);
        if (!entry || !entry.source) return null;
        return entry.matches.get(trackId) || null;
    }

    /** Peers in the room with a music tab, self included. */
    function presentPeers() {
        const info = room();
        const ids = new Set();
        if (tab && info.selfId) ids.add(info.selfId);
        for (const peer of info.peers || []) {
            const id = peer.peerId;
            if (id !== info.selfId && peers.get(id)?.source) ids.add(id);
        }
        return [...ids];
    }

    function participants(trackId) {
        return presentPeers().filter(id => {
            const status = statusFor(id, trackId);
            return status === 'found' || status === 'unsure';
        });
    }

    /** The host's player is the clock; if it skips the track, the first other one. */
    function clockFor(trackId) {
        const list = participants(trackId);
        if (list.length === 0) return null;
        const host = room().hostId;
        if (list.includes(host)) return host;
        return list.sort()[0];
    }

    function amClock() {
        return Boolean(playback?.trackId) && clockFor(playback.trackId) === room().selfId;
    }

    // --- Queue mirror --------------------------------------------------------

    function requestSync() {
        deps.send('queue', { op: 'sync', requestId: nextRequestId('sync') });
    }

    function onQueue(data) {
        if (!data || typeof data !== 'object') return;
        if (data.kind === 'rejected') {
            deps.log(`Music queue operation rejected: ${data.reason}`);
            if (data.requestId && pendingAutoplay.has(data.requestId)) pendingAutoplay.delete(data.requestId);
            return;
        }
        if (data.kind === 'snapshot') {
            if (!snapshotParts || snapshotParts.revision !== data.revision || snapshotParts.parts !== data.parts) {
                snapshotParts = { revision: data.revision, parts: data.parts, received: new Map() };
            }
            snapshotParts.received.set(data.part, data);
            if (snapshotParts.received.size < snapshotParts.parts) return;
            const ordered = [...snapshotParts.received.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1]);
            queue.revision = data.revision;
            queue.tracks = ordered.flatMap(part => part.tracks || []);
            queue.suggestions = ordered.flatMap(part => part.suggestions || []);
            snapshotParts = null;
            afterQueueChange();
            announce();
            return;
        }
        if (typeof data.revision !== 'number') return;
        if (data.revision <= queue.revision) return;
        if (data.revision !== queue.revision + 1) {
            requestSync();
            return;
        }
        queue.revision = data.revision;
        switch (data.kind) {
        case 'added':
            queue.tracks.push(...(data.tracks || []));
            break;
        case 'suggested':
            queue.suggestions.push(...(data.tracks || []));
            break;
        case 'approved': {
            const ids = new Set(data.ids || []);
            const approved = queue.suggestions.filter(track => ids.has(track.id));
            queue.suggestions = queue.suggestions.filter(track => !ids.has(track.id));
            queue.tracks.push(...approved);
            break;
        }
        case 'removed': {
            const ids = new Set(data.ids || []);
            queue.tracks = queue.tracks.filter(track => !ids.has(track.id));
            queue.suggestions = queue.suggestions.filter(track => !ids.has(track.id));
            break;
        }
        case 'moved': {
            const from = queue.tracks.findIndex(track => track.id === data.id);
            if (from >= 0) {
                const [track] = queue.tracks.splice(from, 1);
                queue.tracks.splice(Math.min(data.toIndex, queue.tracks.length), 0, track);
            }
            break;
        }
        case 'cleared':
            queue.tracks = [];
            queue.suggestions = [];
            break;
        default:
            break;
        }
        if (data.kind === 'added' && data.requestId && pendingAutoplay.has(data.requestId)) {
            const positionMs = pendingAutoplay.get(data.requestId);
            pendingAutoplay.delete(data.requestId);
            const added = (data.tracks || [])[0];
            if (added) sendState({ trackId: added.id, phase: 'playing', positionMs });
        }
        afterQueueChange();
    }

    function afterQueueChange() {
        const known = new Set([...queue.tracks, ...queue.suggestions].map(track => track.id));
        for (const id of [...myMatches.keys()]) if (!known.has(id)) myMatches.delete(id);
        scheduleMatching();
        deps.changed();
    }

    // --- Matching in our own player ------------------------------------------

    function scheduleMatching() {
        if (matching || !tab) return;
        matching = true;
        Promise.resolve().then(runMatching).finally(() => {
            matching = false;
            if (tab && unmatched().length > 0) scheduleMatching();
        });
    }

    function unmatched() {
        const order = [];
        const currentIndex = playback?.trackId ? queue.tracks.findIndex(t => t.id === playback.trackId) : -1;
        // The current and next tracks first, then the rest in queue order.
        if (currentIndex >= 0) order.push(...queue.tracks.slice(currentIndex), ...queue.tracks.slice(0, currentIndex));
        else order.push(...queue.tracks);
        order.push(...queue.suggestions);
        return order.filter(track => !myMatches.has(track.id));
    }

    async function runMatching() {
        for (;;) {
            if (!tab) return;
            const track = unmatched()[0];
            if (!track) return;
            const result = await matchTrack(track);
            // Switching the music tab clears myMatches and changes the service;
            // a result from the tab we left would poison the new one.
            if (!result) continue;
            if (!trackById(track.id)) continue;
            myMatches.set(track.id, result);
            reportMatch(track.id, result.status);
            deps.changed();
            if (playback?.trackId === track.id) applyLocal();
        }
    }

    async function matchTrack(track) {
        const activeTab = tab;
        if (!activeTab) return null;
        if (track.source === activeTab.source) return { status: 'found', sourceId: track.sourceId };
        const response = await activeTab.command('search', searchQuery(track)).catch(() => null);
        if (tab !== activeTab) return null;
        if (!response || !response.ok) {
            deps.log(`Music search failed for ${track.id}: ${response?.reason || 'no answer'}`);
            return { status: 'missing', sourceId: null };
        }
        return scoreCandidates(track, response.tracks);
    }

    function reportMatch(trackId, status) {
        pendingMatchReports.push([trackId, status]);
        if (reportTimer) return;
        reportTimer = deps.setTimeout(flushMatchReports, 600);
    }

    function flushMatchReports() {
        reportTimer = null;
        const items = pendingMatchReports;
        pendingMatchReports = [];
        const latest = new Map(items.map(item => [item[0], item[1]]));
        const list = [...latest.entries()];
        for (let index = 0; index < list.length; index += MATCH_BATCH) {
            deps.send('playback', { kind: 'matches', items: list.slice(index, index + MATCH_BATCH) });
        }
    }

    /** Tell the room we are here, with which service, and what we found. */
    function announce() {
        deps.send('playback', { kind: 'presence', source: tab ? tab.source : null });
        if (!tab) return;
        for (const [trackId, match] of myMatches) pendingMatchReports.push([trackId, match.status]);
        if (pendingMatchReports.length > 0 && !reportTimer) reportTimer = deps.setTimeout(flushMatchReports, 600);
    }

    function checkAlerts(peerId, items) {
        const info = room();
        const isHostOrDj = info.selfId === info.hostId || (info.controllers || []).includes(info.selfId);
        for (const [trackId, status] of items) {
            if (status === 'found') continue;
            const track = trackById(trackId);
            if (!track) continue;
            const mine = track.addedBy === info.selfId;
            // If the person who added a track has left, the host or a DJ gets
            // the prompt instead, so a missing track is still acted on.
            const adderPresent = mine || (info.peers || []).some(peer => peer.peerId === track.addedBy);
            if (!mine && !(isHostOrDj && !adderPresent)) continue;
            const key = `${trackId}:${peerId}:${status}`;
            if (alerted.has(key)) continue;
            alerted.add(key);
            const name = (info.peers || []).find(peer => peer.peerId === peerId)?.username || peerId;
            alerts.push({ trackId, peerId, name, status, title: track.title, artist: track.artist });
            deps.notify({ trackId, name, status, title: track.title });
        }
    }

    // --- Relay playback messages ---------------------------------------------

    function onPlayback(data) {
        if (!data || typeof data !== 'object') return;
        const info = room();
        const sender = data.senderId;
        switch (data.kind) {
        case 'state': {
            const previousTrack = playback?.trackId;
            playback = { ...data, receivedAt: now() };
            if (data.phase === 'loading') {
                for (const entry of peers.values()) {
                    if (entry.ready && entry.ready.trackId === data.trackId) continue;
                    entry.ready = null;
                }
                if (amLeader()) startBarrier(data.trackId);
            } else if (barrier && (data.trackId !== barrier.trackId || data.phase !== 'loading')) {
                clearBarrier();
            }
            if (previousTrack !== data.trackId && data.trackId) {
                recentlyPlayed.push(data.trackId);
                if (recentlyPlayed.length > 20) recentlyPlayed.shift();
            }
            applyLocal();
            updateTicking();
            deps.changed();
            break;
        }
        case 'tick':
            if (sender !== info.selfId && playback && data.trackId === playback.trackId
                && sender === clockFor(data.trackId)) {
                correctDrift(data);
            }
            break;
        case 'presence': {
            if (!sender || sender === info.selfId) break;
            const entry = peerEntry(sender);
            entry.source = data.source;
            if (!data.source) entry.matches.clear();
            checkBarrier();
            deps.changed();
            break;
        }
        case 'matches': {
            if (!sender || sender === info.selfId) break;
            const entry = peerEntry(sender);
            for (const [trackId, status] of data.items || []) entry.matches.set(trackId, status);
            checkAlerts(sender, data.items || []);
            checkBarrier();
            deps.changed();
            break;
        }
        case 'ready':
            if (!sender) break;
            peerEntry(sender).ready = { trackId: data.trackId, status: data.status };
            checkBarrier();
            break;
        case 'ended':
            if (amLeader() && playback && data.trackId === playback.trackId && playback.phase === 'playing'
                && sender === clockFor(data.trackId)) {
                advance('ended');
            }
            break;
        case 'rejected':
            deps.log(`Music playback message rejected: ${data.reason}`);
            break;
        default:
            break;
        }
    }

    function sendState({ trackId, phase, positionMs = 0, settings }) {
        if (!amController()) return false;
        deps.send('playback', {
            kind: 'state',
            trackId: trackId ?? null,
            phase,
            positionMs: Math.max(0, Math.round(positionMs)),
            settings: settings || playback?.settings
        });
        return true;
    }

    // --- Leader: wait for everyone, then start --------------------------------

    function startBarrier(trackId) {
        clearBarrier();
        barrier = {
            trackId,
            timer: deps.setTimeout(() => finishBarrier(trackId, 'timeout'), MUSIC_BARRIER_TIMEOUT_MS)
        };
        checkBarrier();
    }

    function clearBarrier() {
        if (barrier?.timer) deps.clearTimeout(barrier.timer);
        barrier = null;
    }

    function readyFor(peerId, trackId) {
        if (peerId === room().selfId) {
            return local.trackId === trackId && (local.loaded || local.skipping);
        }
        const ready = peers.get(peerId)?.ready;
        return Boolean(ready && ready.trackId === trackId);
    }

    function checkBarrier() {
        if (!barrier || !amLeader()) return;
        const waiting = presentPeers().filter(id => !readyFor(id, barrier.trackId));
        if (waiting.length === 0) finishBarrier(barrier.trackId, 'ready');
    }

    function finishBarrier(trackId, reason) {
        if (!barrier || barrier.trackId !== trackId) return;
        clearBarrier();
        if (!playback || playback.trackId !== trackId || playback.phase !== 'loading') return;
        if (participants(trackId).length === 0 && presentPeers().length > 0) {
            deps.log(`Nobody can play ${trackId}; skipping it`);
            advance('unplayable');
            return;
        }
        if (reason === 'timeout') deps.log(`Starting ${trackId} without everyone ready`);
        sendState({ trackId, phase: 'playing', positionMs: 0 });
    }

    // --- Choosing the next track ---------------------------------------------

    function settings() {
        return playback?.settings || { shuffle: false, autoDj: false, whenEmpty: 'stop' };
    }

    /**
     * Decide what plays after the current track.
     * Returns { trackId, moveTo? } or { stop: true } or { autoplay: true }.
     */
    function pickNext(random = Math.random) {
        const tracks = queue.tracks;
        const currentIndex = playback?.trackId ? tracks.findIndex(t => t.id === playback.trackId) : -1;
        const upcoming = tracks.slice(currentIndex + 1);
        const options = settings();
        if (upcoming.length > 0) {
            if (!options.shuffle) return { trackId: upcoming[0].id };
            const pick = upcoming[Math.floor(random() * upcoming.length)];
            return pick.id === upcoming[0].id ? { trackId: pick.id } : { trackId: pick.id, moveTo: currentIndex + 1 };
        }
        if (options.autoDj && tracks.length > 0) {
            const recent = new Set(recentlyPlayed.slice(-AUTO_DJ_RECENT));
            let pool = tracks.filter(t => !recent.has(t.id));
            if (pool.length === 0) pool = tracks.filter(t => t.id !== playback?.trackId);
            if (pool.length === 0) pool = tracks;
            const pick = pool[Math.floor(random() * pool.length)];
            return { trackId: pick.id, moveTo: tracks.length - 1 };
        }
        if (options.whenEmpty === 'autoplay') return { autoplay: true };
        return { stop: true };
    }

    function startTrack(trackId, moveTo) {
        const from = queue.tracks.findIndex(t => t.id === trackId);
        if (moveTo !== undefined && from >= 0 && from !== moveTo) {
            deps.send('queue', { op: 'move', id: trackId, toIndex: moveTo });
        }
        sendState({ trackId, phase: 'loading', positionMs: 0 });
    }

    function advance(reason) {
        if (!amController()) return;
        const next = pickNext();
        if (next.trackId) {
            startTrack(next.trackId, next.moveTo);
            return;
        }
        if (next.autoplay && reason === 'ended') {
            // The clock's own player continues and adds what it plays, but only
            // when the clock may do that. In a DJ room whose host is not in the
            // track, the guest clock is not a controller: stop instead of hanging.
            const info = room();
            const clockId = playback?.trackId ? clockFor(playback.trackId) : null;
            const clockCanFollow = Boolean(clockId)
                && (info.everyone || clockId === info.selfId || (info.controllers || []).includes(clockId));
            if (clockCanFollow) return;
            deps.log('Music autoplay enabled, but the clock cannot continue the queue');
        }
        sendState({ trackId: playback?.trackId || null, phase: 'stopped', positionMs: 0 });
    }

    // --- Driving our own player ----------------------------------------------

    function expectedPosition() {
        if (!playback) return 0;
        const elapsed = playback.phase === 'playing' ? now() - playback.receivedAt + (room().rttMs || 0) / 2 : 0;
        return Math.max(0, playback.positionMs + elapsed);
    }

    function applyLocal() {
        const generation = ++applyGeneration;
        applyChain = applyChain.then(() => applyLocalNow(generation)).catch(error => {
            deps.log(`Music player update failed: ${error?.message || error}`);
        });
        return applyChain;
    }

    // Player changes we cause ourselves must not read as a listener's own
    // pause or play, so events shortly after them are ignored.
    const CHANGING_COMMANDS = new Set(['load', 'play', 'pause', 'seek']);

    async function command(name, ...args) {
        if (!tab) return { ok: false, reason: 'no_tab' };
        const changing = CHANGING_COMMANDS.has(name);
        if (changing) local.ignoreUntil = now() + MUSIC_LOCAL_GRACE_MS;
        const result = await tab.command(name, ...args).catch(error => ({ ok: false, reason: error?.message || 'error' }));
        if (changing) local.ignoreUntil = now() + MUSIC_LOCAL_GRACE_MS;
        return result;
    }

    async function applyLocalNow(generation) {
        if (generation !== applyGeneration || !tab || !playback) return;
        const { trackId, phase } = playback;
        if (!trackId || phase === 'stopped') {
            if (local.trackId) await command('pause');
            if (phase === 'stopped') local = { ...local, trackId: trackId || null, skipping: false };
            return;
        }
        const match = myMatches.get(trackId);
        if (!match) return; // matching runs first and calls us again
        // A new loading round (also for the same track again) needs a fresh
        // load and a fresh readiness report.
        const newRound = phase === 'loading' && local.readyRevision !== playback.revision;
        if (local.trackId !== trackId || newRound) {
            local.readyRevision = playback.revision;
            if (match.status === 'missing') {
                if (local.trackId && !local.skipping) await command('pause');
                local = { ...local, trackId, sourceId: null, skipping: true, loaded: false };
                if (phase === 'loading') deps.send('playback', { kind: 'ready', trackId, status: 'skip' });
                checkBarrier();
                deps.changed();
                return;
            }
            local = { ...local, trackId, sourceId: match.sourceId, skipping: false, loaded: false };
            const loaded = await command('load', match.sourceId);
            if (generation !== applyGeneration) return;
            if (!loaded.ok) {
                deps.log(`Could not load ${trackId}: ${loaded.reason}`);
                local.skipping = true;
                if (phase === 'loading') deps.send('playback', { kind: 'ready', trackId, status: 'skip' });
                checkBarrier();
                deps.changed();
                return;
            }
            local.loaded = true;
            if (phase === 'loading') deps.send('playback', { kind: 'ready', trackId, status: 'ready' });
            checkBarrier();
        }
        if (local.skipping) return;
        if (phase === 'playing') {
            const state = await command('getState');
            if (generation !== applyGeneration) return;
            const target = expectedPosition();
            if (!state?.positionMs && target < 500) {
                // Fresh start: no seek needed.
            } else if (Math.abs((state?.positionMs || 0) - target) > MUSIC_DRIFT_LIMIT_MS) {
                await command('seek', Math.round(expectedPosition()));
            }
            if (!state || !state.playing) await command('play');
        } else if (phase === 'paused' || phase === 'loading') {
            await command('pause');
            if (phase === 'paused') {
                const state = await command('getState');
                if (state && Math.abs((state.positionMs || 0) - playback.positionMs) > MUSIC_DRIFT_LIMIT_MS) {
                    await command('seek', playback.positionMs);
                }
            }
        }
        if (generation === applyGeneration) await syncAutoAdvance();
    }

    async function syncAutoAdvance() {
        if (!tab || local.skipping) return;
        const allow = amClock() && amController() && settings().whenEmpty === 'autoplay'
            && !settings().autoDj && pickNext().autoplay === true;
        if (local.autoAdvance === allow) return;
        const result = await command('setAutoAdvance', allow);
        if (result?.ok) local.autoAdvance = allow;
    }

    async function correctDrift(tick) {
        if (!tab || local.skipping || local.trackId !== tick.trackId || playback?.phase !== 'playing') return;
        if (now() - local.lastSeekAt < MUSIC_SEEK_COOLDOWN_MS) return;
        const state = await command('getState');
        if (!state || !state.playing) return;
        const target = tick.positionMs + (room().rttMs || 0);
        const mine = (state.positionMs || 0) + Math.max(0, now() - (state.at || now()));
        if (Math.abs(mine - target) <= MUSIC_DRIFT_LIMIT_MS) return;
        local.lastSeekAt = now();
        deps.log(`Music drift ${Math.round(mine - target)} ms, seeking`);
        await command('seek', Math.round(target));
    }

    function updateTicking() {
        const shouldTick = Boolean(tab) && playback?.phase === 'playing' && amClock();
        if (shouldTick && !tickTimer) {
            const tick = async () => {
                tickTimer = deps.setTimeout(tick, MUSIC_TICK_INTERVAL_MS);
                if (!amClock() || playback?.phase !== 'playing') return;
                const state = await command('getState');
                if (!state || state.sourceId === null && local.sourceId === null) return;
                deps.send('playback', {
                    kind: 'tick',
                    trackId: playback.trackId,
                    positionMs: Math.max(0, Math.round((state.positionMs || 0) + Math.max(0, now() - (state.at || now())))),
                    playing: Boolean(state.playing)
                });
            };
            tickTimer = deps.setTimeout(tick, MUSIC_TICK_INTERVAL_MS);
        } else if (!shouldTick && tickTimer) {
            deps.clearTimeout(tickTimer);
            tickTimer = null;
        }
    }

    // --- Events from our own player ------------------------------------------

    async function onTabEvent(event) {
        if (!event || !playback || !tab) return;
        if (event.type === 'ended') {
            if (!playback.trackId || local.trackId !== playback.trackId) return;
            if (amClock()) {
                deps.send('playback', { kind: 'ended', trackId: playback.trackId });
                if (local.autoAdvance) followAutoplay();
            }
            return;
        }
        if (event.type !== 'state' || now() < local.ignoreUntil || local.skipping) return;
        if (local.trackId !== playback.trackId) return;
        if (playback.phase === 'playing' && event.playing === false) {
            // Someone paused in the web player itself.
            if (amController()) sendState({ trackId: playback.trackId, phase: 'paused', positionMs: event.positionMs });
            else applyLocal();
        } else if (playback.phase === 'paused' && event.playing === true) {
            if (amController()) sendState({ trackId: playback.trackId, phase: 'playing', positionMs: event.positionMs });
            else applyLocal();
        }
    }

    async function followAutoplay() {
        // Give the site a moment to start its own next track, then queue it.
        await new Promise(resolve => deps.setTimeout(resolve, 3000));
        const info = await command('nowPlaying');
        if (!info?.ok || !info.track?.sourceId || !amController()) {
            sendState({ trackId: playback?.trackId || null, phase: 'stopped', positionMs: 0 });
            return;
        }
        const state = await command('getState');
        const requestId = nextRequestId('autoplay');
        pendingAutoplay.set(requestId, Math.round(state?.positionMs || 0));
        deps.send('queue', { op: 'add', tracks: [{ source: tab.source, ...info.track }], requestId });
    }

    // --- Commands from the popup ---------------------------------------------

    function enqueueAdd(tracks) {
        const clean = tracks.filter(Boolean);
        for (let index = 0; index < clean.length; index += MUSIC_ADD_BATCH) {
            addQueue.push(clean.slice(index, index + MUSIC_ADD_BATCH));
        }
        pumpAdds();
        return clean.length;
    }

    function pumpAdds() {
        if (addTimer || addQueue.length === 0) return;
        const batch = addQueue.shift();
        deps.send('queue', { op: 'add', tracks: batch });
        // Stay inside the relay's event budget (docs/PROTOCOL.md).
        addTimer = deps.setTimeout(() => {
            addTimer = null;
            pumpAdds();
        }, MUSIC_ADD_PACE_MS);
    }

    function currentPositionMs() {
        return Math.round(expectedPosition());
    }

    async function runCommand(action, args = {}) {
        const controller = amController();
        switch (action) {
        case 'play': {
            if (!controller) return { ok: false, reason: 'not_controller' };
            if (playback?.trackId && playback.phase === 'paused') {
                sendState({ trackId: playback.trackId, phase: 'playing', positionMs: playback.positionMs });
                return { ok: true };
            }
            if (playback?.trackId && playback.phase === 'playing') return { ok: true };
            let first = playback?.trackId && queue.tracks.some(t => t.id === playback.trackId)
                ? (playback.phase === 'stopped' ? pickNext() : { trackId: playback.trackId })
                : null;
            // Nothing after the stopped track: start over from the top.
            if (!first?.trackId && queue.tracks[0]) first = { trackId: queue.tracks[0].id };
            if (!first || !first.trackId) return { ok: false, reason: 'queue_empty' };
            startTrack(first.trackId, first.moveTo);
            return { ok: true };
        }
        case 'pause':
            if (!controller) return { ok: false, reason: 'not_controller' };
            if (!playback?.trackId || playback.phase !== 'playing') return { ok: true };
            sendState({ trackId: playback.trackId, phase: 'paused', positionMs: currentPositionMs() });
            return { ok: true };
        case 'next':
            if (!controller) return { ok: false, reason: 'not_controller' };
            advance('skip');
            return { ok: true };
        case 'playTrack':
            if (!controller) return { ok: false, reason: 'not_controller' };
            if (!queue.tracks.some(t => t.id === args.id)) return { ok: false, reason: 'unknown_ids' };
            startTrack(args.id);
            return { ok: true };
        case 'settings': {
            if (!controller) return { ok: false, reason: 'not_controller' };
            const next = { ...settings(), ...args.settings };
            deps.send('playback', {
                kind: 'state',
                trackId: playback?.trackId || null,
                phase: playback?.trackId ? (playback.phase === 'loading' ? 'loading' : playback.phase) : 'stopped',
                positionMs: playback?.phase === 'playing' ? currentPositionMs() : (playback?.positionMs || 0),
                settings: next
            });
            return { ok: true };
        }
        case 'add':
            return { ok: true, count: enqueueAdd(args.tracks || []) };
        case 'approve':
            deps.send('queue', { op: 'approve', ids: args.ids });
            return { ok: true };
        case 'remove':
            deps.send('queue', { op: 'remove', ids: args.ids });
            return { ok: true };
        case 'move':
            deps.send('queue', { op: 'move', id: args.id, toIndex: args.toIndex });
            return { ok: true };
        case 'clear':
            deps.send('queue', { op: 'clear' });
            return { ok: true };
        case 'dismissAlert': {
            const index = alerts.findIndex(alert => alert.trackId === args.trackId && alert.peerId === args.peerId);
            if (index >= 0) alerts.splice(index, 1);
            deps.changed();
            return { ok: true };
        }
        default:
            return { ok: false, reason: 'unknown_action' };
        }
    }

    // --- Tab and room lifecycle ----------------------------------------------

    function setTab(next) {
        const changedSource = (tab?.source || null) !== (next?.source || null);
        tab = next;
        local = { trackId: null, sourceId: null, skipping: false, ignoreUntil: 0, lastSeekAt: -Infinity, autoAdvance: undefined };
        if (changedSource) myMatches.clear();
        announce();
        scheduleMatching();
        applyLocal();
        updateTicking();
        deps.changed();
    }

    function onPeersChanged() {
        const ids = new Set((room().peers || []).map(peer => peer.peerId));
        for (const id of [...peers.keys()]) if (!ids.has(id)) peers.delete(id);
        checkBarrier();
        // A host change moves the clock; the new clock must start ticking now,
        // not only after the next playback state message.
        updateTicking();
        deps.changed();
    }

    function onPeerJoined() {
        // A newcomer needs our presence and match results.
        announce();
    }

    function reset() {
        queue.revision = 0;
        queue.tracks = [];
        queue.suggestions = [];
        snapshotParts = null;
        playback = null;
        peers.clear();
        myMatches.clear();
        alerts.length = 0;
        alerted.clear();
        clearBarrier();
        if (tickTimer) deps.clearTimeout(tickTimer);
        tickTimer = null;
        if (reportTimer) deps.clearTimeout(reportTimer);
        reportTimer = null;
        if (addTimer) deps.clearTimeout(addTimer);
        addTimer = null;
        pendingMatchReports = [];
        pendingAutoplay.clear();
        recentlyPlayed.length = 0;
        addQueue = [];
        local = { trackId: null, sourceId: null, skipping: false, ignoreUntil: 0, lastSeekAt: -Infinity };
        deps.changed();
    }

    function view() {
        const info = room();
        const names = new Map((info.peers || []).map(peer => [peer.peerId, peer.username || peer.peerId]));
        const rowFor = track => {
            const missing = [];
            const unsure = [];
            for (const id of presentPeers()) {
                if (id === info.selfId) continue;
                const status = statusFor(id, track.id);
                if (status === 'missing') missing.push(names.get(id) || id);
                if (status === 'unsure') unsure.push(names.get(id) || id);
            }
            return {
                ...track,
                mine: tab ? (myMatches.get(track.id)?.status || 'pending') : null,
                missing,
                unsure,
                addedByName: names.get(track.addedBy) || track.addedBy,
                byMe: track.addedBy === info.selfId
            };
        };
        const current = playback?.trackId ? trackById(playback.trackId) : null;
        return {
            tab: tab ? { source: tab.source } : null,
            isController: amController(),
            isLeader: amLeader(),
            clock: playback?.trackId ? (names.get(clockFor(playback.trackId)) || null) : null,
            listeners: presentPeers().map(id => ({ name: names.get(id) || id, source: id === info.selfId ? tab?.source : peers.get(id)?.source, self: id === info.selfId })),
            playback: playback ? {
                trackId: playback.trackId,
                phase: playback.phase,
                positionMs: currentPositionMs(),
                durationMs: current?.durationMs || 0,
                title: current?.title || null,
                artist: current?.artist || null,
                skipping: local.trackId === playback.trackId && local.skipping
            } : null,
            settings: settings(),
            tracks: queue.tracks.map(rowFor),
            suggestions: queue.suggestions.map(rowFor),
            alerts: alerts.slice(),
            pendingAdds: addQueue.reduce((sum, batch) => sum + batch.length, 0)
        };
    }

    return {
        onQueue,
        onPlayback,
        onTabEvent,
        onPeersChanged,
        onPeerJoined,
        setTab,
        reset,
        runCommand,
        view,
        pickNext,
        // for tests and the background's persistence
        _state: () => ({ queue, playback, peers, myMatches, local, barrier })
    };
}
