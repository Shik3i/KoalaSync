import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(extensionDir, '..');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(repoRoot, 'server', 'index.js'), 'utf8');

function between(source, startNeedle, endNeedle) {
    const start = source.indexOf(startNeedle);
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf(endNeedle, start + startNeedle.length);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
}

describe('3.7.2 content seek & playback guards', () => {
    it('keeps keyframe-snapped remote seeks from echoing back', () => {
        expect(contentSource).toContain('const EXPECTED_SEEK_TOLERANCE_SEC = 5.0;');
        expect(contentSource).toContain('const MIN_SEEK_DELTA = 1.0;');
        const seeked = between(contentSource, 'const handleSeeked = event => {', 'const handleSeeking = event => {');
        const seeking = between(contentSource, 'const handleSeeking = event => {', 'let lastVideoSrc = undefined;');
        expect(seeked).toContain('Math.abs(current - expectedSeekTime) < EXPECTED_SEEK_TOLERANCE_SEC');
        expect(seeking).toContain('Math.abs(current - expectedSeekTime) < EXPECTED_SEEK_TOLERANCE_SEC');
        // Old 1s window must be gone from both gates.
        expect(seeked).not.toContain('Math.abs(current - expectedSeekTime) < 1.0');
        expect(seeking).not.toContain('Math.abs(current - expectedSeekTime) < 1.0');
    });

    it('tracks expected seeks for page-API seeks and stops projecting across stalls', () => {
        const media = between(contentSource, 'function tryMediaAction(action, data, meta) {', 'function applyServerMediaAction');
        expect(media).toContain('_setSuppress(suppression, PAGE_API_ACTION_TIMEOUT_MS + 500);');
        expect(media).toContain('expectedSeekTime = targetTime;');
        expect(contentSource).toContain('function markPlaybackStalled(video, now = Date.now())');
        const baseline = between(contentSource, 'function getSeekBaseline(now = Date.now()) {', 'const PAGE_API_PLAYER_BRIDGE');
        expect(baseline).toContain('lastPlaybackPaused || lastPlaybackStalled');
        const waiting = between(contentSource, 'const handleWaiting = event => {', '// Seek filtering');
        expect(waiting).toContain('markPlaybackStalled(event.currentTarget)');
    });

    it('drops stale trailing play/pause flushes when a remote command arrives', () => {
        const command = between(contentSource, "if (message.type === 'SERVER_COMMAND') {", "if (message.type === 'EPISODE_SYNC_V2') {");
        expect(command).toContain('cancelPlayPauseCoalesce();');
        expect(command).toContain('Ignored remote SEEK within');
        expect(command).toContain('Math.abs(remoteTarget - localNow) < MIN_SEEK_DELTA');
        const canonical = between(contentSource, 'async function applyCanonicalMediaState', 'function pollSeekReady');
        expect(canonical).toContain('cancelPlayPauseCoalesce();');
    });

    it('does not treat every ended video as an episode transition', () => {
        const ended = between(contentSource, 'const handleEnded = event => {', 'function detachVideoListeners');
        expect(ended).toContain('transitionLike: false');
        expect(ended).not.toContain('transitionLike: true');
    });

    it('suspends instead of closing a bound audio route on pagehide', () => {
        const close = between(contentSource, 'function closeAudioContext() {', 'function setupAudioChain(videoEl) {');
        expect(close).toContain('retainedRoute.audioCtx === closingContext');
        expect(close).toContain('closingContext.suspend()');
    });
});

describe('3.7.2 background state & reconnect guards', () => {
    it('restores localSeq, eventQueue and storage before recovered timers can emit', () => {
        const state = between(backgroundSource, 'function ensureState() {', '// Start restoration immediately');
        const storageIndex = state.indexOf('storageInitialized = true;');
        const executeIndex = state.indexOf('executeForceSync();');
        const recoveredCancelIndex = state.indexOf("cancelEpisodeLobby('Timeout (recovered)');");
        expect(storageIndex).toBeGreaterThan(-1);
        expect(executeIndex).toBeGreaterThan(storageIndex);
        expect(recoveredCancelIndex).toBeGreaterThan(storageIndex);
    });

    it('preserves queue and lobby state across a ping-timeout reconnect', () => {
        expect(backgroundSource).toContain('forceDisconnect({ preserveEventQueue: true, preserveSession: true });');
        const fn = between(backgroundSource, 'function forceDisconnect(', 'function persistRoomIdleState()');
        expect(fn).toContain('preserveSession = false');
        expect(fn).toContain('if (!preserveSession)');
    });

    it('lets the server-authorized force-sync initiator EXECUTE through host-only', () => {
        const gate = between(backgroundSource, '// Host Control Mode (receiver-side backstop)', 'switch (event) {');
        expect(gate).toContain('lastForceSyncPrepareSenderId');
        expect(gate).toContain('isOwnForceSyncExecute');
    });

    it('queues FORCE_SYNC_ACK instead of jumping ahead of queued commands', () => {
        expect(backgroundSource).toContain("emit(EVENTS.FORCE_SYNC_ACK, { peerId, seq: localSeq });");
        expect(backgroundSource).not.toContain('emitLive(EVENTS.FORCE_SYNC_ACK');
    });

    it('resets per-sender sequence guards on join, room change and exit', () => {
        expect(backgroundSource).toContain('function resetLastSeqBySender()');
        const joined = between(backgroundSource, "if (data.status === 'joined') {", "} else if (data.status === 'left') {");
        expect(joined).toContain('delete lastSeqBySender[data.peerId];');
        expect(joined.indexOf('delete lastSeqBySender[data.peerId];'))
            .toBeLessThan(joined.indexOf('currentRoom.peers.push(createPeerData(data));'));
        const teardown = between(backgroundSource, 'async function performRoomSessionTeardown', 'async function endRoomSession');
        expect(teardown).toContain('resetLastSeqBySender();');
    });

    it('cancels a legacy lobby when its initiator leaves', () => {
        const left = between(backgroundSource, "} else if (data.status === 'left') {", '} else {');
        expect(left).toContain('episodeLobby.initiatorPeerId === data.peerId');
        expect(left).toContain("cancelEpisodeLobby('All other peers left')");
    });

    it('keeps live commands queued until canonical room data handling finished', () => {
        const roomData = between(backgroundSource, 'case EVENTS.ROOM_DATA: {', 'case EVENTS.CONTROL_MODE:');
        const canonicalIndex = roomData.indexOf('await handleCanonicalRoomData(data, queuePolicy.hasPendingLocalIntent);');
        const awaitingFalseIndex = roomData.indexOf('awaitingRoomData = false;');
        const flushIndex = roomData.indexOf('await flushEventQueue(replaySettings);');
        expect(canonicalIndex).toBeGreaterThan(-1);
        expect(awaitingFalseIndex).toBeGreaterThan(canonicalIndex);
        expect(flushIndex).toBeGreaterThan(awaitingFalseIndex);
    });
});

describe('3.7.2 relay cleanup behaviour', () => {
    it('keeps countdown rooms alive and expires stale lobby/target state', async () => {
        const relay = await import('../server/index.js');
        const now = Date.now();
        const makeRoom = (overrides = {}) => ({
            passwordHash: null,
            peers: new Set(['s1']),
            peerIds: new Map([['s1', 'p1']]),
            peerData: new Map([['s1', { peerId: 'p1', lastSeen: now }]]),
            lastActivity: now - 3 * 60 * 60 * 1000,
            hostPeerId: 'p1',
            controlMode: 'everyone',
            controllers: new Set(['p1']),
            forceSyncInitiator: null,
            mediaState: null,
            forceSyncTarget: null,
            forceSyncSuperseded: false,
            activeLobby: null,
            scheduledStart: null,
            episodeSyncV2: null,
            lastEpisodeSyncV2Id: null,
            ...overrides
        });
        const countdownId = 'countdown-room';
        const lobbyId = 'lobby-room';
        const targetId = 'target-room';
        relay.rooms.set(countdownId, makeRoom({
            scheduledStart: { targetAt: now + 60 * 60 * 1000, initiatorPeerId: 'p1', createdAt: now }
        }));
        relay.rooms.set(lobbyId, makeRoom({
            lastActivity: now,
            activeLobby: { expectedTitle: 'Ep 1', initiatorPeerId: 'p1', readyPeers: ['p1'], createdAt: now - 10 * 60 * 1000 }
        }));
        relay.rooms.set(targetId, makeRoom({
            lastActivity: now,
            forceSyncTarget: { initiatorPeerId: 'p1', targetTime: 0, preparedAt: now - 5 * 60 * 1000 }
        }));
        try {
            relay.cleanupInactiveRooms(now);
            expect(relay.rooms.has(countdownId)).toBe(true);
            expect(relay.rooms.get(countdownId).scheduledStart).not.toBeNull();
            expect(relay.rooms.get(lobbyId).activeLobby).toBeNull();
            expect(relay.rooms.get(targetId).forceSyncTarget).toBeNull();

            // Once the countdown target passed and no work remains, the room is pruned.
            relay.cleanupInactiveRooms(now + 2 * 60 * 60 * 1000);
            expect(relay.rooms.has(countdownId)).toBe(false);
        } finally {
            relay.rooms.delete(countdownId);
            relay.rooms.delete(lobbyId);
            relay.rooms.delete(targetId);
            await relay.stopServerForTests();
        }
    });
});

describe('3.7.2 relay guards', () => {
    it('does not broadcast left or dissolve the lobby on dedupe replacement', () => {
        expect(serverSource).toContain('preserveRejoinState = false');
        expect(serverSource).toContain('notifyRemainingPeers: false,');
        expect(serverSource).toContain('preserveRejoinState: true');
    });

    it('expires stale lobbies and force-sync targets', () => {
        expect(serverSource).toContain('function expireActiveLobby(room, now = Date.now())');
        expect(serverSource).toContain('function expireForceSyncTarget(room, now = Date.now())');
        expect(serverSource).toContain('createdAt: Date.now()');
    });

    it('uses the shared minimum scheduled-start lead time and keeps countdown rooms alive', () => {
        expect(serverSource).toContain('rawRemaining < MIN_SCHEDULED_START_MS');
        const cleanup = between(serverSource, 'export function cleanupInactiveRooms', 'const roomCleanupInterval');
        expect(cleanup).toContain('scheduledStart.targetAt > now');
        expect(cleanup).toContain('hasPendingRoomWork');
    });

    it('lets manual playback supersede an executing Episode Sync v2 transaction', () => {
        const relay = between(serverSource, 'const relayEvents = [', "socket.on(EVENTS.EPISODE_SYNC_V2");
        expect(relay).toContain("room.episodeSyncV2.phase === 'executing'");
        expect(relay).toContain('executeSupersede');
    });
});
