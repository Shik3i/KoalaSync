import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { connectionCounts, clearRateLimitMaps } from '../server/rate-limiter.js';
import {
    enqueueQueuedEvent,
    materializeMediaIntent,
    reserveLatestMediaIntentSequence
} from '../extension/offline-media-intent.js';
import { EPISODE_SYNC_V2_LOAD_TIMEOUT, FORCE_SYNC_TARGET_DELAY_WARNING, FORCE_SYNC_TIMEOUT } from '../shared/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(__dirname, '..', 'server', 'package.json'));
const WebSocket = require('ws');

let port, mod, clients = [];

function wsu() { return `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket&version=2.4.0&token=62170b705234c4f4807a9b22420bb93cf1a2aacfa4c5d3b47804482babb8eb50`; }
async function c(wsOptions) {
    const ws = wsOptions ? new WebSocket(wsu(), wsOptions) : new WebSocket(wsu()); clients.push(ws); ws._m = []; ws.on('message', d => ws._m.push(d.toString()));
    await new Promise((r, j) => { const t = setTimeout(() => j(Error('connect')), 5e3); ws.on('open', () => { clearTimeout(t); r(); }); });
    ws.send('40'); const s = Date.now(); while (ws._m.length < 2 && Date.now()-s < 5e3) await new Promise(r => setTimeout(r, 50));
    if (ws._m.length < 2) throw Error('handshake');
    ws._m.length = 0; return ws;
}
function s(ws, evt, d={}) { ws.send(`42${JSON.stringify([evt,d])}`); }
function a(ws) { if (ws._m.length) { const r=ws._m.shift(); return r.startsWith('42') ? JSON.parse(r.substring(2)) : r; } return new Promise((resolve, reject) => { const t=setTimeout(()=>reject(Error('timeout')),3e3); const h=(d)=>{clearTimeout(t);ws.removeListener('message',h);const r=d.toString();resolve(r.startsWith('42')?JSON.parse(r.substring(2)):r);};ws.on('message',h);}); }
async function w(ws, evt, ms=3000) { const st=Date.now(); while(Date.now()-st<ms) { for(let i=0;i<ws._m.length;i++){const r=ws._m[i];ws._m.splice(i,1);if(r.startsWith('42')){try{const[e,d]=JSON.parse(r.substring(2));if(e===evt)return d}catch{/* skip */}}} await new Promise(r=>setTimeout(r,50));} throw Error(`wait:${evt}`); }
async function j(ws, rid, pid, pw=null, clientCapabilities=undefined) {
    s(ws,'join_room',{roomId:rid,peerId:pid,password:pw,protocolVersion:'1.0.0',clientCapabilities});
    const [event, data] = await a(ws);
    assert.equal(event,'room_data');
    return data;
}
async function advanceEpisodeSyncToExecute(peerA, peerB, expectedTitle, expectedEpisodeId = undefined) {
    s(peerA, 'episode_sync_v2', { phase: 'start', expectedTitle, expectedEpisodeId });
    const lobby = await w(peerA, 'episode_sync_v2');
    await w(peerB, 'episode_sync_v2');
    s(peerA, 'episode_sync_v2', { phase: 'loaded', transactionId: lobby.transactionId });
    await w(peerA, 'episode_sync_v2'); await w(peerB, 'episode_sync_v2');
    s(peerB, 'episode_sync_v2', { phase: 'loaded', transactionId: lobby.transactionId });
    await w(peerA, 'episode_sync_v2'); await w(peerB, 'episode_sync_v2');
    s(peerA, 'episode_sync_v2', { phase: 'prepared', transactionId: lobby.transactionId });
    await w(peerA, 'episode_sync_v2'); await w(peerB, 'episode_sync_v2');
    s(peerB, 'episode_sync_v2', { phase: 'prepared', transactionId: lobby.transactionId });
    const executeA = await w(peerA, 'episode_sync_v2');
    const executeB = await w(peerB, 'episode_sync_v2');
    assert.equal(executeA.phase, 'execute');
    assert.equal(executeB.phase, 'execute');
    return { lobby, executeA, executeB };
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function close() { clients.forEach(w=>{try{w.close()}catch{/* ignore */}}); clients.length=0; }
// Test suite opens >10 connections/min — clear the IP connection counter so the
// connection rate limiter doesn't mask test failures (test-only, never at runtime).
function resetConnectionRate() { connectionCounts.clear(); clearRateLimitMaps(); }

try {
    process.env.ADMIN_METRICS_TOKEN = 'ws-integration-test-32chars-minimum!';
    mod = await import('../server/index.js');
    await mod.startServer(0,'127.0.0.1');
    port = mod.httpServer.address().port;

    // --- Pool: 2 peers in 1 room, test everything ---
    const rid = 't-'+Date.now();
    const p1 = await c(), p2 = await c(), p3 = await c();

    // Room + join
    await j(p1, rid, 'a'); await j(p2, rid, 'b'); await j(p3, rid, 'c');
    p1._m.length = p2._m.length = p3._m.length = 0;

    // Relay
    s(p1,'play',{currentTime:10}); await w(p2,'play');
    s(p1,'pause',{currentTime:20}); await w(p2,'pause');
    s(p1,'seek',{currentTime:30}); await w(p2,'seek');

    // Force Sync
    s(p1,'force_sync_prepare',{targetTime:0}); await w(p2,'force_sync_prepare');
    s(p1,'force_sync_ack',{}); await w(p2,'force_sync_ack');
    s(p1,'force_sync_execute',{}); await w(p2,'force_sync_execute');

    // EVENT_ACK
    s(p2,'event_ack',{targetId:'a',actionTimestamp:Date.now()}); await w(p1,'event_ack');

    // Lobby
    s(p1,'episode_lobby',{expectedTitle:'S01E01'});
    await w(p2,'episode_lobby'); await w(p3,'episode_lobby');
    s(p3,'episode_lobby',{expectedTitle:'S01E02'});
    const authoritativeLobby = await w(p3, 'episode_lobby');
    assert.equal(authoritativeLobby.authoritative, true,
        'competing initiator receives an authoritative lobby correction');
    assert.equal(authoritativeLobby.expectedTitle, 'S01E01');
    assert.deepEqual(authoritativeLobby.readyPeers, ['a']);
    let competingLobbyDropped = false;
    try { await w(p2, 'episode_lobby', 500); } catch { competingLobbyDropped = true; }
    assert.ok(competingLobbyDropped, 'relay drops a competing lobby while one is active');
    assert.equal(mod.rooms.get(rid).activeLobby.expectedTitle, 'S01E01');

    s(p3,'episode_ready',{expectedTitle:'S01E02',title:'S01E02'});
    let staleReadyDropped = false;
    try { await w(p2, 'episode_ready', 500); } catch { staleReadyDropped = true; }
    assert.ok(staleReadyDropped, 'relay drops ready frames for an obsolete lobby');
    assert.deepEqual(mod.rooms.get(rid).activeLobby.readyPeers, ['a']);

    // Missing expectedTitle remains accepted for old-extension compatibility.
    s(p2,'episode_ready',{title:'S01E01'}); await w(p1,'episode_ready');
    assert.deepEqual(mod.rooms.get(rid).activeLobby.readyPeers, ['a', 'b']);

    s(p3,'leave_room',{}); await w(p1,'peer_status');
    assert.equal(mod.rooms.get(rid).activeLobby.expectedTitle, 'S01E01',
        'an unrelated departure does not dissolve a lobby with two peers left');
    p1._m.length = p2._m.length = 0;

    // Leave
    s(p1,'leave_room',{}); const [ev,d]=await a(p2); assert.equal(ev,'peer_status');assert.equal(d.status,'left');

    close();
    resetConnectionRate();

    // --- Combined reconnect model: compacted new-client intent over legacy wire ---
    // The queue is entirely client-side. Feed its materialized PLAY/PAUSE/SEEK
    // frames through the real relay and an old-client-like receiver to prove the
    // optimization needs no new event, capability or ACK.
    const coalescedRid = 'coalesced-media-'+Date.now();
    const legacyReceiver = await c(), coalescingSender = await c();
    await j(legacyReceiver, coalescedRid, 'legacy-receiver');
    await j(coalescingSender, coalescedRid, 'coalesce-sender', null, ['chat-v1', 'media-state-v1']);
    legacyReceiver._m.length = coalescingSender._m.length = 0;

    s(legacyReceiver, 'play', { currentTime: 100, seq: 1, actionTimestamp: 1 });
    await w(coalescingSender, 'play');
    const canonicalBeforeReplay = { ...mod.rooms.get(coalescedRid).mediaState };

    let compactedQueue = enqueueQueuedEvent([], 'play', {
        currentTime: 500,
        seq: 10,
        actionTimestamp: 10
    }, { roomId: coalescedRid }).queue;
    compactedQueue = reserveLatestMediaIntentSequence(compactedQueue, coalescedRid, 11).queue;
    for (const [targetTime, seq] of [[540, 12], [600, 13]]) {
        compactedQueue = enqueueQueuedEvent(compactedQueue, 'seek', {
            currentTime: targetTime,
            targetTime,
            seq,
            actionTimestamp: seq
        }, { roomId: coalescedRid }).queue;
    }
    compactedQueue = enqueueQueuedEvent(compactedQueue, 'pause', {
        currentTime: 605,
        seq: 14,
        actionTimestamp: 14
    }, { roomId: coalescedRid }).queue;
    assert.equal(compactedQueue.length, 1, 'offline playback burst is one logical queue entry');
    const replayFrames = materializeMediaIntent(compactedQueue[0]);
    assert.deepEqual(replayFrames.map(frame => frame.event), ['seek', 'pause'],
        'compacted intent uses only the minimum existing legacy events');

    const legacyReplayPayloads = [];
    for (const frame of replayFrames) {
        s(coalescingSender, frame.event, frame.data);
        legacyReplayPayloads.push([frame.event, await w(legacyReceiver, frame.event)]);
    }
    assert.equal(legacyReplayPayloads[0][1].targetTime, 605);
    assert.equal(legacyReplayPayloads[1][1].currentTime, 605);
    for (const [event, payload] of legacyReplayPayloads) {
        assert.ok(event === 'seek' || event === 'pause');
        assert.equal(payload.mediaState, undefined);
        assert.equal(payload.revision, undefined);
    }
    const canonicalAfterReplay = mod.rooms.get(coalescedRid).mediaState;
    assert.equal(canonicalAfterReplay.revision, canonicalBeforeReplay.revision + replayFrames.length);
    assert.equal(canonicalAfterReplay.playbackState, 'paused');
    assert.equal(canonicalAfterReplay.currentTime, 605);
    assert.equal(canonicalAfterReplay.updatedBy, 'coalesce-sender');

    const coalescedLateJoiner = await c();
    const coalescedLateRoom = await j(coalescedLateJoiner, coalescedRid, 'coalesced-late');
    assert.equal(coalescedLateRoom.mediaState.revision, canonicalAfterReplay.revision);
    assert.equal(coalescedLateRoom.mediaState.playbackState, 'paused');
    assert.equal(coalescedLateRoom.mediaState.currentTime, 605);
    assert.equal(coalescedLateRoom.mediaState.updatedBy, 'coalesce-sender');
    // --- Stale peer reaper: solo invite grace, ping liveness, multi-peer pruning & clean rejoin ---
    const staleClient = await c();
    const staleRoomId = 'stale-'+Date.now();
    await j(staleClient, staleRoomId, 'stale-peer');
    staleClient._m.length = 0;
    const staleRoom = mod.rooms.get(staleRoomId);
    const stalePeerEntry = staleRoom.peerData.values().next().value;

    // 1. Solo peer waiting 10 minutes (past the 5m multi-peer cutoff, within
    //    the 2h room TTL) must NOT be evicted.
    stalePeerEntry.lastSeen = Date.now() - (10 * 60 * 1000);
    staleRoom.lastActivity = Date.now() - (10 * 60 * 1000);
    mod.cleanupInactiveRooms(Date.now());
    await delay(50);
    assert.equal(mod.rooms.has(staleRoomId), true, 'solo peer waiting 10m is kept in room');
    assert.deepEqual(staleClient._m, [], 'solo peer receives no timeout error within room TTL');

    // 2. Server-echo PING refreshes peerData.lastSeen without extending room.lastActivity.
    const activityBeforePing = staleRoom.lastActivity;
    const seenBeforePing = stalePeerEntry.lastSeen;
    s(staleClient, 'ping', { t: Date.now() });
    await w(staleClient, 'pong');
    assert.ok(stalePeerEntry.lastSeen > seenBeforePing, 'PING refreshes peer lastSeen');
    assert.equal(staleRoom.lastActivity, activityBeforePing, 'PING does not extend room lastActivity');

    // 3. When a second peer joins a solo room whose host had an old lastSeen,
    //    the waiting host gets a fresh grace window so an immediate sweep does
    //    not evict them before their next PING/PEER_STATUS lands.
    const joiningFriend = await c();
    stalePeerEntry.lastSeen = Date.now() - (10 * 60 * 1000);
    await j(joiningFriend, staleRoomId, 'joining-friend');
    staleClient._m.length = 0;
    mod.cleanupInactiveRooms(Date.now());
    await delay(50);
    assert.equal(staleRoom.peers.size, 2, 'waiting host survives immediate reaper sweep when friend joins');
    assert.deepEqual(staleClient._m, [], 'waiting host is not evicted on solo->multi transition');

    // 4. Multi-peer room still prunes a truly silent peer after 5 minutes.
    joiningFriend._m.length = 0;
    stalePeerEntry.lastSeen = Date.now() - (10 * 60 * 1000);
    mod.cleanupInactiveRooms(Date.now());
    const [multiStaleEvent, multiStaleData] = await a(staleClient);
    assert.equal(multiStaleEvent, 'error');
    assert.equal(multiStaleData.code, 'peer_timed_out');
    assert.equal(multiStaleData.message, 'Removed from room after inactivity');
    const friendLeftNotice = await w(joiningFriend, 'peer_status');
    assert.equal(friendLeftNotice.status, 'left');
    assert.equal(friendLeftNotice.peerId, 'stale-peer');
    assert.equal(mod.rooms.has(staleRoomId), true, 'active friend remains after silent peer is pruned');
    assert.equal(staleRoom.peers.size, 1, 'only active friend remains in room');

    // 5. Solo peer past the 2h room TTL is pruned cleanly and can rejoin.
    const remainingEntry = staleRoom.peerData.values().next().value;
    joiningFriend._m.length = 0;
    remainingEntry.lastSeen = 1;
    mod.cleanupInactiveRooms(Date.now());
    const [staleEvent, staleData] = await a(joiningFriend);
    assert.equal(staleEvent, 'error');
    assert.equal(staleData.code, 'peer_timed_out');
    assert.equal(staleData.message, 'Removed from room after inactivity');
    assert.equal(mod.rooms.has(staleRoomId), false, 'stale peer room is deleted');
    staleClient._m.length = 0;
    await j(staleClient, staleRoomId, 'stale-peer');
    assert.equal(mod.rooms.has(staleRoomId), true, 'stale peer can rejoin cleanly');
    close();
    resetConnectionRate();

    // --- Capabilities: ROOM_DATA advertises server features for client detection ---
    const capClient = await c();
    s(capClient, 'join_room', { roomId: 'cap-'+Date.now(), peerId: 'capp', protocolVersion: '1.0.0' });
    const [capEv, capData] = await a(capClient);
    assert.equal(capEv, 'room_data');
    assert.ok(Array.isArray(capData.capabilities) && capData.capabilities.includes('host-control'),
        'ROOM_DATA advertises the host-control capability');
    assert.ok(capData.capabilities.includes('chat'), 'ROOM_DATA advertises the chat capability');
    assert.ok(capData.capabilities.includes('chat-v1'), 'ROOM_DATA advertises the versioned chat capability');
    assert.ok(capData.capabilities.includes('media-state-v1'), 'ROOM_DATA advertises canonical media state v1');
    assert.ok(capData.capabilities.includes('episode-sync-v2'), 'ROOM_DATA advertises Episode Sync v2');
    assert.ok(capData.capabilities.includes('scheduled-start'), 'ROOM_DATA advertises scheduled-start');
    assert.equal(capData.scheduledStart, null, 'a new room starts with no scheduled countdown');
    assert.equal(capData.mediaState, null, 'a new room starts without invented canonical media state');
    assert.equal(capData.chatHistory, undefined, 'ROOM_DATA never contains chat history');
    close();
    resetConnectionRate();

    // --- Scheduled Start / Countdown: broadcast, late-join snapshot, host-only gate, cancel ---
    const schedRid = 'sched-'+Date.now();
    const schedHost = await c(), schedGuest = await c();
    await j(schedHost, schedRid, 'sched-host');
    await j(schedGuest, schedRid, 'sched-guest');
    schedHost._m.length = schedGuest._m.length = 0;

    s(schedHost, 'scheduled_start', { remainingMs: 60000, label: 'LotR Extended' });
    const hostSched = await w(schedHost, 'scheduled_start');
    const guestSched = await w(schedGuest, 'scheduled_start');
    assert.equal(hostSched.label, 'LotR Extended');
    assert.equal(guestSched.initiatorPeerId, 'sched-host');
    assert.ok(guestSched.remainingMs > 50000 && guestSched.remainingMs <= 60000);

    // Late joiner receives live scheduledStart snapshot in ROOM_DATA.
    const schedLate = await c();
    const schedLateRoomData = await j(schedLate, schedRid, 'sched-late');
    assert.ok(schedLateRoomData.scheduledStart && schedLateRoomData.scheduledStart.label === 'LotR Extended',
        'late joiner receives active scheduledStart');

    // Host-only blocks guest from overwriting or cancelling the countdown.
    s(schedHost, 'set_control_mode', { controlMode: 'host-only' });
    await w(schedGuest, 'control_mode');
    schedHost._m.length = schedGuest._m.length = 0;
    s(schedGuest, 'scheduled_start', { remainingMs: 90000, label: 'Evil' });
    s(schedGuest, 'scheduled_start_cancel', {});
    await delay(60);
    assert.equal(mod.rooms.get(schedRid).scheduledStart.label, 'LotR Extended',
        'host-only mode blocks guest countdown override and cancel');

    // Authorized host cancel broadcasts to everyone and clears room state.
    s(schedHost, 'scheduled_start_cancel', {});
    const guestCancel = await w(schedGuest, 'scheduled_start_cancel');
    assert.equal(guestCancel.senderId, 'sched-host');
    assert.equal(mod.rooms.get(schedRid).scheduledStart, null, 'cancel clears server scheduledStart');
    close();
    resetConnectionRate();

    // --- Episode Sync v2: relay-owned transaction, exact participants, no timeout execute ---
    const episodeCaps = ['chat-v1', 'media-state-v1', 'episode-sync-v2'];
    const episodeRid = 'episode-v2-'+Date.now();
    const episodeA = await c(), episodeB = await c();
    await j(episodeA, episodeRid, 'episode-a', null, episodeCaps);
    await j(episodeB, episodeRid, 'episode-b', null, episodeCaps);
    episodeA._m.length = episodeB._m.length = 0;

    s(episodeA, 'episode_sync_v2', {
        phase: 'start',
        expectedTitle: 'S01E06 - Visiting Ours',
        expectedEpisodeId: 's01e06'
    });
    const episodeLobbyA = await w(episodeA, 'episode_sync_v2');
    const episodeLobbyB = await w(episodeB, 'episode_sync_v2');
    assert.equal(episodeLobbyA.phase, 'lobby');
    assert.equal(episodeLobbyA.transactionId, episodeLobbyB.transactionId);
    assert.deepEqual(episodeLobbyA.participants, ['episode-a', 'episode-b']);
    assert.deepEqual(episodeLobbyA.loadedPeers, [], 'initiator is not pre-marked loaded');
    assert.equal(episodeLobbyA.expectedEpisodeId, 'S01E06');
    assert.ok(episodeLobbyA.remainingMs > 0 && episodeLobbyA.remainingMs <= EPISODE_SYNC_V2_LOAD_TIMEOUT);
    assert.ok(episodeLobbyA.remainingMs > 299_000,
        'v2 loading advertises the 300s (5m) deadline');
    assert.equal(episodeLobbyA.deadlineAt, undefined, 'relay wall clock is not exposed to clients');
    const episodeTxId = episodeLobbyA.transactionId;

    s(episodeB, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S99E99' });
    const competingEpisodeStart = await w(episodeB, 'episode_sync_v2');
    assert.equal(competingEpisodeStart.transactionId, episodeTxId);
    assert.equal(competingEpisodeStart.expectedTitle, 'S01E06 - Visiting Ours');
    let competingEpisodeBroadcast = false;
    try { await w(episodeA, 'episode_sync_v2', 300); competingEpisodeBroadcast = true; } catch { /* expected */ }
    assert.equal(competingEpisodeBroadcast, false, 'competing start only receives authoritative correction');

    s(episodeA, 'episode_sync_v2', { phase: 'loaded', transactionId: 'stale-transaction' });
    await delay(100);
    assert.deepEqual(mod.rooms.get(episodeRid).episodeSyncV2.loadedPeers, [], 'stale transaction frame is ignored');

    s(episodeA, 'episode_sync_v2', { phase: 'loaded', transactionId: episodeTxId });
    const loadedA = await w(episodeA, 'episode_sync_v2');
    await w(episodeB, 'episode_sync_v2');
    assert.equal(loadedA.phase, 'lobby');
    assert.deepEqual(loadedA.loadedPeers, ['episode-a']);
    s(episodeA, 'episode_sync_v2', { phase: 'loaded', transactionId: episodeTxId });
    let duplicateLoadedRelayed = false;
    try { await w(episodeB, 'episode_sync_v2', 300); duplicateLoadedRelayed = true; } catch { /* expected */ }
    assert.equal(duplicateLoadedRelayed, false, 'duplicate loaded is idempotent');

    s(episodeB, 'episode_sync_v2', { phase: 'loaded', transactionId: episodeTxId });
    const prepareA = await w(episodeA, 'episode_sync_v2');
    const prepareB = await w(episodeB, 'episode_sync_v2');
    assert.equal(prepareA.phase, 'prepare');
    assert.equal(prepareB.phase, 'prepare');
    assert.deepEqual(prepareA.loadedPeers, ['episode-a', 'episode-b']);
    assert.deepEqual(prepareA.preparedPeers, []);

    s(episodeA, 'episode_sync_v2', { phase: 'prepared', transactionId: episodeTxId });
    const onePrepared = await w(episodeB, 'episode_sync_v2');
    await w(episodeA, 'episode_sync_v2');
    assert.equal(onePrepared.phase, 'prepare');
    assert.deepEqual(onePrepared.preparedPeers, ['episode-a']);
    s(episodeA, 'episode_sync_v2', { phase: 'prepared', transactionId: episodeTxId });
    let duplicatePreparedRelayed = false;
    try { await w(episodeB, 'episode_sync_v2', 300); duplicatePreparedRelayed = true; } catch { /* expected */ }
    assert.equal(duplicatePreparedRelayed, false, 'duplicate prepared is idempotent');

    s(episodeB, 'episode_sync_v2', { phase: 'prepared', transactionId: episodeTxId });
    const executeA = await w(episodeA, 'episode_sync_v2');
    const executeB = await w(episodeB, 'episode_sync_v2');
    assert.equal(executeA.phase, 'execute');
    assert.equal(executeB.phase, 'execute');
    assert.equal(mod.rooms.get(episodeRid).episodeSyncV2.phase, 'executing');
    assert.equal(mod.rooms.get(episodeRid).mediaState, null,
        'canonical playing is not committed before every execute ACK');
    let duplicateExecute = false;
    try { await w(episodeB, 'episode_sync_v2', 300); duplicateExecute = true; } catch { /* expected */ }
    assert.equal(duplicateExecute, false, 'execute is emitted exactly once');

    s(episodeA, 'episode_sync_v2', { phase: 'executed', transactionId: episodeTxId });
    await delay(50);
    assert.deepEqual(mod.rooms.get(episodeRid).episodeSyncV2.executedPeers, ['episode-a']);
    assert.equal(mod.rooms.get(episodeRid).mediaState, null,
        'one execute ACK cannot complete the room');
    s(episodeA, 'episode_sync_v2', { phase: 'executed', transactionId: episodeTxId });
    await delay(50);
    assert.deepEqual(mod.rooms.get(episodeRid).episodeSyncV2.executedPeers, ['episode-a'],
        'duplicate execute ACK is idempotent');
    s(episodeB, 'episode_sync_v2', { phase: 'executed', transactionId: episodeTxId });
    const completeA = await w(episodeA, 'episode_sync_v2');
    const completeB = await w(episodeB, 'episode_sync_v2');
    assert.equal(completeA.phase, 'complete');
    assert.equal(completeB.phase, 'complete');
    assert.deepEqual(completeA.executedPeers, ['episode-a', 'episode-b']);
    assert.equal(completeA.remainingMs, 0);
    assert.equal(mod.rooms.get(episodeRid).episodeSyncV2, null);
    assert.equal(mod.rooms.get(episodeRid).mediaState.playbackState, 'playing');
    assert.equal(mod.rooms.get(episodeRid).mediaState.currentTime, 0);

    s(episodeA, 'episode_sync_v2', {
        phase: 'start',
        expectedTitle: 'S01E07',
        expectedEpisodeId: '<script>S01E07'
    });
    const sanitizedEpisodeLobby = await w(episodeA, 'episode_sync_v2');
    await w(episodeB, 'episode_sync_v2');
    assert.equal(sanitizedEpisodeLobby.expectedEpisodeId, null,
        'invalid episode identity is removed instead of reflected');
    s(episodeA, 'episode_sync_v2', {
        phase: 'cancel',
        transactionId: sanitizedEpisodeLobby.transactionId
    });
    await w(episodeA, 'episode_sync_v2'); await w(episodeB, 'episode_sync_v2');
    close();
    resetConnectionRate();

    // Mixed rooms degrade safely: no v2 transaction and no unknown frame to legacy.
    const mixedEpisodeRid = 'episode-mixed-'+Date.now();
    const mixedEpisodeNew = await c(), mixedEpisodeOld = await c();
    await j(mixedEpisodeNew, mixedEpisodeRid, 'episode-new', null, episodeCaps);
    await j(mixedEpisodeOld, mixedEpisodeRid, 'episode-old');
    mixedEpisodeNew._m.length = mixedEpisodeOld._m.length = 0;
    s(mixedEpisodeNew, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S01E07' });
    const mixedEpisodeCancel = await w(mixedEpisodeNew, 'episode_sync_v2');
    assert.equal(mixedEpisodeCancel.phase, 'cancel');
    assert.equal(mixedEpisodeCancel.reason, 'capability_mismatch');
    assert.equal(mod.rooms.get(mixedEpisodeRid).episodeSyncV2, null);
    let legacySawV2 = false;
    try { await w(mixedEpisodeOld, 'episode_sync_v2', 300); legacySawV2 = true; } catch { /* expected */ }
    assert.equal(legacySawV2, false, 'legacy peer receives no v2 frame');
    close();
    resetConnectionRate();

    // Failure/manual intent cancel the barrier; host-only authorization is
    // evaluated at START and never delegated to clients.
    const episodeAbortRid = 'episode-abort-'+Date.now();
    const episodeAbortA = await c(), episodeAbortB = await c();
    await j(episodeAbortA, episodeAbortRid, 'abort-a', null, episodeCaps);
    await j(episodeAbortB, episodeAbortRid, 'abort-b', null, episodeCaps);
    episodeAbortA._m.length = episodeAbortB._m.length = 0;
    s(episodeAbortA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E01' });
    const failedLobby = await w(episodeAbortA, 'episode_sync_v2');
    await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortB, 'episode_sync_v2', {
        phase: 'failed',
        transactionId: failedLobby.transactionId,
        reason: 'pause_failed'
    });
    const failedCancelA = await w(episodeAbortA, 'episode_sync_v2');
    const failedCancelB = await w(episodeAbortB, 'episode_sync_v2');
    assert.equal(failedCancelA.reason, 'peer_failed');
    assert.equal(failedCancelB.failedPeerId, 'abort-b');

    s(episodeAbortA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E02' });
    await w(episodeAbortA, 'episode_sync_v2'); await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortA, 'play', { currentTime: 2, seq: 1 });
    const loadingPlayB = await w(episodeAbortB, 'play');
    assert.equal(loadingPlayB.currentTime, 2);
    assert.equal(mod.rooms.get(episodeAbortRid).episodeSyncV2.phase, 'loading',
        'raw source-swap playback does not cancel the loading barrier');
    s(episodeAbortA, 'episode_sync_v2', {
        phase: 'cancel',
        transactionId: mod.rooms.get(episodeAbortRid).episodeSyncV2.transactionId
    });
    const explicitCancelA = await w(episodeAbortA, 'episode_sync_v2');
    const explicitCancelB = await w(episodeAbortB, 'episode_sync_v2');
    assert.equal(explicitCancelA.reason, 'peer_cancelled');
    assert.equal(explicitCancelB.reason, 'peer_cancelled');
    assert.equal(mod.rooms.get(episodeAbortRid).episodeSyncV2, null);

    s(episodeAbortA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E02-MANUAL' });
    await w(episodeAbortA, 'episode_sync_v2'); await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortA, 'pause', { currentTime: 3, seq: 2, episodeSyncIntent: 'manual' });
    const loadingManualCancelA = await w(episodeAbortA, 'episode_sync_v2');
    const loadingManualCancelB = await w(episodeAbortB, 'episode_sync_v2');
    const loadingManualPauseB = await w(episodeAbortB, 'pause');
    assert.equal(loadingManualCancelA.reason, 'superseded');
    assert.equal(loadingManualCancelB.reason, 'superseded');
    assert.equal(loadingManualPauseB.currentTime, 3);
    assert.equal(mod.rooms.get(episodeAbortRid).episodeSyncV2, null,
        'an explicitly classified manual action supersedes loading');

    s(episodeAbortA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E03' });
    const prepareLobby = await w(episodeAbortA, 'episode_sync_v2');
    await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortA, 'episode_sync_v2', { phase: 'loaded', transactionId: prepareLobby.transactionId });
    await w(episodeAbortA, 'episode_sync_v2'); await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortB, 'episode_sync_v2', { phase: 'loaded', transactionId: prepareLobby.transactionId });
    await w(episodeAbortA, 'episode_sync_v2'); await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortA, 'pause', { currentTime: 0, seq: 3 });
    const prepareCancelA = await w(episodeAbortA, 'episode_sync_v2');
    const prepareCancelB = await w(episodeAbortB, 'episode_sync_v2');
    const preparePauseB = await w(episodeAbortB, 'pause');
    assert.equal(prepareCancelA.reason, 'superseded');
    assert.equal(prepareCancelB.reason, 'superseded');
    assert.equal(preparePauseB.currentTime, 0);

    s(episodeAbortA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E04' });
    await w(episodeAbortA, 'episode_sync_v2'); await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortA, 'force_sync_prepare', { targetTime: 44, seq: 4 });
    const forceCancelA = await w(episodeAbortA, 'episode_sync_v2');
    const forceCancelB = await w(episodeAbortB, 'episode_sync_v2');
    const forcePrepareB = await w(episodeAbortB, 'force_sync_prepare');
    assert.equal(forceCancelA.reason, 'superseded');
    assert.equal(forceCancelB.reason, 'superseded');
    assert.equal(forcePrepareB.targetTime, 44);
    assert.equal(mod.rooms.get(episodeAbortRid).episodeSyncV2, null);
    s(episodeAbortA, 'force_sync_execute', { seq: 5 });
    await w(episodeAbortB, 'force_sync_execute');

    s(episodeAbortA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E05' });
    await w(episodeAbortA, 'episode_sync_v2'); await w(episodeAbortB, 'episode_sync_v2');
    s(episodeAbortB, 'peer_status', { status: 'heartbeat', desynced: true });
    const desyncCancelA = await w(episodeAbortA, 'episode_sync_v2');
    const desyncCancelB = await w(episodeAbortB, 'episode_sync_v2');
    assert.equal(desyncCancelA.reason, 'participant_desynced');
    assert.equal(desyncCancelB.failedPeerId, 'abort-b');
    assert.equal(mod.rooms.get(episodeAbortRid).episodeSyncV2, null);

    const abortRoom = mod.rooms.get(episodeAbortRid);
    abortRoom.controlMode = 'host-only';
    abortRoom.controllers = new Set(['abort-a']);
    s(episodeAbortB, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S02E06' });
    const guestStartCancel = await w(episodeAbortB, 'episode_sync_v2');
    assert.equal(guestStartCancel.reason, 'not_controller');
    assert.equal(abortRoom.episodeSyncV2, null);
    close();
    resetConnectionRate();

    // Membership is frozen: every successful late join or reconnect cancels
    // instead of reusing ACKs from a stale participant/socket snapshot.
    const frozenRid = 'episode-frozen-'+Date.now();
    const frozenA = await c(), frozenB = await c();
    await j(frozenA, frozenRid, 'frozen-a', null, episodeCaps);
    await j(frozenB, frozenRid, 'frozen-b', null, episodeCaps);
    frozenA._m.length = frozenB._m.length = 0;
    s(frozenA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S01E08' });
    const frozenLobbyA = await w(frozenA, 'episode_sync_v2');
    await w(frozenB, 'episode_sync_v2');
    const frozenLate = await c();
    const frozenLateRoom = await j(frozenLate, frozenRid, 'frozen-late');
    assert.equal(frozenLateRoom.episodeSyncV2, null);
    assert.deepEqual(frozenLobbyA.participants, ['frozen-a', 'frozen-b']);
    const lateCancelA = await w(frozenA, 'episode_sync_v2');
    const lateCancelB = await w(frozenB, 'episode_sync_v2');
    assert.equal(lateCancelA.reason, 'membership_changed');
    assert.equal(lateCancelB.reason, 'membership_changed');
    assert.equal(mod.rooms.get(frozenRid).episodeSyncV2, null);

    s(frozenLate, 'leave_room', {});
    await w(frozenA, 'peer_status');
    await w(frozenB, 'peer_status');
    frozenA._m.length = frozenB._m.length = 0;
    s(frozenA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S01E08' });
    await w(frozenA, 'episode_sync_v2');
    await w(frozenB, 'episode_sync_v2');
    const frozenBRejoin = await c();
    const rejoinRoom = await j(frozenBRejoin, frozenRid, 'frozen-b', null, episodeCaps);
    assert.equal(rejoinRoom.episodeSyncV2, null);
    const rejoinCancelA = await w(frozenA, 'episode_sync_v2');
    assert.equal(rejoinCancelA.reason, 'membership_changed');
    assert.equal(rejoinCancelA.failedPeerId, 'frozen-b');
    assert.equal(mod.rooms.get(frozenRid).episodeSyncV2, null);
    close();
    resetConnectionRate();

    // Departure and deadline are cancellation-only; neither can emit execute.
    const cancelRid = 'episode-cancel-'+Date.now();
    const cancelA = await c(), cancelB = await c();
    await j(cancelA, cancelRid, 'cancel-a', null, episodeCaps);
    await j(cancelB, cancelRid, 'cancel-b', null, episodeCaps);
    cancelA._m.length = cancelB._m.length = 0;
    s(cancelA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S01E09' });
    const cancelLobby = await w(cancelA, 'episode_sync_v2');
    await w(cancelB, 'episode_sync_v2');
    mod.rooms.get(cancelRid).episodeSyncV2.deadlineAt = 1;
    mod.expireEpisodeSyncV2Transactions(Date.now());
    const timeoutCancelA = await w(cancelA, 'episode_sync_v2');
    const timeoutCancelB = await w(cancelB, 'episode_sync_v2');
    assert.equal(timeoutCancelA.phase, 'cancel');
    assert.equal(timeoutCancelA.reason, 'load_timeout');
    assert.equal(timeoutCancelB.phase, 'cancel');
    assert.equal(mod.rooms.get(cancelRid).episodeSyncV2, null);

    const failedExecute = await advanceEpisodeSyncToExecute(cancelA, cancelB, 'S01E10', 'S01E10');
    s(cancelB, 'episode_sync_v2', {
        phase: 'failed_execute',
        transactionId: failedExecute.lobby.transactionId
    });
    const failedExecuteCancelA = await w(cancelA, 'episode_sync_v2');
    const failedExecuteCancelB = await w(cancelB, 'episode_sync_v2');
    assert.equal(failedExecuteCancelA.reason, 'execute_failed');
    assert.equal(failedExecuteCancelB.failedPeerId, 'cancel-b');
    assert.equal(failedExecuteCancelA.settlePlaybackState, 'paused');
    assert.equal(failedExecuteCancelA.targetTime, 0);
    assert.equal(mod.rooms.get(cancelRid).mediaState.playbackState, 'paused');
    assert.equal(mod.rooms.get(cancelRid).mediaState.currentTime, 0);

    const executeTimeout = await advanceEpisodeSyncToExecute(cancelA, cancelB, 'S01E11', 'S01E11');
    mod.rooms.get(cancelRid).episodeSyncV2.deadlineAt = 1;
    mod.expireEpisodeSyncV2Transactions(Date.now());
    const executeTimeoutCancelA = await w(cancelA, 'episode_sync_v2');
    const executeTimeoutCancelB = await w(cancelB, 'episode_sync_v2');
    assert.equal(executeTimeoutCancelA.reason, 'execute_timeout');
    assert.equal(executeTimeoutCancelB.settlePlaybackState, 'paused');
    assert.equal(executeTimeoutCancelA.transactionId, executeTimeout.lobby.transactionId);
    assert.equal(mod.rooms.get(cancelRid).episodeSyncV2, null);
    assert.equal(mod.rooms.get(cancelRid).mediaState.playbackState, 'paused');

    s(cancelA, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S01E12' });
    const departureLobby = await w(cancelA, 'episode_sync_v2'); await w(cancelB, 'episode_sync_v2');
    assert.notEqual(cancelLobby.transactionId, departureLobby.transactionId, 'new transaction receives a fresh identity');
    s(cancelB, 'leave_room', {});
    const departureCancel = await w(cancelA, 'episode_sync_v2');
    assert.equal(departureCancel.phase, 'cancel');
    assert.equal(departureCancel.reason, 'participant_left');
    assert.equal(departureCancel.failedPeerId, 'cancel-b');
    assert.equal(mod.rooms.get(cancelRid).episodeSyncV2, null);
    close();
    resetConnectionRate();

    // Origin/main compatibility: legacy clients did not distinguish automatic
    // and manual Force Sync. A non-lobby-owner command must therefore keep its
    // historical relay semantics instead of being silently discarded.
    const legacyEpisodeRid = 'episode-legacy-compat-'+Date.now();
    const legacyEpisodeA = await c(), legacyEpisodeB = await c();
    await j(legacyEpisodeA, legacyEpisodeRid, 'legacy-a');
    await j(legacyEpisodeB, legacyEpisodeRid, 'legacy-b');
    legacyEpisodeA._m.length = legacyEpisodeB._m.length = 0;
    s(legacyEpisodeA, 'episode_lobby', { expectedTitle: 'S01E11' });
    await w(legacyEpisodeB, 'episode_lobby');
    s(legacyEpisodeB, 'force_sync_prepare', { targetTime: 17 });
    const nonOwnerPrepare = await w(legacyEpisodeA, 'force_sync_prepare');
    assert.equal(nonOwnerPrepare.targetTime, 17);
    s(legacyEpisodeB, 'force_sync_execute', {});
    await w(legacyEpisodeA, 'force_sync_execute');
    assert.equal(mod.rooms.get(legacyEpisodeRid).mediaState.currentTime, 17);
    close();
    resetConnectionRate();

    // --- Mixed-version rollout: pre-media-state extension + current extension ---
    // Legacy intentionally omits clientCapabilities entirely and uses only the
    // pre-feature JOIN/PLAY/PAUSE/SEEK/Force Sync wire contract. The current
    // Current clients additionally advertise that they maintain canonical state
    // while solo. Recovery itself remains relay-gated and legacy clients still
    // omit clientCapabilities entirely.
    const mixedMediaRid = 'mixed-media-'+Date.now();
    const legacyMedia = await c(), currentMedia = await c();
    const legacyRoomData = await j(legacyMedia, mixedMediaRid, 'legacy-media');
    const currentRoomData = await j(currentMedia, mixedMediaRid, 'current-media', null, ['chat-v1', 'media-state-v1']);
    assert.equal(legacyRoomData.roomId, mixedMediaRid, 'legacy ROOM_DATA keeps roomId type/meaning');
    assert.ok(Array.isArray(legacyRoomData.peers), 'legacy ROOM_DATA keeps peers array');
    assert.equal(typeof legacyRoomData.controlMode, 'string', 'legacy ROOM_DATA keeps controlMode type');
    assert.ok(Array.isArray(legacyRoomData.controllers), 'legacy ROOM_DATA keeps controllers array');
    assert.equal(legacyRoomData.mediaState, null, 'new ROOM_DATA field is additive and initially null');
    assert.ok(currentRoomData.capabilities.includes('media-state-v1'), 'current client sees relay capability');
    legacyMedia._m.length = currentMedia._m.length = 0;

    const assertUnchangedMediaWire = (payload, label) => {
        for (const field of ['revision', 'mediaState', 'updatedAt', 'updatedBy']) {
            assert.equal(payload[field], undefined, `${label} does not add canonical field ${field}`);
        }
    };

    // Legacy -> current: ordinary live relay is unchanged while internal state advances.
    s(legacyMedia, 'play', { currentTime: 100, seq: 1, actionTimestamp: 1001 });
    const legacyPlayRelay = await w(currentMedia, 'play');
    assert.equal(legacyPlayRelay.currentTime, 100);
    assert.equal(legacyPlayRelay.senderId, 'legacy-media');
    assertUnchangedMediaWire(legacyPlayRelay, 'legacy PLAY relay');
    assert.deepEqual(mod.rooms.get(mixedMediaRid).mediaState, {
        revision: 1,
        playbackState: 'playing',
        currentTime: 100,
        updatedAt: mod.rooms.get(mixedMediaRid).mediaState.updatedAt,
        updatedBy: 'legacy-media'
    }, 'legacy PLAY canonicalizes without a media-state client capability');

    s(legacyMedia, 'seek', { currentTime: 1200, targetTime: 1200, seq: 2, actionTimestamp: 1002 });
    const legacySeekRelay = await w(currentMedia, 'seek');
    assert.equal(legacySeekRelay.currentTime, 1200);
    assert.equal(legacySeekRelay.targetTime, 1200);
    assertUnchangedMediaWire(legacySeekRelay, 'legacy SEEK relay');
    assert.deepEqual(mod.rooms.get(mixedMediaRid).mediaState, {
        revision: 2,
        playbackState: 'playing',
        currentTime: 1200,
        updatedAt: mod.rooms.get(mixedMediaRid).mediaState.updatedAt,
        updatedBy: 'legacy-media'
    });

    s(legacyMedia, 'pause', { currentTime: 1200, seq: 3, actionTimestamp: 1003 });
    const legacyPauseRelay = await w(currentMedia, 'pause');
    assert.equal(legacyPauseRelay.currentTime, 1200);
    assertUnchangedMediaWire(legacyPauseRelay, 'legacy PAUSE relay');
    assert.deepEqual(mod.rooms.get(mixedMediaRid).mediaState, {
        revision: 3,
        playbackState: 'paused',
        currentTime: 1200,
        updatedAt: mod.rooms.get(mixedMediaRid).mediaState.updatedAt,
        updatedBy: 'legacy-media'
    });

    // Current -> legacy: old receive path sees the same ordinary events and fields.
    s(currentMedia, 'play', { currentTime: 1300, seq: 1, actionTimestamp: 2001 });
    const currentPlayRelay = await w(legacyMedia, 'play');
    assert.equal(currentPlayRelay.currentTime, 1300);
    assertUnchangedMediaWire(currentPlayRelay, 'current PLAY relay to legacy client');
    s(currentMedia, 'seek', { currentTime: 1400, targetTime: 1400, seq: 2, actionTimestamp: 2002 });
    const currentSeekRelay = await w(legacyMedia, 'seek');
    assert.equal(currentSeekRelay.targetTime, 1400);
    assertUnchangedMediaWire(currentSeekRelay, 'current SEEK relay to legacy client');

    // Legacy Force Sync needs no new target on EXECUTE, event or ACK. Canonical
    // bookkeeping remains internal and commits only after the existing execute.
    const beforeLegacyPrepare = { ...mod.rooms.get(mixedMediaRid).mediaState };
    s(legacyMedia, 'force_sync_prepare', { targetTime: 1600, seq: 4, actionTimestamp: 1004 });
    const legacyPrepareRelay = await w(currentMedia, 'force_sync_prepare');
    assert.equal(legacyPrepareRelay.targetTime, 1600);
    assertUnchangedMediaWire(legacyPrepareRelay, 'legacy Force Sync PREPARE relay');
    assert.deepEqual(mod.rooms.get(mixedMediaRid).mediaState, beforeLegacyPrepare,
        'legacy PREPARE remains choreography and does not commit canonical state');
    s(currentMedia, 'force_sync_ack', { seq: 3 });
    const currentAckRelay = await w(legacyMedia, 'force_sync_ack');
    assert.equal(currentAckRelay.senderId, 'current-media');
    assertUnchangedMediaWire(currentAckRelay, 'existing Force Sync ACK relay');
    s(legacyMedia, 'force_sync_execute', { seq: 5, actionTimestamp: 1005 });
    const legacyExecuteRelay = await w(currentMedia, 'force_sync_execute');
    assert.equal(legacyExecuteRelay.targetTime, undefined, 'legacy EXECUTE still requires no target field');
    assertUnchangedMediaWire(legacyExecuteRelay, 'legacy Force Sync EXECUTE relay');
    assert.deepEqual(mod.rooms.get(mixedMediaRid).mediaState, {
        revision: beforeLegacyPrepare.revision + 1,
        playbackState: 'playing',
        currentTime: 1600,
        updatedAt: mod.rooms.get(mixedMediaRid).mediaState.updatedAt,
        updatedBy: 'legacy-media'
    }, 'legacy Force Sync EXECUTE commits only internal canonical state');

    // Host Control remains the sole authorization chokepoint, independent of
    // media-state client knowledge.
    s(legacyMedia, 'set_control_mode', { controlMode: 'host-only' });
    await w(legacyMedia, 'control_mode');
    await w(currentMedia, 'control_mode');
    legacyMedia._m.length = currentMedia._m.length = 0;
    const mixedHostBaseline = { ...mod.rooms.get(mixedMediaRid).mediaState };
    s(currentMedia, 'seek', { currentTime: 1650, targetTime: 1650, seq: 4, actionTimestamp: 2004 });
    let mixedGuestRejected = false;
    try { await w(legacyMedia, 'seek', 600); } catch { mixedGuestRejected = true; }
    assert.ok(mixedGuestRejected, 'current guest command remains rejected in mixed host-only room');
    assert.deepEqual(mod.rooms.get(mixedMediaRid).mediaState, mixedHostBaseline,
        'rejected mixed-version guest command does not mutate or revise canonical state');

    s(legacyMedia, 'seek', { currentTime: 1700, targetTime: 1700, seq: 6, actionTimestamp: 1006 });
    const legacyHostSeek = await w(currentMedia, 'seek');
    assert.equal(legacyHostSeek.targetTime, 1700, 'allowed legacy controller command relays normally');
    assert.equal(mod.rooms.get(mixedMediaRid).mediaState.updatedBy, 'legacy-media');
    assert.equal(mod.rooms.get(mixedMediaRid).mediaState.currentTime, 1700);

    // Make the final stable intent legacy-owned, then reconnect only the current client.
    s(legacyMedia, 'pause', { currentTime: 1700, seq: 7, actionTimestamp: 1007 });
    await w(currentMedia, 'pause');
    const legacyFinalRevision = mod.rooms.get(mixedMediaRid).mediaState.revision;
    const currentMediaRejoin = await c();
    const mixedRejoinData = await j(currentMediaRejoin, mixedMediaRid, 'current-media', null, ['chat-v1', 'media-state-v1']);
    assert.equal(mixedRejoinData.mediaState.revision, legacyFinalRevision);
    assert.equal(mixedRejoinData.mediaState.playbackState, 'paused');
    assert.equal(mixedRejoinData.mediaState.currentTime, 1700);
    assert.equal(mixedRejoinData.mediaState.updatedBy, 'legacy-media',
        'current reconnect snapshot reflects the legacy client latest accepted intent');
    assert.equal(legacyMedia._m.some(raw => raw.includes('media_state')), false,
        'legacy client receives no new canonical event or ACK requirement');
    currentMediaRejoin.close();
    await delay(100);
    assert.equal(mod.rooms.get(mixedMediaRid).mediaState, null,
        'canonical state is cleared when only a legacy solo-suppressing client remains');
    close();
    resetConnectionRate();

    // The inverse must remain true: a capable solo client keeps publishing
    // PLAY/PAUSE/SEEK, so removing a legacy peer must not discard valid state.
    const capableSoloRid = 'capable-solo-'+Date.now();
    const capableSolo = await c(), transientLegacy = await c();
    await j(capableSolo, capableSoloRid, 'capable-solo', null, ['chat-v1', 'media-state-v1']);
    await j(transientLegacy, capableSoloRid, 'transient-legacy');
    capableSolo._m.length = transientLegacy._m.length = 0;
    s(capableSolo, 'play', { currentTime: 42, mediaTitle: 'Series S03E04' });
    await w(transientLegacy, 'play');
    const capableSoloState = { ...mod.rooms.get(capableSoloRid).mediaState };
    transientLegacy.close();
    await delay(100);
    assert.deepEqual(mod.rooms.get(capableSoloRid).mediaState, capableSoloState,
        'canonical state remains valid when the sole remaining client advertises media-state-v1');
    close();
    resetConnectionRate();

    // --- Canonical Media State v1: late join, pause, seek and reconnect ---
    const msrid = 'media-state-'+Date.now();
    const msa = await c();
    const initialMediaRoom = await j(msa, msrid, 'msa');
    assert.equal(initialMediaRoom.mediaState, null, 'media state is initially null');

    s(msa, 'play', {
        currentTime: 100,
        mediaTitle: 'Series S01E02',
        revision: 999,
        updatedBy: 'spoofed'
    });
    await delay(120);
    const msb = await c();
    const playingJoin = await j(msb, msrid, 'msb');
    assert.equal(playingJoin.mediaState.revision, 1, 'first accepted PLAY creates revision 1');
    assert.equal(playingJoin.mediaState.playbackState, 'playing');
    assert.equal(playingJoin.mediaState.mediaTitle, 'Series S01E02');
    assert.ok(playingJoin.mediaState.currentTime >= 100.08 && playingJoin.mediaState.currentTime < 101,
        `playing late join receives projected position (${playingJoin.mediaState.currentTime})`);
    assert.equal(playingJoin.mediaState.updatedBy, 'msa', 'updatedBy is server-tracked identity');

    s(msa, 'pause', { currentTime: 150 });
    await delay(40);
    const pausedRevision = mod.rooms.get(msrid).mediaState.revision;
    await delay(100);
    const msc = await c();
    const pausedJoin = await j(msc, msrid, 'msc');
    assert.equal(pausedJoin.mediaState.revision, pausedRevision);
    assert.equal(pausedJoin.mediaState.playbackState, 'paused');
    assert.equal(pausedJoin.mediaState.currentTime, 150, 'paused late join position does not advance');

    s(msa, 'seek', { currentTime: 500, targetTime: 600 });
    await delay(40);
    const seekState = mod.rooms.get(msrid).mediaState;
    assert.equal(seekState.currentTime, 600, 'SEEK uses targetTime rather than currentTime');
    assert.equal(seekState.playbackState, 'paused', 'SEEK preserves canonical playback state');

    s(msa, 'play', { currentTime: 1800 });
    await delay(60);
    const reconnect1 = await c();
    const reconnectFirst = await j(reconnect1, msrid, 'reconnect');
    reconnect1.close();
    await delay(120);
    const beforePeerDedupe = { ...mod.rooms.get(msrid).mediaState };
    const reconnect2 = await c();
    const reconnectSecond = await j(reconnect2, msrid, 'reconnect');
    assert.equal(reconnectSecond.mediaState.revision, reconnectFirst.mediaState.revision,
        'lazy clock projection does not increment revision');
    assert.ok(reconnectSecond.mediaState.currentTime > reconnectFirst.mediaState.currentTime,
        'reconnect receives a newly projected playing position');
    assert.deepEqual(mod.rooms.get(msrid).mediaState, beforePeerDedupe,
        'peer dedupe/reconnect does not reset or revise canonical state');

    const beforeOrderingRevision = mod.rooms.get(msrid).mediaState.revision;
    s(msa, 'seek', { targetTime: 100 });
    await delay(30);
    s(msb, 'seek', { targetTime: 200 });
    await delay(40);
    const orderedState = mod.rooms.get(msrid).mediaState;
    assert.equal(orderedState.revision, beforeOrderingRevision + 2, 'accepted controllers increment revision in server order');
    assert.equal(orderedState.currentTime, 200, 'last accepted controller wins');
    assert.equal(orderedState.updatedBy, 'msb');
    s(msb, 'seek', { targetTime: 300 });
    await delay(30);
    s(msa, 'seek', { targetTime: 400 });
    await delay(40);
    const reverseOrderedState = mod.rooms.get(msrid).mediaState;
    assert.equal(reverseOrderedState.revision, orderedState.revision + 2);
    assert.equal(reverseOrderedState.currentTime, 400, 'reversing server order reverses the winning controller');
    assert.equal(reverseOrderedState.updatedBy, 'msa');

    // Heartbeats remain observations and cannot rewrite canonical intent.
    const beforeHeartbeat = { ...reverseOrderedState };
    s(msa, 'peer_status', { playbackState: 'paused', currentTime: 999 });
    await delay(40);
    assert.deepEqual(mod.rooms.get(msrid).mediaState, beforeHeartbeat, 'PEER_STATUS does not mutate canonical state');

    // Force Sync PREPARE is choreography; matching EXECUTE commits its final target.
    s(msa, 'force_sync_prepare', { targetTime: 700 });
    await delay(40);
    assert.deepEqual(mod.rooms.get(msrid).mediaState, beforeHeartbeat, 'Force Sync PREPARE does not mutate canonical state');
    s(msa, 'force_sync_execute', {});
    await delay(40);
    const forceSyncState = mod.rooms.get(msrid).mediaState;
    assert.equal(forceSyncState.revision, beforeHeartbeat.revision + 1);
    assert.equal(forceSyncState.playbackState, 'playing');
    assert.equal(forceSyncState.currentTime, 700);

    // The legacy wire exposes one room-wide prepared target. A later PREPARE
    // replaces what every peer has just sought to; any currently authorized
    // EXECUTE must commit that visible target instead of clearing it unmatched.
    s(msa, 'force_sync_prepare', { targetTime: 800 });
    await w(msb, 'force_sync_prepare');
    s(msb, 'force_sync_prepare', { targetTime: 900 });
    await w(msa, 'force_sync_prepare');
    const beforeCompetingExecute = { ...mod.rooms.get(msrid).mediaState };
    s(msa, 'force_sync_execute', {});
    await w(msb, 'force_sync_execute');
    const competingForceState = mod.rooms.get(msrid).mediaState;
    assert.equal(competingForceState.revision, beforeCompetingExecute.revision + 1);
    assert.equal(competingForceState.currentTime, 900,
        'authorized EXECUTE commits the latest target visible to legacy peers');
    assert.equal(competingForceState.updatedBy, 'msa');

    // The initiator's normal ACK timeout stays below the relay's delayed-target
    // warning boundary and commits normally.
    s(msa, 'force_sync_prepare', { targetTime: 925 });
    await w(msb, 'force_sync_prepare');
    mod.rooms.get(msrid).forceSyncTarget.preparedAt = Date.now() - FORCE_SYNC_TIMEOUT;
    s(msa, 'force_sync_execute', {});
    await w(msb, 'force_sync_execute');
    assert.equal(mod.rooms.get(msrid).mediaState.currentTime, 925,
        'relay grace accepts EXECUTE at the client ACK-timeout boundary');

    // Even beyond the warning boundary, a target that no newer room action
    // superseded remains the only safe way to release already-paused peers.
    s(msa, 'force_sync_prepare', { targetTime: 950 });
    await w(msb, 'force_sync_prepare');
    const beforeExpiredExecute = { ...mod.rooms.get(msrid).mediaState };
    mod.rooms.get(msrid).forceSyncTarget.preparedAt = Date.now() - FORCE_SYNC_TARGET_DELAY_WARNING - 1;
    msa._m.length = msb._m.length = 0;
    s(msa, 'force_sync_execute', {});
    await w(msb, 'force_sync_execute');
    assert.equal(mod.rooms.get(msrid).mediaState.revision, beforeExpiredExecute.revision + 1);
    assert.equal(mod.rooms.get(msrid).mediaState.currentTime, 950,
        'a delayed EXECUTE still releases peers and commits its unsuperseded prepared target');
    assert.equal(mod.rooms.get(msrid).forceSyncTarget, null);

    // A relay restart cannot recover transient PREPARE state. Preserve the old
    // wire liveness fallback without inventing a canonical target.
    const beforeUntrackedExecute = { ...mod.rooms.get(msrid).mediaState };
    msa._m.length = msb._m.length = 0;
    s(msa, 'force_sync_execute', {});
    await w(msb, 'force_sync_execute');
    assert.deepEqual(mod.rooms.get(msrid).mediaState, beforeUntrackedExecute,
        'an untracked compatibility EXECUTE relays without canonical mutation');

    s(msa, 'force_sync_prepare', { targetTime: 975 });
    await w(msb, 'force_sync_prepare');
    s(msb, 'seek', { targetTime: 'invalid' });
    await w(msa, 'seek');
    assert.equal(mod.rooms.get(msrid).forceSyncTarget.targetTime, 975,
        'a sanitized no-op SEEK does not supersede an in-flight prepared target');
    s(msa, 'force_sync_execute', {});
    await w(msb, 'force_sync_execute');
    assert.equal(mod.rooms.get(msrid).mediaState.currentTime, 975);

    msa._m.length = msb._m.length = 0;
    s(msa, 'force_sync_prepare', { targetTime: 1_000 });
    await w(msb, 'force_sync_prepare');
    s(msb, 'pause', { currentTime: 1_100 });
    await w(msa, 'pause');
    const supersedingMediaState = { ...mod.rooms.get(msrid).mediaState };
    msa._m.length = msb._m.length = 0;
    s(msa, 'force_sync_execute', {});
    let orphanExecuteDropped = false;
    try { await w(msb, 'force_sync_execute', 500); } catch { orphanExecuteDropped = true; }
    assert.ok(orphanExecuteDropped, 'an action that supersedes PREPARE makes delayed EXECUTE invalid');
    assert.deepEqual(mod.rooms.get(msrid).mediaState, supersedingMediaState);

    // Active Episode Lobby is additive ROOM_DATA state and does not rewrite mediaState.
    s(msa, 'episode_lobby', { expectedTitle: 'S02E03' });
    await delay(40);
    const beforeLobbyJoin = { ...mod.rooms.get(msrid).mediaState };
    const msLobbyJoiner = await c();
    const lobbyRoomData = await j(msLobbyJoiner, msrid, 'ms-lobby');
    assert.equal(lobbyRoomData.activeLobby.expectedTitle, 'S02E03');
    assert.equal(lobbyRoomData.mediaState.revision, beforeLobbyJoin.revision);
    assert.deepEqual(mod.rooms.get(msrid).mediaState, beforeLobbyJoin, 'Episode Lobby does not mutate canonical state');
    s(msa, 'leave_room', {});
    await delay(50);
    assert.deepEqual(mod.rooms.get(msrid).mediaState, beforeLobbyJoin,
        'host disconnect/reassignment preserves canonical state and revision');
    close();
    resetConnectionRate();

    // --- Canonical Media State v1: Host Control and validation chokepoints ---
    const msgateRid = 'media-gate-'+Date.now();
    const msgHost = await c(), msgGuest = await c(), msgUnjoined = await c();
    await j(msgHost, msgateRid, 'msg-host');
    await j(msgGuest, msgateRid, 'msg-guest');
    s(msgHost, 'play', { currentTime: 10 });
    await delay(40);
    s(msgHost, 'set_control_mode', { controlMode: 'host-only' });
    await w(msgGuest, 'control_mode');
    msgHost._m.length = msgGuest._m.length = 0;
    const gatedBaseline = { ...mod.rooms.get(msgateRid).mediaState };

    s(msgGuest, 'seek', { targetTime: 900 });
    await delay(80);
    assert.deepEqual(mod.rooms.get(msgateRid).mediaState, gatedBaseline,
        'host-only rejected guest cannot mutate canonical state or revision');

    s(msgHost, 'seek', { targetTime: 800 });
    await delay(40);
    assert.equal(mod.rooms.get(msgateRid).mediaState.revision, gatedBaseline.revision + 1);
    assert.equal(mod.rooms.get(msgateRid).mediaState.currentTime, 800);

    // Current receivers ignore duplicate/regressing seq. The relay must make the
    // same decision before canonical mutation so late joiners see the same truth.
    msgHost._m.length = msgGuest._m.length = 0;
    s(msgHost, 'play', { currentTime: 820, seq: 10 });
    await w(msgGuest, 'play');
    const sequencedBaseline = { ...mod.rooms.get(msgateRid).mediaState };
    const sequencedPeerBaseline = {
        ...Array.from(mod.rooms.get(msgateRid).peerData.values())
            .find(peer => peer.peerId === 'msg-host')
    };
    s(msgHost, 'pause', { currentTime: 1, playbackState: 'paused', seq: 10 });
    let duplicateSequenceDropped = false;
    try { await w(msgGuest, 'pause', 500); } catch { duplicateSequenceDropped = true; }
    assert.ok(duplicateSequenceDropped, 'duplicate media seq is not relayed');
    s(msgHost, 'seek', { targetTime: 5, seq: 9 });
    let staleSequenceDropped = false;
    try { await w(msgGuest, 'seek', 500); } catch { staleSequenceDropped = true; }
    assert.ok(staleSequenceDropped, 'regressing media seq is not relayed');
    assert.deepEqual(mod.rooms.get(msgateRid).mediaState, sequencedBaseline,
        'regressing media seq cannot revise canonical state');
    assert.deepEqual(
        Array.from(mod.rooms.get(msgateRid).peerData.values())
            .find(peer => peer.peerId === 'msg-host'),
        sequencedPeerBaseline,
        'duplicate/regressing media seq cannot alter peer state used by later canonical updates');
    const msgLateJoiner = await c();
    const msgLateRoom = await j(msgLateJoiner, msgateRid, 'msg-late');
    assert.equal(msgLateRoom.mediaState.revision, sequencedBaseline.revision);
    assert.equal(msgLateRoom.mediaState.playbackState, sequencedBaseline.playbackState);
    assert.ok(msgLateRoom.mediaState.currentTime >= sequencedBaseline.currentTime
        && msgLateRoom.mediaState.currentTime < sequencedBaseline.currentTime + 5,
        'late joiner receives the accepted playing state with normal snapshot projection');

    const validationBaseline = { ...mod.rooms.get(msgateRid).mediaState };
    for (const invalidPayload of [{ targetTime: null }, { targetTime: '50' }, { targetTime: {} }, {}]) {
        s(msgHost, 'seek', invalidPayload);
    }
    s(msgUnjoined, 'seek', { roomId: msgateRid, targetTime: 999, updatedBy: 'msg-host', revision: 999999 });
    await delay(80);
    assert.deepEqual(mod.rooms.get(msgateRid).mediaState, validationBaseline,
        'invalid and unjoined/cross-room payloads cannot corrupt canonical state');

    s(msgHost, 'leave_room', {});
    s(msgGuest, 'leave_room', {});
    s(msgLateJoiner, 'leave_room', {});
    await delay(80);
    assert.equal(mod.rooms.has(msgateRid), false, 'empty-room cleanup removes canonical state with the room');
    // --- Terminal room timeout: coded error + complete membership cleanup ---
    const timeoutClient = await c();
    const timeoutPeer = await c();
    const timeoutRoomId = 'timeout-'+Date.now();
    await j(timeoutClient, timeoutRoomId, 'timeout-peer');
    await j(timeoutPeer, timeoutRoomId, 'timeout-peer-2');
    timeoutClient._m.length = timeoutPeer._m.length = 0;
    mod.rooms.get(timeoutRoomId).lastActivity = 0;
    mod.cleanupInactiveRooms(Date.now());
    const timeoutData = await w(timeoutClient, 'error');
    const timeoutPeerData = await w(timeoutPeer, 'error');
    assert.equal(timeoutData.code, 'room_closed');
    assert.equal(timeoutData.message, 'Room closed');
    assert.equal(timeoutPeerData.code, 'room_closed');
    await delay(80);
    assert.deepEqual(timeoutClient._m, [], 'terminal room cleanup emits nothing after room_closed');
    assert.deepEqual(timeoutPeer._m, [], 'terminal room cleanup emits nothing after room_closed');
    assert.equal(mod.rooms.has(timeoutRoomId), false, 'inactive room is deleted');

    // The same connected socket must be able to join that room again. This
    // proves timeout cleanup removed its stale socketToRoom membership.
    await j(timeoutClient, timeoutRoomId, 'timeout-peer');
    assert.equal(mod.rooms.has(timeoutRoomId), true, 'timed-out peer can rejoin cleanly');
    close();
    resetConnectionRate();

    // --- Encrypted chat is a live-only canonical relay ---
    const chatRoom = 'chat-'+Date.now();
    const chat1 = await c(), chat2 = await c();
    await j(chat1, chatRoom, 'alice', null, ['chat-v1']);
    await j(chat2, chatRoom, 'bob', null, ['chat-v1']);
    chat1._m.length = chat2._m.length = 0;
    const ciphertext = Buffer.alloc(64, 7).toString('base64url');
    s(chat1, 'chat_message', {
        ciphertext,
        id: 'spoofed-id', senderId: 'mallory', timestamp: 1, text: 'plaintext'
    });
    const [chat1Event, chat1Data] = await a(chat1);
    const [chat2Event, chat2Data] = await a(chat2);
    assert.equal(chat1Event, 'chat_message', 'sender receives canonical chat envelope');
    assert.equal(chat2Event, 'chat_message', 'peer receives canonical chat envelope');
    assert.deepEqual(chat2Data, chat1Data, 'all peers receive the same canonical envelope');
    assert.equal(chat1Data.senderId, 'alice', 'relay stamps senderId');
    assert.equal(chat1Data.ciphertext, ciphertext, 'relay preserves ciphertext');
    assert.equal(chat1Data.text, undefined, 'relay drops plaintext fields');
    assert.notEqual(chat1Data.id, 'spoofed-id', 'relay replaces client IDs');
    assert.ok(Number.isFinite(chat1Data.timestamp) && chat1Data.timestamp > 1, 'relay stamps timestamp');

    const late = await c();
    s(late, 'join_room', { roomId: chatRoom, peerId: 'late', protocolVersion: '1.0.0' });
    const [lateEvent, lateRoomData] = await a(late);
    assert.equal(lateEvent, 'room_data');
    assert.equal(lateRoomData.chatHistory, undefined, 'late joiner gets no chat backlog');
    assert.equal(late._m.some(raw => raw.includes('chat_message')), false, 'late joiner receives no old message');
    close();
    resetConnectionRate();

    // --- Mixed rollout: old non-chat clients never receive unknown chat events ---
    const mixedChatRoom = 'chat-mixed-'+Date.now();
    const newChat = await c(), oldNoChat = await c();
    await j(newChat, mixedChatRoom, 'new-chat', null, ['chat-v1', 'chat-v1', 'future-chat', 42]);
    await j(oldNoChat, mixedChatRoom, 'old-no-chat', null, ['chat-v2']);
    newChat._m.length = oldNoChat._m.length = 0;
    s(newChat, 'chat_message', { ciphertext });
    await w(newChat, 'chat_message');
    let oldReceivedChat = false;
    try { await w(oldNoChat, 'chat_message', 500); oldReceivedChat = true; } catch { /* expected */ }
    assert.equal(oldReceivedChat, false, 'old client receives no unknown chat event');

    // The same old client remains fully usable for the pre-chat protocol.
    newChat._m.length = oldNoChat._m.length = 0;
    s(oldNoChat, 'play', { currentTime: 12 });
    await w(newChat, 'play');
    s(newChat, 'pause', { currentTime: 13 });
    await w(oldNoChat, 'pause');

    // First chat beta compatibility: sending a valid chat frame dynamically
    // proves receive support even when that beta omitted clientCapabilities.
    const firstBeta = await c();
    await j(firstBeta, mixedChatRoom, 'first-beta');
    firstBeta._m.length = newChat._m.length = 0;
    s(firstBeta, 'chat_message', { ciphertext });
    await w(firstBeta, 'chat_message');
    await w(newChat, 'chat_message');
    close();
    resetConnectionRate();

    // --- Default 'everyone' mode does NOT gate anyone (host-control OFF = unchanged) ---
    // Confirms that with host-only off, a non-host guest can still drive every
    // room-moving event exactly like before the feature existed.
    const erid = 'every-'+Date.now();
    const e1 = await c(), e2 = await c();        // e1 = creator/host, e2 = guest
    await j(e1, erid, 'ehost'); await j(e2, erid, 'eguest'); e1._m.length = e2._m.length = 0;
    s(e2,'play',{currentTime:1});                 await w(e1,'play');
    s(e2,'pause',{currentTime:2});                await w(e1,'pause');
    s(e2,'seek',{currentTime:3});                 await w(e1,'seek');
    s(e2,'force_sync_prepare',{targetTime:0});    await w(e1,'force_sync_prepare');
    s(e2,'episode_lobby',{expectedTitle:'S1E1'}); await w(e1,'episode_lobby');
    // (reaching here without a wait timeout == nothing was gated)
    close();
    resetConnectionRate();

    // --- Host Control Mode ---
    const hrid = 'host-'+Date.now();
    const h1 = await c(), h2 = await c();          // h1 = host (first joiner), h2 = guest
    await j(h1, hrid, 'host1'); await j(h2, hrid, 'guest1'); h1._m.length = h2._m.length = 0;

    // Host enables host-only -> both peers get the control_mode broadcast
    s(h1,'set_control_mode',{controlMode:'host-only'});
    await w(h1,'control_mode'); await w(h2,'control_mode');
    h1._m.length = h2._m.length = 0;

    // Guest's room-moving event (pause) is dropped -> host must NOT receive it
    s(h2,'pause',{currentTime:5});
    let guestPauseDropped = false; try { await w(h1,'pause',600); } catch { guestPauseDropped = true; }
    assert.ok(guestPauseDropped, 'guest pause dropped in host-only');

    // Host's own pause still relays to the guest
    s(h1,'pause',{currentTime:7}); await w(h2,'pause');
    h1._m.length = h2._m.length = 0;

    // desynced flag is relayed through PEER_STATUS heartbeats so the host's UI
    // can show "Solo" for guests watching on their own.
    s(h2,'peer_status',{status:'heartbeat',desynced:true,currentTime:42,playbackState:'playing'});
    let hbData = null; const hbStart = Date.now();
    while (Date.now()-hbStart < 600 && !hbData) {
        for (let i=0;i<h1._m.length;i++){ const r=h1._m[i]; if(r.startsWith('42')){ const [e,dd]=JSON.parse(r.substring(2)); if(e==='peer_status'){ h1._m.splice(i,1); hbData=dd; break; } } }
        await new Promise(r=>setTimeout(r,30));
    }
    assert.ok(hbData && hbData.desynced === true, 'desynced=true relayed in heartbeat');
    h1._m.length = h2._m.length = 0;

    // Guest cannot change the control mode -> host must NOT receive a broadcast.
    // The rejected sender gets a unicast of the *actual* state so any optimistic
    // UI reverts (H-5); assert both halves.
    s(h2,'set_control_mode',{controlMode:'everyone'});
    let guestSetBlocked = false; try { await w(h1,'control_mode',600); } catch { guestSetBlocked = true; }
    assert.ok(guestSetBlocked, 'non-host cannot set control mode');
    let rejectSync = null; const rsStart = Date.now();
    while (Date.now()-rsStart < 600 && !rejectSync) {
        for (let i=0;i<h2._m.length;i++){ const r=h2._m[i]; if(r.startsWith('42')){ const [e,dd]=JSON.parse(r.substring(2)); if(e==='control_mode'){ h2._m.splice(i,1); rejectSync=dd; break; } } }
        await new Promise(r=>setTimeout(r,30));
    }
    assert.ok(rejectSync && rejectSync.controlMode==='host-only' && rejectSync.hostPeerId==='host1',
        'rejected sender is re-synced to actual state');
    h1._m.length = h2._m.length = 0;

    // Host leaves -> room falls back to 'everyone' and reassigns host to the guest
    s(h1,'leave_room',{});
    let fb = null; const fbStart = Date.now();
    while (Date.now()-fbStart < 2000 && !fb) {
        for (let i=0;i<h2._m.length;i++){ const r=h2._m[i]; if(r.startsWith('42')){ const [e,dd]=JSON.parse(r.substring(2)); if(e==='control_mode'){ h2._m.splice(i,1); fb=dd; break; } } }
        await new Promise(r=>setTimeout(r,50));
    }
    assert.ok(fb && fb.controlMode==='everyone' && fb.hostPeerId==='guest1', 'host leave -> fallback everyone + new host');
    close();

    // --- M-4: rapid control-mode toggles are debounced per-room ---
    const drid = 'debounce-'+Date.now();
    const db1 = await c(), db2 = await c();
    await j(db1, drid, 'dhost'); await j(db2, drid, 'dguest'); db1._m.length = db2._m.length = 0;

    // First toggle (everyone → host-only) goes through.
    s(db1,'set_control_mode',{controlMode:'host-only'});
    await w(db1,'control_mode'); await w(db2,'control_mode');
    db1._m.length = db2._m.length = 0;

    // Immediate second toggle (host-only → everyone) should be debounced:
    // broadcast goes to neither peer, but sender gets a re-sync unicast.
    s(db1,'set_control_mode',{controlMode:'everyone'});
    let dGuestGotIt = false; try { await w(db2,'control_mode',600); } catch { dGuestGotIt = true; }
    assert.ok(dGuestGotIt, 'rapid control-mode toggle is debounced (no broadcast)');
    let dSenderResync = null; const dsStart = Date.now();
    while (Date.now()-dsStart < 600 && !dSenderResync) {
        for (let i=0;i<db1._m.length;i++){ const r=db1._m[i]; if(r.startsWith('42')){ const [e,dd]=JSON.parse(r.substring(2)); if(e==='control_mode'){ db1._m.splice(i,1); dSenderResync=dd; break; } } }
        await new Promise(r=>setTimeout(r,30));
    }
    assert.ok(dSenderResync && dSenderResync.controlMode==='host-only',
        'debounced toggle re-syncs sender to actual state');
    close();
    resetConnectionRate();

    // --- Host role survives peerId dedup (reconnect / second tab) ---
    const hdrid = 'dedup-host-'+Date.now();
    const hd1 = await c(), hd2 = await c();
    await j(hd1, hdrid, 'dhost'); await j(hd2, hdrid, 'dguest'); hd1._m.length = hd2._m.length = 0;
    s(hd1,'set_control_mode',{controlMode:'host-only'});
    await w(hd1,'control_mode'); await w(hd2,'control_mode');
    hd1._m.length = hd2._m.length = 0;
    // The host's peerId re-joins on a fresh socket → server dedupes the old socket.
    // This must NOT demote the host or reset the mode (a network blip / second tab).
    const hd3 = await c();
    s(hd3,'join_room',{roomId:hdrid,peerId:'dhost',protocolVersion:'1.0.0'});
    const hdrd = await a(hd3);
    assert.equal(hdrd[0],'room_data');
    assert.ok(hdrd[1].controlMode === 'host-only' && hdrd[1].hostPeerId === 'dhost',
        'host role + host-only mode survive peerId dedup (reconnect/second tab)');
    close();
    resetConnectionRate();

    // --- Co-Host: owner promotes a guest to controller (can drive); demote re-gates ---
    const crid = 'cohost-'+Date.now();
    const co1 = await c(), co2 = await c(), co3 = await c(); // owner / to-promote / stays guest
    await j(co1, crid, 'owner'); await j(co2, crid, 'cohost'); await j(co3, crid, 'guestx');
    co1._m.length = co2._m.length = co3._m.length = 0;
    s(co1,'set_control_mode',{controlMode:'host-only'});
    await w(co1,'control_mode'); await w(co2,'control_mode'); await w(co3,'control_mode');
    co1._m.length = co2._m.length = co3._m.length = 0;
    // before promotion the co-host is gated
    s(co2,'pause',{currentTime:1});
    let coGatedBefore=false; try { await w(co1,'pause',500); } catch { coGatedBefore=true; }
    assert.ok(coGatedBefore, 'co-host gated before promotion');
    // owner promotes co-host → controllers broadcast includes owner + cohost
    s(co1,'set_peer_role',{peerId:'cohost',controller:true});
    let promo=null; const pps=Date.now();
    while(Date.now()-pps<800 && !promo){ for(let i=0;i<co2._m.length;i++){const r=co2._m[i];if(r.startsWith('42')){const[e,dd]=JSON.parse(r.substring(2));if(e==='control_mode'){co2._m.splice(i,1);promo=dd;break;}}} await new Promise(r=>setTimeout(r,30)); }
    assert.ok(promo && Array.isArray(promo.controllers) && promo.controllers.includes('cohost') && promo.controllers.includes('owner'),
        'promotion broadcasts controllers (owner + cohost)');
    co1._m.length = co2._m.length = co3._m.length = 0;
    // promoted co-host can now drive; a plain guest still cannot
    s(co2,'pause',{currentTime:2}); await w(co1,'pause');
    s(co3,'play',{currentTime:3});
    let plainGuestGated=false; try { await w(co1,'play',500); } catch { plainGuestGated=true; }
    assert.ok(plainGuestGated, 'plain guest still gated after a co-host is promoted');
    co1._m.length = co2._m.length = co3._m.length = 0;
    // a non-owner (the co-host) cannot promote anyone
    s(co2,'set_peer_role',{peerId:'guestx',controller:true});
    let nonOwnerBlocked=false; try { await w(co3,'control_mode',500); } catch { nonOwnerBlocked=true; }
    assert.ok(nonOwnerBlocked, 'non-owner cannot promote (no room broadcast)');
    co1._m.length = co2._m.length = co3._m.length = 0;
    // owner demotes the co-host → gated again
    s(co1,'set_peer_role',{peerId:'cohost',controller:false});
    await w(co2,'control_mode');
    co1._m.length = co2._m.length = co3._m.length = 0;
    s(co2,'seek',{currentTime:4});
    let coGatedAfter=false; try { await w(co1,'seek',500); } catch { coGatedAfter=true; }
    assert.ok(coGatedAfter, 'demoted co-host is gated again');
    close();
    resetConnectionRate();

    // --- H-1: a demoted co-host's FORCE_SYNC_EXECUTE still relays when they
    //     initiated the in-flight PREPARE. Without the initiator exemption, the
    //     EXECUTE would be dropped by the host-only gate and every peer would be
    //     left stuck paused. ---
    const h1rid = 'h1-'+Date.now();
    const ho = await c(), hc = await c(), hg = await c();   // owner / co-host / guest
    await j(ho, h1rid, 'owner'); await j(hc, h1rid, 'cohost'); await j(hg, h1rid, 'guest');
    ho._m.length = hc._m.length = hg._m.length = 0;
    s(ho,'set_control_mode',{controlMode:'host-only'});
    await w(ho,'control_mode'); await w(hc,'control_mode'); await w(hg,'control_mode');
    ho._m.length = hc._m.length = hg._m.length = 0;
    // owner promotes co-host; co-host initiates force sync
    s(ho,'set_peer_role',{peerId:'cohost',controller:true});
    await w(hc,'control_mode');
    ho._m.length = hc._m.length = hg._m.length = 0;
    s(hc,'force_sync_prepare',{targetTime:0});
    await w(ho,'force_sync_prepare'); await w(hg,'force_sync_prepare');
    ho._m.length = hc._m.length = hg._m.length = 0;
    // owner demotes the co-host mid-flight — the EXECUTE must still go through.
    // Wait out the per-room role-change debounce (M-4) so this demote broadcasts:
    // in real usage the host can't promote, run a force-sync, and demote inside 500ms.
    await new Promise(r => setTimeout(r, 550));
    s(ho,'set_peer_role',{peerId:'cohost',controller:false});
    await w(hc,'control_mode');
    ho._m.length = hc._m.length = hg._m.length = 0;
    s(hc,'force_sync_execute',{});
    await w(ho,'force_sync_execute'); await w(hg,'force_sync_execute');
    // After the EXECUTE, the initiator slot is cleared: a fresh EXECUTE from the
    // (now plain guest) co-host is gated again, confirming the exemption is scoped.
    ho._m.length = hc._m.length = hg._m.length = 0;
    s(hc,'force_sync_execute',{});
    let reGated=false; try { await w(ho,'force_sync_execute',500); } catch { reGated=true; }
    assert.ok(reGated, 'initiator exemption is cleared after the EXECUTE relayes');
    close();
    resetConnectionRate();

    // A valid PREPARE remains executable if the room changes from everyone to
    // host-only before EXECUTE. An invalid PREPARE grants no such exemption.
    const transitionRid = 'force-transition-'+Date.now();
    const transitionHost = await c(), transitionGuest = await c();
    await j(transitionHost, transitionRid, 'transition-host');
    await j(transitionGuest, transitionRid, 'transition-guest');
    transitionHost._m.length = transitionGuest._m.length = 0;
    s(transitionGuest, 'force_sync_prepare', { targetTime: 321 });
    await w(transitionHost, 'force_sync_prepare');
    s(transitionHost, 'set_control_mode', { controlMode: 'host-only' });
    await w(transitionGuest, 'control_mode');
    transitionHost._m.length = transitionGuest._m.length = 0;
    s(transitionGuest, 'force_sync_execute', {});
    await w(transitionHost, 'force_sync_execute');
    assert.equal(mod.rooms.get(transitionRid).mediaState.currentTime, 321);

    await delay(550);
    s(transitionHost, 'set_peer_role', { peerId: 'transition-guest', controller: true });
    await w(transitionGuest, 'control_mode');
    transitionHost._m.length = transitionGuest._m.length = 0;
    s(transitionGuest, 'force_sync_prepare', { targetTime: 'invalid' });
    let invalidPrepareRelayed = false;
    try { await w(transitionHost, 'force_sync_prepare', 500); } catch { invalidPrepareRelayed = true; }
    assert.ok(invalidPrepareRelayed, 'invalid PREPARE is not relayed');
    await delay(550);
    s(transitionHost, 'set_peer_role', { peerId: 'transition-guest', controller: false });
    await w(transitionGuest, 'control_mode');
    transitionHost._m.length = transitionGuest._m.length = 0;
    s(transitionGuest, 'force_sync_execute', {});
    let invalidExecuteGated = false;
    try { await w(transitionHost, 'force_sync_execute', 500); } catch { invalidExecuteGated = true; }
    assert.ok(invalidExecuteGated, 'invalid PREPARE grants no post-demotion EXECUTE exemption');
    close();
    resetConnectionRate();

    // A transient disconnect removes the co-host role but not the validated
    // room target. The same PREPARE initiator may still finish that already
    // visible transaction after reconnecting as a host-only guest.
    const forceReconnectRid = 'force-reconnect-'+Date.now();
    const forceReconnectHost = await c(), forceReconnectPeer = await c();
    await j(forceReconnectHost, forceReconnectRid, 'force-host');
    await j(forceReconnectPeer, forceReconnectRid, 'force-peer');
    forceReconnectHost._m.length = forceReconnectPeer._m.length = 0;
    s(forceReconnectHost, 'set_control_mode', { controlMode: 'host-only' });
    await w(forceReconnectHost, 'control_mode');
    await w(forceReconnectPeer, 'control_mode');
    forceReconnectHost._m.length = forceReconnectPeer._m.length = 0;
    s(forceReconnectHost, 'set_peer_role', { peerId: 'force-peer', controller: true });
    await w(forceReconnectPeer, 'control_mode');
    forceReconnectHost._m.length = forceReconnectPeer._m.length = 0;
    s(forceReconnectPeer, 'force_sync_prepare', { targetTime: 444 });
    await w(forceReconnectHost, 'force_sync_prepare');
    forceReconnectPeer.close();
    await delay(100);
    const forceReconnectReplacement = await c();
    await j(forceReconnectReplacement, forceReconnectRid, 'force-peer');
    forceReconnectHost._m.length = forceReconnectReplacement._m.length = 0;
    s(forceReconnectReplacement, 'force_sync_execute', {});
    await w(forceReconnectHost, 'force_sync_execute');
    assert.equal(mod.rooms.get(forceReconnectRid).mediaState.currentTime, 444);
    assert.equal(mod.rooms.get(forceReconnectRid).mediaState.playbackState, 'playing');
    close();
    resetConnectionRate();

    // --- A guest's stray EXECUTE (no matching PREPARE they initiated) is still gated ---
    const grid = 'h1b-'+Date.now();
    const go = await c(), gg = await c();
    await j(go, grid, 'own'); await j(gg, grid, 'gst');
    go._m.length = gg._m.length = 0;
    s(go,'set_control_mode',{controlMode:'host-only'});
    await w(go,'control_mode'); await w(gg,'control_mode');
    go._m.length = gg._m.length = 0;
    s(gg,'force_sync_execute',{});
    let uninitGated=false; try { await w(go,'force_sync_execute',500); } catch { uninitGated=true; }
    assert.ok(uninitGated, 'guest FORCE_SYNC_EXECUTE without a matching PREPARE is gated');
    close();
    resetConnectionRate();

    // =====================================================================
    // BACKWARD COMPATIBILITY — old clients (pre-HCM build) against new server.
    // These tests simulate an old client by deliberately omitting fields the
    // new feature added (desynced in heartbeats, capabilities expectation)
    // and by ignoring CONTROL_MODE broadcasts. The wire format for existing
    // events must stay byte-compatible: the relay must accept old payloads
    // and must not inject new fields old clients would misread.
    // =====================================================================

    // --- BC-1: Old-client heartbeat (no `desynced` field) is accepted and
    //     relayed without injecting `desynced`. Old clients never sent the
    //     field; the relay must strip it from the wire so we don't surprise
    //     them with unexpected keys. ---
    const bcrid = 'bc-'+Date.now();
    const bco = await c(), bcn = await c();    // bco = "old", bcn = "new"
    await j(bco, bcrid, 'oldp'); await j(bcn, bcrid, 'newp');
    bco._m.length = bcn._m.length = 0;
    // Old-client heartbeat: every field an old build would send, NO `desynced`.
    s(bco,'peer_status',{
        status:'heartbeat', username:'old', tabTitle:'t', mediaTitle:'m',
        playbackState:'playing', currentTime:42, volume:0.5, muted:false
    });
    let bcRelay = null; const bcStart = Date.now();
    while (Date.now()-bcStart < 800 && !bcRelay) {
        for (let i=0;i<bcn._m.length;i++){ const r=bcn._m[i]; if(r.startsWith('42')){ const [e,dd]=JSON.parse(r.substring(2)); if(e==='peer_status'){ bcn._m.splice(i,1); bcRelay=dd; break; } } }
        await new Promise(r=>setTimeout(r,30));
    }
    assert.ok(bcRelay, 'old-style heartbeat relayed');
    assert.ok(bcRelay.desynced === undefined, 'old-client heartbeat has no desynced on the wire (stripped)');
    assert.equal(bcRelay.currentTime, 42, 'old-client currentTime preserved');
    assert.equal(bcRelay.senderId, 'oldp', 'old-client senderId preserved');
    close();
    resetConnectionRate();

    // --- BC-2: Old client in a host-only room — server still gates its events
    //     even though the client has no awareness of the mode. This is the
    //     key guarantee for mixed rooms during rollout: an old client can't
    //     drive a host-only room just because it ignores CONTROL_MODE. ---
    const hmrid = 'hcmix-'+Date.now();
    const hmo = await c(), hmg = await c();    // hmo = host (new), hmg = "old" guest
    await j(hmo, hmrid, 'hmixhost'); await j(hmg, hmrid, 'hmixold');
    hmo._m.length = hmg._m.length = 0;
    s(hmo,'set_control_mode',{controlMode:'host-only'});
    await w(hmo,'control_mode'); await w(hmg,'control_mode');   // old client's socket still receives it; old client would ignore
    hmo._m.length = hmg._m.length = 0;
    // "Old" guest tries to drive — server must drop. Host must NOT receive it.
    s(hmg,'pause',{currentTime:5});
    let oldGated=false; try { await w(hmo,'pause',600); } catch { oldGated=true; }
    assert.ok(oldGated, 'old-client pause dropped in host-only (server enforces regardless of client awareness)');
    // Host's own command still relays to the old client's socket — old client
    // applies it via its existing PLAY/PAUSE handler.
    s(hmo,'pause',{currentTime:7}); await w(hmg,'pause');
    close();
    resetConnectionRate();

    // --- BC-3: Mixed room with old + new client in 'everyone' mode — every
    //     event flows identically to pre-HCM. Confirms no regression in the
    //     default-mode relay path that could fragment a rolling-update room. ---
    const mxrid = 'mix-'+Date.now();
    const mxo = await c(), mxn = await c();    // mxo = old, mxn = new
    await j(mxo, mxrid, 'oldmx'); await j(mxn, mxrid, 'newmx');
    mxo._m.length = mxn._m.length = 0;
    // Old → new
    s(mxo,'play',{currentTime:1}); await w(mxn,'play');
    s(mxo,'seek',{currentTime:99}); await w(mxn,'seek');
    s(mxo,'force_sync_prepare',{targetTime:5}); await w(mxn,'force_sync_prepare');
    // New → old
    mxo._m.length = mxn._m.length = 0;
    s(mxn,'force_sync_execute',{}); await w(mxo,'force_sync_execute');
    s(mxo,'episode_lobby',{expectedTitle:'S1E1'}); await w(mxn,'episode_lobby');
    s(mxn,'pause',{currentTime:2}); await w(mxo,'pause');
    assert.equal(mod.rooms.get(mxrid).activeLobby.expectedTitle, 'S1E1',
        'legacy lobby survives ordinary PAUSE from an old/new peer');
    let transitionPauseCancelledLobby = false;
    try { await w(mxo,'episode_lobby_cancel',300); transitionPauseCancelledLobby = true; } catch { /* expected */ }
    assert.equal(transitionPauseCancelledLobby, false);
    s(mxn,'seek',{currentTime:50}); await w(mxo,'seek');
    assert.equal(mod.rooms.get(mxrid).activeLobby.expectedTitle, 'S1E1',
        'legacy lobby survives source-swap SEEK');
    s(mxn,'episode_lobby_cancel',{});
    await w(mxo,'episode_lobby_cancel');
    assert.equal(mod.rooms.get(mxrid).activeLobby, null);
    close();
    resetConnectionRate();

    // --- BC-4: New-client heartbeat WITH `desynced` does not break an old
    //     client's receive path. The field is appended but old clients ignore
    //     unknown keys — verify the relay preserves every pre-HCM field and
    //     only adds `desynced`. ---
    const b4rid = 'bc4-'+Date.now();
    const b4old = await c(), b4new = await c();
    await j(b4old, b4rid, 'b4o'); await j(b4new, b4rid, 'b4n');
    b4old._m.length = b4new._m.length = 0;
    s(b4new,'peer_status',{status:'heartbeat', desynced:true, currentTime:7, playbackState:'paused', username:'newp'});
    let b4Relay = null; const b4Start = Date.now();
    while (Date.now()-b4Start < 800 && !b4Relay) {
        for (let i=0;i<b4old._m.length;i++){ const r=b4old._m[i]; if(r.startsWith('42')){ const [e,dd]=JSON.parse(r.substring(2)); if(e==='peer_status'){ b4old._m.splice(i,1); b4Relay=dd; break; } } }
        await new Promise(r=>setTimeout(r,30));
    }
    assert.ok(b4Relay, 'new-client heartbeat relayed to old client');
    assert.equal(b4Relay.desynced, true, 'desynced preserved for new recipients');
    assert.equal(b4Relay.currentTime, 7, 'old fields preserved on the same relay');
    assert.equal(b4Relay.senderId, 'b4n', 'senderId preserved');
    close();
    resetConnectionRate();

    // --- Password room ---
    const prid = 'pw-'+Date.now();
    const pw1 = await c(); await j(pw1, prid, 'admin', 's3cret');
    const pw2 = await c();
    s(pw2,'join_room',{roomId:prid,password:'BAD',peerId:'bad',protocolVersion:'1.0.0'});
    assert.equal((await a(pw2))[0],'error','wrong pw');
    const pw3 = await c();
    s(pw3,'join_room',{roomId:prid,password:'s3cret',peerId:'good',protocolVersion:'1.0.0'});
    assert.equal((await a(pw3))[0],'room_data','correct pw');
    close();

    // --- Protocol check + Ping + GET_ROOMS + Health ---
    const x = await c();
    s(x,'join_room',{roomId:'v-'+Date.now(),peerId:'old',protocolVersion:'0.0.1'});
    await w(x,'error'); // version mismatch
    x._m.length = 0;
    s(x,'ping',{t:Date.now()}); await w(x,'pong');
    await j(x,'lst-'+Date.now(),'l1');
    x._m.length = 0;
    s(x,'get_rooms',{}); await w(x,'room_list');
    close();

    // Dedup
    const did = 'dup-'+Date.now();
    const d1 = await c(), d2 = await c();
    await j(d1, did, 'dup'); d1._m.length = 0;
    s(d2,'join_room',{roomId:did,peerId:'dup',protocolVersion:'1.0.0'});
    assert.equal((await a(d2))[0],'room_data','dedup');
    close();

    // Same-socket same-room re-join returns a fresh ROOM_DATA snapshot instead of hanging
    const srid = 'same-sock-' + Date.now();
    const sr1 = await c();
    await j(sr1, srid, 'rejoin-peer');
    sr1._m.length = 0;
    s(sr1, 'join_room', { roomId: srid, peerId: 'rejoin-peer', protocolVersion: '1.0.0' });
    const reEmit = await w(sr1, 'room_data');
    assert.equal(reEmit.roomId, srid, 'same-socket rejoin returns room_data');
    close();

    // Health HTTP (no conn needed)
    const [st,body] = await new Promise(r => http.get(`http://127.0.0.1:${port}/`, res => {
        let d=''; res.on('data',c=>d+=c); res.on('end',()=>r([res.statusCode,JSON.parse(d)])); }));
    assert.equal(st,200); assert.equal(body.status,'online');

    // --- SRV-01: right-to-left X-Forwarded-For resolution & validation ---
    assert.equal(
        mod.resolveClientIp({ handshake: { address: '127.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } } }, 0),
        '127.0.0.1',
        'TRUST_PROXY=0 ignores X-Forwarded-For completely'
    );
    assert.equal(
        mod.resolveClientIp({ handshake: { address: '127.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } } }, 1),
        '203.0.113.9',
        'TRUST_PROXY=1 selects rightmost hop, ignoring spoofed leftmost value'
    );
    assert.equal(
        mod.resolveClientIp({ handshake: { address: '127.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7, 10.0.0.1' } } }, 2),
        '198.51.100.7',
        'TRUST_PROXY=2 skips rightmost trusted proxy hop'
    );
    assert.equal(
        mod.resolveClientIp({ handshake: { address: '127.0.0.1', headers: { 'x-forwarded-for': 'not-an-ip' } } }, 1),
        '127.0.0.1',
        'invalid X-Forwarded-For falls back to socket remote address'
    );
    assert.equal(
        mod.sanitizeLogValue('ok\r\n[SECURITY] forged\x00value', 64),
        'ok[SECURITY] forgedvalue',
        'sanitizeLogValue strips CRLF and control characters'
    );

    // --- SRV-02: peerToSocket is scoped per room (same peerId in two rooms) ---
    resetConnectionRate();
    const s2RoomA = 'scope-a-' + Date.now();
    const s2RoomB = 'scope-b-' + Date.now();
    const s2ObserverA = await c(), s2SharedA = await c(), s2SharedB = await c();
    await j(s2ObserverA, s2RoomA, 'observer');
    await j(s2SharedA, s2RoomA, 'shared-peer');
    await j(s2SharedB, s2RoomB, 'shared-peer');
    s2ObserverA._m.length = s2SharedA._m.length = s2SharedB._m.length = 0;

    s(s2ObserverA, 'event_ack', { targetId: 'shared-peer', actionTimestamp: 12345 });
    const scopedAck = await w(s2SharedA, 'event_ack');
    assert.equal(scopedAck.senderId, 'observer', 'same peerId in Room B does not hijack Room A EVENT_ACK');
    s(s2ObserverA, 'ping', { t: 777, target: 'shared-peer' });
    const scopedPing = await w(s2SharedA, 'ping');
    assert.equal(scopedPing.sender, 'observer', 'same peerId in Room B does not hijack Room A PING');

    s(s2SharedB, 'leave_room', {});
    await delay(50);
    s2SharedA._m.length = 0;
    s(s2ObserverA, 'event_ack', { targetId: 'shared-peer', actionTimestamp: 54321 });
    const scopedAckAfterBLeft = await w(s2SharedA, 'event_ack');
    assert.equal(scopedAckAfterBLeft.actionTimestamp, 54321, 'leaving Room B does not clear Room A peer routing');
    close();
    resetConnectionRate();

    // --- SRV-06: malformed PREPARE / obsolete EXECUTE do not cancel active episodeSyncV2 ---
    const s6Rid = 's6-' + Date.now();
    const s6A = await c(), s6B = await c();
    await j(s6A, s6Rid, 's6-a', null, episodeCaps);
    await j(s6B, s6Rid, 's6-b', null, episodeCaps);
    s6A._m.length = s6B._m.length = 0;
    s(s6A, 'episode_sync_v2', { phase: 'start', expectedTitle: 'S01E01' });
    const s6Tx = await w(s6A, 'episode_sync_v2');
    await w(s6B, 'episode_sync_v2');
    s(s6A, 'force_sync_prepare', { targetTime: 'not-a-number' });
    await delay(80);
    assert.equal(mod.rooms.get(s6Rid).episodeSyncV2?.transactionId, s6Tx.transactionId,
        'malformed force_sync_prepare does not cancel active episodeSyncV2');
    mod.rooms.get(s6Rid).forceSyncTarget = null;
    mod.rooms.get(s6Rid).forceSyncSuperseded = true;
    s(s6A, 'force_sync_execute', {});
    await delay(80);
    assert.equal(mod.rooms.get(s6Rid).episodeSyncV2?.transactionId, s6Tx.transactionId,
        'obsolete force_sync_execute does not cancel active episodeSyncV2');
    close();
    resetConnectionRate();

    // --- SRV-07: per-IP concurrent open socket cap ---
    const cappedIp = '203.0.113.99';
    mod.socketsPerIp.set(cappedIp, mod.MAX_SOCKETS_PER_IP);
    const cappedWs = new WebSocket(wsu(), { headers: { 'x-forwarded-for': cappedIp } });
    clients.push(cappedWs);
    await new Promise((resolve) => {
        cappedWs.on('open', () => cappedWs.send('40'));
        cappedWs.once('close', resolve);
        setTimeout(resolve, 2000);
    });
    assert.equal(cappedWs.readyState, WebSocket.CLOSED, 'socket exceeding MAX_SOCKETS_PER_IP is disconnected');
    mod.socketsPerIp.delete(cappedIp);
    await delay(80);
    const s7Probe = await c();
    assert.equal(s7Probe.readyState, WebSocket.OPEN, 'probe socket stays open under cap');
    assert.equal(mod.socketsPerIp.get('127.0.0.1'), 1, 'socketsPerIp tracks open sockets');
    close();
    await delay(80);
    assert.equal(mod.socketsPerIp.get('127.0.0.1'), undefined, 'socketsPerIp cleans up on disconnect');
    resetConnectionRate();

    // --- SRV-08: existing peer can reconnect/dedupe in a full room; new peer gets Room full ---
    const s8Rid = 's8-full-' + Date.now();
    const s8Existing = await c();
    await j(s8Existing, s8Rid, 'existing-peer');
    const s8Room = mod.rooms.get(s8Rid);
    const maxPeers = parseInt(process.env.MAX_PEERS_PER_ROOM) || 25;
    for (let i = 1; i < maxPeers; i++) {
        const fakeSid = `fake-sid-${i}`;
        s8Room.peers.add(fakeSid);
        s8Room.peerIds.set(fakeSid, `fake-peer-${i}`);
        s8Room.peerData.set(fakeSid, { peerId: `fake-peer-${i}`, lastSeen: Date.now() });
    }
    assert.equal(s8Room.peers.size, maxPeers);

    const s8Intruder = await c();
    s(s8Intruder, 'join_room', { roomId: s8Rid, peerId: 'new-intruder', protocolVersion: '1.0.0' });
    const [s8IntruderEv, s8IntruderData] = await a(s8Intruder);
    assert.equal(s8IntruderEv, 'error');
    assert.equal(s8IntruderData.message, 'Room full', 'new peer is rejected when room is full');

    const s8Reconnect = await c();
    const s8ReconnectRoom = await j(s8Reconnect, s8Rid, 'existing-peer');
    assert.equal(s8ReconnectRoom.roomId, s8Rid, 'existing peer can reconnect into a full room');
    close();
    resetConnectionRate();

    // --- SRV-12: invalid non-boolean desynced preserves existing flag ---
    const s12Rid = 's12-' + Date.now();
    const s12A = await c(), s12B = await c();
    await j(s12A, s12Rid, 's12-a');
    await j(s12B, s12Rid, 's12-b');
    s(s12A, 'peer_status', { status: 'heartbeat', desynced: true });
    await delay(50);
    s(s12A, 'peer_status', { status: 'heartbeat', desynced: 'invalid-bool' });
    await delay(50);
    const s12Peer = Array.from(mod.rooms.get(s12Rid).peerData.values()).find(p => p.peerId === 's12-a');
    assert.equal(s12Peer.desynced, true, 'non-boolean desynced preserves existing true flag');
    close();
    resetConnectionRate();

    console.log('All WebSocket integration tests passed (incl. host control mode)');
} catch(e) {
    console.error('FAILED:', e.stack || e.message);
    process.exitCode=1;
} finally {
    close();
    if (mod?.stopServerForTests) await mod.stopServerForTests();
}
