import express from 'express';
import { createServer } from 'http';
import net from 'node:net';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { EVENTS, ERROR_CODES, OFFICIAL_SERVER_TOKEN, PROTOCOL_VERSION, CONTROL_MODES, CAPABILITIES, FORCE_SYNC_TARGET_DELAY_WARNING, MAX_MEDIA_TIME, MAX_SCHEDULED_START_MS, MIN_SCHEDULED_START_MS, EPISODE_LOBBY_TIMEOUT, EPISODE_SYNC_V2_LOAD_TIMEOUT, EPISODE_SYNC_V2_PREPARE_TIMEOUT, EPISODE_SYNC_V2_EXECUTE_TIMEOUT } from '../shared/constants.js';
import { createChatEnvelope } from './chat.js';
import {
    commitForceSyncMediaState,
    snapshotMediaState,
    updateMediaStateFromControl
} from './media-state.js';
import {
    buildHealthPayload,
    checkCooldown,
    getCachedPayload,
    isAdminMetricsAuthorized,
    isAdminMetricsTokenStrong
} from './ops.js';
import {
    ROOM_LIST_COOLDOWN_MS,
    HEALTH_RATE_LIMIT_PER_MINUTE,
    ADMIN_METRICS_AUTH_RATE_LIMIT_PER_MINUTE,
    connectionCounts,
    failedAuthAttempts,
    eventCounts,
    chatMessageCounts,
    healthCounts,
    adminMetricsAuthCounts,
    roomListCooldowns,
    leaveRoomCounts,
    rateLimitDenied,
    checkAuthRate,
    recordAuthFailure,
    checkConnectionRate,
    checkEventRate,
    checkChatMessageRate,
    checkHealthRate,
    checkAdminMetricsAuthRate,
    checkLeaveRoomRate,
    startRateLimitCleanup,
    stopRateLimitCleanup,
    clearRateLimitMaps
} from './rate-limiter.js';

// Re-export for external consumers (tests, ops)
export {
    HEALTH_RATE_LIMIT_PER_MINUTE,
    ADMIN_METRICS_AUTH_RATE_LIMIT_PER_MINUTE,
    healthCounts,
    adminMetricsAuthCounts,
    connectionCounts,
    eventCounts,
    rateLimitDenied
};

dotenv.config();

function hashPassword(password) {
    if (!password) return null;
    const salt = process.env.SERVER_SALT || 'koalasync_salt_3i';
    return crypto.createHmac('sha256', salt).update(password).digest('hex');
}

function parseNonNegativeInt(rawValue, fallback) {
    if (rawValue === undefined || rawValue === null) return fallback;
    const trimmed = String(rawValue).trim();
    if (!/^\d+$/.test(trimmed)) return fallback;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function parsePositiveInt(rawValue, fallback) {
    const parsed = parseNonNegativeInt(rawValue, fallback);
    return parsed > 0 ? parsed : fallback;
}

const PORT = process.env.PORT || 3000;
const MAX_ROOMS = parseInt(process.env.MAX_ROOMS) || 1000;
const MAX_PEERS_PER_ROOM = parseInt(process.env.MAX_PEERS_PER_ROOM) || 25;
const MAX_SOCKETS_PER_IP = parsePositiveInt(process.env.MAX_SOCKETS_PER_IP, 50);
const TRUST_PROXY = parseNonNegativeInt(process.env.TRUST_PROXY, 1);
const MIN_VERSION = process.env.MIN_VERSION || '1.0.0';
const ADMIN_METRICS_TOKEN = process.env.ADMIN_METRICS_TOKEN || '';
const HEALTH_RESPONSE_CACHE_TTL_MS = 60000;

export { MAX_SOCKETS_PER_IP, TRUST_PROXY };

if (!isAdminMetricsTokenStrong(ADMIN_METRICS_TOKEN)) {
    console.warn('[SECURITY] ADMIN_METRICS_TOKEN is set but shorter than 32 characters. Use a long random token.');
}

if (!process.env.SERVER_SALT) {
    console.warn('[SECURITY] SERVER_SALT is not set — using the built-in default salt (public in the repo). Set a unique SERVER_SALT so room-password hashes are not computed with a known salt.');
}

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY); // For real client IP through reverse proxy (0 = direct exposure)

export const healthResponseCache = new Map();

// Health Check with Rate Limiting
app.get('/', (req, res) => {
    const clientIp = req.ip;
    if (!checkHealthRate(clientIp)) {
        return res.status(429).json({ error: 'Too many requests. Try again later.' });
    }
    res.set('Cache-Control', 'no-store');
    res.json(getCachedPayload(
        healthResponseCache,
        'root',
        HEALTH_RESPONSE_CACHE_TTL_MS,
        () => ({ status: 'online', service: 'KoalaSync Relay' })
    ));
});

app.get('/health', (req, res) => {
    const clientIp = req.ip;
    if (!checkHealthRate(clientIp)) {
        return res.status(429).json({ error: 'Rate limited' });
    }
    const authHeader = req.get('authorization');
    const includeMetrics = isAdminMetricsAuthorized(authHeader, ADMIN_METRICS_TOKEN);
    if (ADMIN_METRICS_TOKEN && authHeader && !includeMetrics && !checkAdminMetricsAuthRate(clientIp)) {
        return res.status(429).json({ error: 'Rate limited' });
    }
    res.set('Cache-Control', 'no-store');
    res.json(getCachedPayload(
        healthResponseCache,
        includeMetrics ? 'health-admin' : 'health-basic',
        HEALTH_RESPONSE_CACHE_TTL_MS,
        () => buildHealthPayload({
            rooms,
            connections: io.engine?.clientsCount ?? 0,
            includeMetrics,
            uptime: process.uptime(),
            rateLimitSizes: {
                connections: connectionCounts.size,
                events: eventCounts.size,
                chatMessages: chatMessageCounts.size,
                health: healthCounts.size,
                adminMetricsAuth: adminMetricsAuthCounts.size,
                authFailures: failedAuthAttempts.size,
                roomList: roomListCooldowns.size,
                leaveRoom: leaveRoomCounts.size
            },
            rateLimitDenied
        })
    ));
});

export const httpServer = createServer(app);

// Socket.IO setup with security constraints
export const io = new Server(httpServer, {
    cors: {
        origin: (origin, callback) => {
            if (!origin || origin === 'https://sync.koalastuff.net' || origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) {
                callback(null, true);
            } else {
                log('CORS', `Rejected origin: ${(origin || '').replace(/[\r\n]/g, '')}`);
                callback(new Error('Not allowed by CORS'));
            }
        },
        methods: ["GET", "POST"]
    },
    maxHttpBufferSize: 4096, // 4KB max per message (headroom for JOIN_ROOM payloads)
    transports: ['websocket'],
    allowUpgrades: false
});

startRateLimitCleanup(io);

/**
 * In-memory storage
 */
export const rooms = new Map();
const socketToRoom = new Map();
const peerToSocket = new Map(); // `${roomId}:${peerId}` -> socketId (room-scoped lookup)
export const socketsPerIp = new Map(); // clientIp -> concurrent open socket count
const roomCreationLocks = new Map(); // roomId -> Promise (prevents race on room creation)
const peerJoinLocks = new Map(); // peerId -> Promise (prevents race on same peerId joins)

function peerSocketKey(roomId, peerId) {
    return `${roomId}:${peerId}`;
}

export function resolveClientIp(socket, trustProxyHops = TRUST_PROXY) {
    const remoteAddress = typeof socket?.handshake?.address === 'string'
        ? socket.handshake.address.trim()
        : '';
    if (trustProxyHops <= 0) return remoteAddress;
    const rawForwarded = socket?.handshake?.headers?.['x-forwarded-for'];
    const forwardedFor = Array.isArray(rawForwarded) ? rawForwarded.join(',') : rawForwarded;
    if (typeof forwardedFor !== 'string' || forwardedFor.length === 0) return remoteAddress;
    const parts = forwardedFor
        .slice(0, 1024)
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    if (parts.length === 0) return remoteAddress;
    const idx = parts.length - trustProxyHops;
    const candidate = idx >= 0 ? parts[idx] : parts[0];
    if (!candidate || candidate.length > 45 || net.isIP(candidate) === 0) {
        return remoteAddress;
    }
    return candidate;
}

export function sanitizeLogValue(value, maxLen = 64) {
    return String(value ?? '')
        .replace(/[\r\n\x00-\x1f\x7f]/g, '')
        .slice(0, maxLen);
}

// Host Control Mode: events a non-host guest may NOT initiate while a room is in
// 'host-only' mode (they would move/disrupt everyone). Reactions like FORCE_SYNC_ACK,
// EPISODE_READY, PEER_STATUS heartbeats remain allowed for all peers.
const HOST_ONLY_GATED_EVENTS = new Set([
    EVENTS.PLAY,
    EVENTS.PAUSE,
    EVENTS.SEEK,
    EVENTS.FORCE_SYNC_PREPARE,
    EVENTS.FORCE_SYNC_EXECUTE,
    EVENTS.EPISODE_LOBBY,
    EVENTS.EPISODE_LOBBY_CANCEL,
    EVENTS.SCHEDULED_START,
    EVENTS.SCHEDULED_START_CANCEL
]);

// Current clients sequence room-moving media commands. The relay mirrors the
// receiver-side stale guard so a frame ignored by live peers cannot become the
// canonical snapshot shown to a later joiner. Legacy clients omit seq entirely
// and retain their pre-feature behavior.
const SEQUENCED_ROOM_EVENTS = new Set([
    EVENTS.PLAY,
    EVENTS.PAUSE,
    EVENTS.SEEK,
    EVENTS.FORCE_SYNC_PREPARE,
    EVENTS.FORCE_SYNC_EXECUTE
]);

// How long an unresolved FORCE_SYNC_PREPARE target may block new Episode Sync
// v2 transactions after its initiator vanished. Relayed EXECUTEs still work
// while the target exists; this only stops a dead choreography from blocking
// the room forever.
const FORCE_SYNC_TARGET_TTL_MS = 60000;

function expireActiveLobby(room, now = Date.now()) {
    const lobby = room?.activeLobby;
    if (!lobby) return false;
    const createdAt = Number.isFinite(lobby.createdAt) ? lobby.createdAt : 0;
    if (createdAt > 0 && now - createdAt <= EPISODE_LOBBY_TIMEOUT) return false;
    room.activeLobby = null;
    log('ROOM', 'Expired stale episode lobby');
    return true;
}

function expireForceSyncTarget(room, now = Date.now()) {
    const target = room?.forceSyncTarget;
    if (!target) return false;
    const preparedAt = Number.isFinite(target.preparedAt) ? target.preparedAt : 0;
    if (preparedAt > 0 && now - preparedAt <= FORCE_SYNC_TARGET_TTL_MS) return false;
    room.forceSyncTarget = null;
    if (room.forceSyncInitiator === target.initiatorPeerId) room.forceSyncInitiator = null;
    room.forceSyncSuperseded = false;
    log('ROOM', 'Expired unresolved force-sync target');
    return true;
}

const EPISODE_SYNC_V2_HARD_SUPERSEDING_EVENTS = new Set([
    EVENTS.FORCE_SYNC_PREPARE,
    EVENTS.FORCE_SYNC_EXECUTE,
    EVENTS.EPISODE_LOBBY
]);

const EPISODE_SYNC_V2_PREPARE_SUPERSEDING_EVENTS = new Set([
    EVENTS.PLAY,
    EVENTS.PAUSE,
    EVENTS.SEEK
]);

// Features this relay supports, advertised to clients in ROOM_DATA so they can
// enable matching UI/behavior only when the server actually backs it. Append a
// flag here when a new server-gated feature ships (e.g. co-host promotion).
const SERVER_CAPABILITIES = [
    CAPABILITIES.HOST_CONTROL,
    CAPABILITIES.CO_HOST,
    CAPABILITIES.CHAT,
    CAPABILITIES.CHAT_V1,
    CAPABILITIES.MEDIA_STATE_V1,
    CAPABILITIES.EPISODE_SYNC_V2,
    CAPABILITIES.SCHEDULED_START
];

function snapshotScheduledStart(room, now = Date.now()) {
    const active = room?.scheduledStart;
    if (!active || !Number.isFinite(active.targetAt)) return null;
    if (active.targetAt <= now) {
        room.scheduledStart = null;
        return null;
    }
    return {
        targetAt: active.targetAt,
        remainingMs: Math.max(0, active.targetAt - now),
        serverNow: now,
        initiatorPeerId: active.initiatorPeerId || null,
        initiatorName: active.initiatorName || null,
        label: active.label || '',
        createdAt: active.createdAt || now
    };
}

function normalizeClientCapabilities(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.slice(0, 16)
        .filter(capability => typeof capability === 'string')
        .map(capability => capability.substring(0, 32))
        .filter(capability => capability === CAPABILITIES.CHAT_V1
            || capability === CAPABILITIES.MEDIA_STATE_V1
            || capability === CAPABILITIES.EPISODE_SYNC_V2)
    )];
}

function clientSupportsChat(socket) {
    return Array.isArray(socket?.data?.clientCapabilities) &&
        socket.data.clientCapabilities.includes(CAPABILITIES.CHAT_V1);
}

function clientSupportsMediaState(socket) {
    return Array.isArray(socket?.data?.clientCapabilities)
        && socket.data.clientCapabilities.includes(CAPABILITIES.MEDIA_STATE_V1);
}

function clientSupportsEpisodeSyncV2(socket) {
    return Array.isArray(socket?.data?.clientCapabilities)
        && socket.data.clientCapabilities.includes(CAPABILITIES.EPISODE_SYNC_V2);
}

function normalizeExpectedEpisodeId(value) {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toUpperCase().substring(0, 16);
    return /^(?:S\d{1,4}E\d{1,4}|EP\d{1,6})$/.test(normalized)
        ? normalized
        : null;
}

function publicEpisodeSyncV2(transaction, phase = null) {
    if (!transaction) return null;
    const publicPhase = phase || (transaction.phase === 'loading'
        ? 'lobby'
        : (transaction.phase === 'preparing' ? 'prepare' : 'execute'));
    return {
        transactionId: transaction.transactionId,
        phase: publicPhase,
        expectedTitle: transaction.expectedTitle,
        expectedEpisodeId: transaction.expectedEpisodeId || null,
        initiatorPeerId: transaction.initiatorPeerId,
        participants: [...transaction.participants],
        loadedPeers: [...transaction.loadedPeers],
        preparedPeers: [...transaction.preparedPeers],
        executedPeers: [...(transaction.executedPeers || [])],
        createdAt: transaction.createdAt,
        remainingMs: Number.isFinite(transaction.deadlineAt)
            ? Math.max(0, transaction.deadlineAt - Date.now())
            : 0,
        revision: transaction.revision
    };
}

function emitEpisodeSyncV2ToParticipants(roomId, room, transaction, payload) {
    const participantIds = new Set(transaction.participants);
    for (const socketId of room.peers) {
        const participant = room.peerData.get(socketId);
        const participantSocket = io.sockets.sockets.get(socketId);
        if (!participantIds.has(participant?.peerId) || !clientSupportsEpisodeSyncV2(participantSocket)) continue;
        participantSocket.emit(EVENTS.EPISODE_SYNC_V2, payload);
    }
}

function clearEpisodeSyncV2Timer(transaction) {
    if (!transaction?.timeout) return;
    clearTimeout(transaction.timeout);
    transaction.timeout = null;
}

function cancelEpisodeSyncV2(roomId, room, reason, failedPeerId = null, { settlePaused = false } = {}) {
    const transaction = room?.episodeSyncV2;
    if (!transaction) return false;
    clearEpisodeSyncV2Timer(transaction);
    const shouldSettlePaused = settlePaused || transaction.phase === 'executing';
    if (shouldSettlePaused) {
        updateMediaStateFromControl(
            room,
            EVENTS.PAUSE,
            { currentTime: 0, mediaTitle: transaction.expectedTitle },
            transaction.initiatorPeerId,
            { now: Date.now(), senderPlaybackState: 'paused', senderMediaTitle: transaction.expectedTitle }
        );
    }
    room.episodeSyncV2 = null;
    room.lastEpisodeSyncV2Id = transaction.transactionId;
    emitEpisodeSyncV2ToParticipants(roomId, room, transaction, {
        ...publicEpisodeSyncV2(transaction, 'cancel'),
        senderId: transaction.initiatorPeerId,
        reason: typeof reason === 'string' ? reason.substring(0, 32) : 'cancelled',
        failedPeerId: typeof failedPeerId === 'string' ? failedPeerId.substring(0, 16) : undefined,
        settlePlaybackState: shouldSettlePaused ? 'paused' : undefined,
        targetTime: shouldSettlePaused ? 0 : undefined,
        remainingMs: 0
    });
    return true;
}

function scheduleEpisodeSyncV2Deadline(roomId, room, transaction, timeoutMs) {
    clearEpisodeSyncV2Timer(transaction);
    transaction.deadlineAt = Date.now() + timeoutMs;
    transaction.timeout = setTimeout(() => {
        if (room.episodeSyncV2 !== transaction) return;
        const timeoutReason = transaction.phase === 'loading'
            ? 'load_timeout'
            : (transaction.phase === 'preparing' ? 'prepare_timeout' : 'execute_timeout');
        cancelEpisodeSyncV2(roomId, room, timeoutReason, null, {
            settlePaused: transaction.phase === 'executing'
        });
    }, timeoutMs);
    transaction.timeout.unref?.();
}

function roomFullySupportsEpisodeSyncV2(room) {
    if (!room || room.peers.size === 0) return false;
    for (const socketId of room.peers) {
        if (!clientSupportsEpisodeSyncV2(io.sockets.sockets.get(socketId))) return false;
    }
    return true;
}

export function expireEpisodeSyncV2Transactions(now = Date.now()) {
    for (const [roomId, room] of rooms) {
        const transaction = room.episodeSyncV2;
        if (transaction && Number.isFinite(transaction.deadlineAt) && transaction.deadlineAt <= now) {
            const timeoutReason = transaction.phase === 'loading'
                ? 'load_timeout'
                : (transaction.phase === 'preparing' ? 'prepare_timeout' : 'execute_timeout');
            cancelEpisodeSyncV2(roomId, room, timeoutReason, null, {
                settlePaused: transaction.phase === 'executing'
            });
        }
    }
}

// M-4: minimum interval between CONTROL_MODE changes per room. Stops a rapidly
// toggling host from thrashing every guest's UI (locked/unlocked/locked...) and
// from generating one broadcast per toggle across all peers.
const CONTROL_MODE_MIN_INTERVAL_MS = 500;

// Canonical control-mode/role snapshot sent to clients. controllers always includes
// the owner (hostPeerId). Built in one place so every emit stays consistent.
function controlModePayload(room) {
    return {
        controlMode: room.controlMode,
        hostPeerId: room.hostPeerId,
        controllers: room.controllers ? Array.from(room.controllers) : (room.hostPeerId ? [room.hostPeerId] : [])
    };
}

function log(type, message, details = '') {
    const debugLogging = process.env.DEBUG_LOGGING === '1';
    const isVerbose = type === 'CONN' || type === 'ROOM' || type === 'DEDUPE' || type === 'CORS' || type === 'ACKDROP';
    if (!debugLogging && isVerbose) return;

    const timestamp = new Date().toISOString();
    const safeType = sanitizeLogValue(type, 16);
    const safeMessage = sanitizeLogValue(message, 512);
    const safeDetails = details === '' ? '' : sanitizeLogValue(details, 1024);
    console.log(`[${timestamp}] [${safeType}] ${safeMessage}`, safeDetails);
}

/**
 * Central peer teardown. Removes a socket from all room state and notifies
 * remaining peers. Call this from every disconnect/leave/reaper/dedupe path.
 *
 * @param {string}  socketId   - The socket.id being removed.
 * @param {string}  roomId     - The room it belongs to.
 * @param {string}  reason     - Log label ('disconnect', 'leave', 'reaper', 'dedupe', 'room-switch').
 * @param {object}  options
 * @param {boolean} options.notifyRemainingPeers - Whether to emit room-state updates after removal.
 */
function removePeerFromRoom(socketId, roomId, reason, { notifyRemainingPeers = true, preserveRejoinState = false } = {}) {
    const room = rooms.get(roomId);
    if (!room) return;

    const peerData = room.peerData.get(socketId);
    if (!peerData) return; // Already cleaned up

    const { peerId } = peerData;

    // V2 freezes its participant set. Losing any participant invalidates the
    // barrier; continuing with a smaller set could execute before a reconnecting
    // player has actually prepared.
    if (room.episodeSyncV2?.participants.includes(peerId)) {
        cancelEpisodeSyncV2(roomId, room, 'participant_left', peerId);
    }

    // 1. Remove from room data structures
    room.peers.delete(socketId);
    room.peerIds.delete(socketId);
    room.peerData.delete(socketId);

    // 2. Remove from global maps
    socketToRoom.delete(socketId);
    const peerKey = peerSocketKey(roomId, peerId);
    const currentSocketId = peerToSocket.get(peerKey);
    if (currentSocketId === socketId) {
        peerToSocket.delete(peerKey);
    }

    // 3. Notify remaining peers (use io.to so the removed socket itself
    //    doesn't receive it — it has already left or is disconnecting)
    const isPeerStillConnected = Array.from(room.peerData.values()).some(data => data.peerId === peerId);
    if (notifyRemainingPeers && !isPeerStillConnected) {
        io.to(roomId).emit(EVENTS.PEER_STATUS, { peerId, status: 'left' });
    }

    // 3.5. Clean up active lobby if a peer leaves. A dedupe kill immediately
    //      replaces the same peerId with a new socket, so it must not dissolve
    //      the lobby or drop this peer's ready state.
    if (room.activeLobby && !preserveRejoinState) {
        expireActiveLobby(room);
    }
    if (room.activeLobby && !preserveRejoinState) {
        room.activeLobby.readyPeers = room.activeLobby.readyPeers.filter(id => id !== peerId);
        if (room.peers.size <= 1 || room.activeLobby.initiatorPeerId === peerId) {
            room.activeLobby = null; // Dissolve lobby
        }
    }

    // 3.6. Host Control Mode: if the host left (and isn't still connected via another
    //      socket), fall back to 'everyone' so the room never gets stuck locked, and
    //      reassign host to the earliest remaining peer so the feature stays usable.
    //      (v1: immediate fallback, no grace period — see host-control-mode docs.)
    //      Skip while a join for this peerId is in flight (peerJoinLocks holds it):
    //      that's the reconnect / second-tab case where the same peerId is being
    //      re-added right after the dedupe kicked the old socket. Demoting there
    //      would silently unlock the room on every second-tab open.
    //      NOTE: this does *not* cover a true network blip where the old socket's
    //      'disconnect' fires before the new socket acquires its join lock — in that
    //      window peerJoinLocks is empty, so the fallback fires. Documented v1
    //      limitation (no host grace period); see KNOWN_LIMITATIONS.md.
    const peerRejoining = peerJoinLocks.has(peerId);
    const peerGone = !isPeerStillConnected && !peerRejoining;
    if (room.peers.size === 1 && !peerRejoining) {
        const remainingSocketId = room.peers.values().next().value;
        const remainingSocket = io.sockets.sockets.get(remainingSocketId);
        if (!clientSupportsMediaState(remainingSocket)) {
            // Pre-feature extensions suppress PLAY/PAUSE/SEEK while solo. Their
            // last canonical snapshot can therefore become stale before the next
            // join; absence is safer than applying known-unreliable room truth.
            room.mediaState = null;
        }
    }
    if (peerGone && room.controllers && room.peers.size > 0) {
        const wasController = room.controllers.has(peerId);
        room.controllers.delete(peerId);
        // Release the post-demotion exemption, but retain the validated target:
        // an authorized initiator may reconnect and finish the already-visible
        // choreography. A newer PREPARE still replaces it normally.
        if (room.forceSyncInitiator === peerId) room.forceSyncInitiator = null;
        if (room.hostPeerId === peerId) {
            // Owner left → reassign owner + fall back to 'everyone' so the room is
            // never stuck locked, and reset the controller set to just the new owner.
            const nextPeerData = room.peerData.values().next().value;
            room.hostPeerId = nextPeerData ? nextPeerData.peerId : null;
            room.controlMode = CONTROL_MODES.EVERYONE;
            room.controllers = new Set(room.hostPeerId ? [room.hostPeerId] : []);
            if (notifyRemainingPeers) io.to(roomId).emit(EVENTS.CONTROL_MODE, controlModePayload(room));
            log('ROOM', `Owner left room ${roomId.substring(0, 3)}*** — fell back to 'everyone', new owner: ${room.hostPeerId}`);
        } else if (wasController) {
            // A co-host left → keep the mode, just broadcast the updated controller list.
            if (notifyRemainingPeers) io.to(roomId).emit(EVENTS.CONTROL_MODE, controlModePayload(room));
            log('ROOM', `Controller ${peerId} left room ${roomId.substring(0, 3)}***`);
        }
    }

    // 4. Delete empty room
    if (room.peers.size === 0) {
        clearEpisodeSyncV2Timer(room.episodeSyncV2);
        rooms.delete(roomId);
        log('ROOM', `Deleted empty room after ${reason}: ${roomId.substring(0, 3)}***`);
    }

    log('ROOM', `Peer ${peerId} removed (${reason}) from room ${roomId.substring(0, 3)}***`);
}

io.on('connection', (socket) => {
    // Get real client IP behind configured proxy hop boundary
    const clientIp = resolveClientIp(socket);
    socket._clientIp = clientIp;

    // 0. Per-IP concurrent open socket cap
    const currentIpSockets = socketsPerIp.get(clientIp) || 0;
    if (currentIpSockets >= MAX_SOCKETS_PER_IP) {
        log('SECURITY', `Concurrent socket limit exceeded for IP: ${clientIp}`);
        socket.disconnect(true);
        return;
    }

    // 1. Connection Rate Limit
    if (!checkConnectionRate(clientIp)) {
        log('SECURITY', `Rate limit exceeded for IP: ${clientIp}`);
        socket.disconnect(true);
        return;
    }

    socketsPerIp.set(clientIp, currentIpSockets + 1);
    let ipSocketTracked = true;
    const releaseIpSocket = () => {
        if (!ipSocketTracked) return;
        ipSocketTracked = false;
        const count = socketsPerIp.get(clientIp) || 0;
        if (count <= 1) {
            socketsPerIp.delete(clientIp);
        } else {
            socketsPerIp.set(clientIp, count - 1);
        }
    };
    socket.once('disconnect', releaseIpSocket);

    // 2. Token & Version Validation
    const clientToken = socket.handshake.query.token;
    const clientVersion = socket.handshake.query.version;

    if (clientToken !== OFFICIAL_SERVER_TOKEN) {
        log('AUTH', `Unauthorized connection attempt from ${clientIp}`);
        socket.emit(EVENTS.ERROR, { message: 'Unauthorized' });
        releaseIpSocket();
        socket.disconnect(true);
        return;
    }

    if (clientVersion) {
        if (typeof clientVersion !== 'string') {
            log('AUTH', `Invalid version type from ${clientIp}`);
            socket.emit(EVENTS.ERROR, { message: 'Invalid version format' });
            releaseIpSocket();
            socket.disconnect(true);
            return;
        }
        const safeClientVersion = sanitizeLogValue(clientVersion, 32);
        const parts = clientVersion.split('.').map(Number);
        const cMaj = parts[0], cMin = parts[1], cPatch = parts[2] || 0;
        const [mMaj, mMin, mPatch] = MIN_VERSION.split('.').map(Number);
        if (isNaN(cMaj) || isNaN(cMin) || isNaN(cPatch)) {
            log('AUTH', `Invalid version format (${safeClientVersion}) from ${clientIp}`);
            socket.emit(EVENTS.ERROR, { message: 'Invalid version format' });
            releaseIpSocket();
            socket.disconnect(true);
            return;
        }
        const tooOld = cMaj < mMaj || (cMaj === mMaj && cMin < mMin) || (cMaj === mMaj && cMin === mMin && cPatch < mPatch);
        if (tooOld) {
            log('AUTH', `Version too old (${safeClientVersion}) from ${clientIp}`);
            socket.emit(EVENTS.ERROR, { message: `Version too old. Minimum: ${MIN_VERSION}` });
            releaseIpSocket();
            socket.disconnect(true);
            return;
        }
    }

    log('CONN', `New connection: ${socket.id} from ${clientIp}`);

    socket.on(EVENTS.JOIN_ROOM, async (payload) => {
        if (!checkEventRate(socket.id)) {
            log('SECURITY', `Event rate limit exceeded for socket (JOIN): ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        if (!payload || typeof payload.roomId !== 'string') return;

        // --- S-1 & S-5: Sanitize and clamp all incoming fields ---
        const password        = typeof payload.password === 'string' ? payload.password.substring(0, 128) : null;
        const peerId          = typeof payload.peerId === 'string' ? payload.peerId.substring(0, 16) : null;
        const protocolVersion = typeof payload.protocolVersion === 'string' ? payload.protocolVersion.substring(0, 16) : null;
        const roomId   = String(payload.roomId || '').replace(/[^a-zA-Z0-9\-]/g, '').substring(0, 64);
        const username = typeof payload.username  === 'string' ? payload.username.substring(0, 30)  : null;
        const tabTitle = typeof payload.tabTitle  === 'string' ? payload.tabTitle.substring(0, 100) : null;
        const mediaTitle = typeof payload.mediaTitle === 'string' ? payload.mediaTitle.substring(0, 100) : null;
        const clientCapabilities = normalizeClientCapabilities(payload.clientCapabilities);

        if (!roomId || !peerId) return; // Guard: empty or invalid after sanitization
        if (!socket.connected) return;

        try {
            // Protocol check
            if (protocolVersion !== PROTOCOL_VERSION) {
                log('AUTH', `Protocol mismatch from ${peerId}: ${protocolVersion}`);
                socket.emit(EVENTS.ERROR, { message: 'Incompatible protocol version' });
                return;
            }

            // Cleanup old room if re-joining
            const oldMapping = socketToRoom.get(socket.id);
            if (oldMapping && oldMapping.roomId === roomId && oldMapping.peerId === peerId) {
                const existingRoom = rooms.get(roomId);
                if (existingRoom?.episodeSyncV2) {
                    cancelEpisodeSyncV2(roomId, existingRoom, 'membership_changed', peerId);
                }
                socket.data.clientCapabilities = clientCapabilities;
                if (existingRoom) {
                    const snapshotAt = Date.now();
                    existingRoom.lastActivity = snapshotAt;
                    socket.emit(EVENTS.ROOM_DATA, {
                        roomId,
                        peers: Array.from(existingRoom.peers).map(sid => existingRoom.peerData.get(sid)),
                        activeLobby: existingRoom.activeLobby || null,
                        hostPeerId: existingRoom.hostPeerId || null,
                        controlMode: existingRoom.controlMode || CONTROL_MODES.EVERYONE,
                        controllers: existingRoom.controllers ? Array.from(existingRoom.controllers) : [],
                        mediaState: snapshotMediaState(existingRoom.mediaState, snapshotAt),
                        scheduledStart: snapshotScheduledStart(existingRoom, snapshotAt),
                        episodeSyncV2: existingRoom.episodeSyncV2?.participants.includes(peerId)
                            && clientSupportsEpisodeSyncV2(socket)
                            ? publicEpisodeSyncV2(existingRoom.episodeSyncV2)
                            : null,
                        capabilities: SERVER_CAPABILITIES
                    });
                }
                return;
            }
            if (oldMapping && oldMapping.roomId !== roomId) {
                socket.leave(oldMapping.roomId);
                removePeerFromRoom(socket.id, oldMapping.roomId, 'room-switch');
            }

            const ip = socket._clientIp || socket.handshake.address;
            if (!checkAuthRate(ip, roomId)) {
                log('AUTH', `Auth rate limit blocked ${ip} from room ${roomId.substring(0, 3)}***`);
                socket.emit(EVENTS.ERROR, { message: "Too many failed attempts. Try again later." });
                return;
            }

            let room = rooms.get(roomId);
            let createdByMe = false;

            if (!room) {
                // Acquire per-room creation lock to prevent race conditions
                let lockPromise = roomCreationLocks.get(roomId);
                if (lockPromise) {
                    await lockPromise;
                    if (!socket.connected) return;
                    room = rooms.get(roomId);
                }
                if (!room) {
                    // Create and store lock before async boundary
                    let resolveLock;
                    lockPromise = new Promise(resolve => { resolveLock = resolve; });
                    roomCreationLocks.set(roomId, lockPromise);
                    try {
                        if (rooms.size >= MAX_ROOMS) {
                            log('ROOM', `Server at capacity: ${rooms.size}/${MAX_ROOMS} rooms — rejecting join`);
                            socket.emit(EVENTS.ERROR, { message: "Server capacity reached" });
                            return;
                        }

                        const passwordHash = hashPassword(password);
                        room = {
                            passwordHash,
                            peers: new Set(),
                            peerIds: new Map(),
                            peerData: new Map(),
                            lastActivity: Date.now(),
                            // Host Control Mode: creator (first joiner) is the host/owner.
                            hostPeerId: peerId,
                            controlMode: CONTROL_MODES.EVERYONE,
                            lastControlModeChangeAt: 0, // M-4: per-room debounce for control-mode toggles
                            lastRoleChangeAt: 0, // M-4: per-room debounce for role promote/demote
                            // Co-Host: peers allowed to drive in 'host-only'. Always includes the owner.
                            controllers: new Set([peerId]),
                            // H-1: peerId of the in-flight force-sync initiator. Lets a demoted
                            // controller's FORCE_SYNC_EXECUTE through the host-only gate — without
                            // it, demoting a co-host mid-force-sync would drop their EXECUTE and
                            // leave every peer stuck paused.
                            forceSyncInitiator: null,
                            // Canonical Media State v1 is lazy, room-local and absent until
                            // the first accepted command establishes a trustworthy position.
                            mediaState: null,
                            // PREPARE is choreography, not stable room intent. Retain its
                            // validated target only so the matching EXECUTE can commit it.
                            forceSyncTarget: null,
                            // Distinguishes an unknown target after relay restart from a
                            // transaction explicitly replaced by newer room playback.
                            forceSyncSuperseded: false,
                            activeLobby: null,
                            scheduledStart: null,
                            episodeSyncV2: null,
                            lastEpisodeSyncV2Id: null
                        };
                        rooms.set(roomId, room);
                        createdByMe = true;
                        log('ROOM', `Created room: ${roomId.substring(0, 3)}***`);
                    } finally {
                        roomCreationLocks.delete(roomId);
                        resolveLock();
                    }
                }
            }

            if (!room) {
                socket.emit(EVENTS.ERROR, { message: "Join error" });
                return;
            }
            expireActiveLobby(room);
            expireForceSyncTarget(room);

            let peerLockPromise = peerJoinLocks.get(peerId);
            if (peerLockPromise) {
                await peerLockPromise;
                if (!socket.connected) return;
                room = rooms.get(roomId);
                if (!room) {
                    socket.emit(EVENTS.ERROR, { message: "Room no longer exists" });
                    return;
                }
            }
            let resolvePeerLock;
            peerLockPromise = new Promise(resolve => { resolvePeerLock = resolve; });
            peerJoinLocks.set(peerId, peerLockPromise);
            try {
                if (!socket.connected) return;
                if (!createdByMe) {
                if (room.passwordHash) {
                    if (!password || hashPassword(password) !== room.passwordHash) {
                        recordAuthFailure(ip, roomId);
                        log('AUTH', `Invalid password from ${ip} for room ${roomId.substring(0, 3)}***`);
                        socket.emit(EVENTS.ERROR, { message: "Invalid password" });
                        return;
                    }
                }
                // Peer Deduplication: compute replaceable sockets before enforcing capacity
                // so an existing peer can reconnect or open a second tab in a full room.
                const dedupeSids = [];
                for (const [sid, data] of room.peerData.entries()) {
                    if (data.peerId === peerId && sid !== socket.id) {
                        dedupeSids.push(sid);
                    }
                }
                if (room.peers.size - dedupeSids.length >= MAX_PEERS_PER_ROOM) {
                    log('ROOM', `Room full (${room.peers.size}/${MAX_PEERS_PER_ROOM}): ${roomId.substring(0, 3)}***`);
                    socket.emit(EVENTS.ERROR, { message: "Room full" });
                    return;
                }

                // A v2 barrier freezes the exact socket membership at START.
                // Any successful late join or reconnect invalidates that
                // snapshot; cancel before dedupe/add so no prepared/executed ACK
                // from the previous membership can complete the transaction.
                if (room.episodeSyncV2) {
                    cancelEpisodeSyncV2(roomId, room, 'membership_changed', peerId);
                }

                for (const sid of dedupeSids) {
                    // Re-check: the socket might have been replaced by another concurrent join
                    const currentMapping = room.peerData.get(sid);
                    if (!currentMapping || currentMapping.peerId !== peerId) continue;
                    
                    const oldSocket = io.sockets.sockets.get(sid);
                    if (oldSocket) {
                        oldSocket.emit(EVENTS.ERROR, { message: 'Deduplication: Another session with this ID joined. Disconnecting...' });
                        oldSocket.leave(roomId);
                        oldSocket.disconnect(true);
                        log('DEDUPE', `Kicked old session for peer ${peerId}`);
                    }
                    removePeerFromRoom(sid, roomId, 'dedupe', {
                        notifyRemainingPeers: false,
                        preserveRejoinState: true
                    });
                }
            }

            const snapshotAt = Date.now();
            room.lastActivity = snapshotAt;
            // Give a solo waiting host a fresh grace window when the first peer
            // joins so a reaper sweep immediately after join cannot evict them
            // before their next PING or PEER_STATUS arrives.
            if (room.peers.size === 1) {
                const waitingPeer = room.peerData.values().next().value;
                if (waitingPeer && (waitingPeer.lastSeen || 0) < snapshotAt) {
                    waitingPeer.lastSeen = snapshotAt;
                }
            }
            socket.join(roomId);
            socket.data.clientCapabilities = clientCapabilities;
            room.peers.add(socket.id);
            room.peerIds.set(socket.id, peerId);
            room.peerData.set(socket.id, { 
                peerId, 
                username: username || null, 
                tabTitle: tabTitle || null,
                mediaTitle: mediaTitle || null,
                lastSeen: snapshotAt 
            });
            socketToRoom.set(socket.id, { roomId, peerId });
            peerToSocket.set(peerSocketKey(roomId, peerId), socket.id);

            socket.to(roomId).emit(EVENTS.PEER_STATUS, { peerId, username: username || null, tabTitle: tabTitle || null, mediaTitle: mediaTitle || null, status: 'joined' });
            socket.emit(EVENTS.ROOM_DATA, {
                roomId,
                peers: Array.from(room.peers).map(sid => room.peerData.get(sid)),
                activeLobby: room.activeLobby || null,
                hostPeerId: room.hostPeerId || null,
                controlMode: room.controlMode || CONTROL_MODES.EVERYONE,
                controllers: room.controllers ? Array.from(room.controllers) : [],
                mediaState: snapshotMediaState(room.mediaState, snapshotAt),
                scheduledStart: snapshotScheduledStart(room, snapshotAt),
                episodeSyncV2: room.episodeSyncV2?.participants.includes(peerId)
                    && clientSupportsEpisodeSyncV2(socket)
                    ? publicEpisodeSyncV2(room.episodeSyncV2)
                    : null,
                capabilities: SERVER_CAPABILITIES
            });
            log('ROOM', `Peer ${peerId} joined: ${roomId.substring(0, 3)}***`);
            } finally {
                peerJoinLocks.delete(peerId);
                resolvePeerLock();
            }
        } catch (err) {
            log('ERROR', `Join error for ${socket.id}`, err);
            if (socket.connected) {
                socket.emit(EVENTS.ERROR, { message: "Join error" });
            }
        }
    });

    // Relay Loop with Rate Limiting
    const relayEvents = [
        EVENTS.PLAY, EVENTS.PAUSE, EVENTS.SEEK, 
        EVENTS.PEER_STATUS, EVENTS.FORCE_SYNC_PREPARE, 
        EVENTS.FORCE_SYNC_ACK, EVENTS.FORCE_SYNC_EXECUTE,
        EVENTS.EPISODE_LOBBY, EVENTS.EPISODE_READY,
        EVENTS.EPISODE_LOBBY_CANCEL
    ];

    relayEvents.forEach(eventName => {
        socket.on(eventName, (data) => {
            try {
                if (!checkEventRate(socket.id)) {
                    log('SECURITY', `Event rate limit exceeded for socket: ${socket.id}`);
                    socket.disconnect(true);
                    return;
                }

                if (!data || typeof data !== 'object') return;

                const mapping = socketToRoom.get(socket.id);
                if (mapping) {
                    const room = rooms.get(mapping.roomId);
                    if (room) {
                    expireActiveLobby(room);
                    expireForceSyncTarget(room);

                    // --- Host Control Mode gate ---
                    // In 'host-only' mode, drop room-moving events from anyone who is not
                    // a controller (the owner + any promoted co-hosts). Robust chokepoint:
                    // independent of client behavior, kills spam. Heartbeats/ACKs pass.
                    //
                    // H-1 exception: the latest valid PREPARE initiator's
                    // FORCE_SYNC_EXECUTE still has to land after demotion —
                    // otherwise the already-relayed room-wide choreography
                    // would leave peers paused.
                    const forceSyncInitiator = room.forceSyncTarget?.initiatorPeerId
                        || room.forceSyncInitiator;
                    const isOwnForceSyncExecute = eventName === EVENTS.FORCE_SYNC_EXECUTE
                        && forceSyncInitiator
                        && mapping.peerId === forceSyncInitiator;
                    if (!isOwnForceSyncExecute &&
                        room.controlMode === CONTROL_MODES.HOST_ONLY &&
                        !(room.controllers && room.controllers.has(mapping.peerId)) &&
                        HOST_ONLY_GATED_EVENTS.has(eventName)) {
                        log('ROOM', `Dropped ${eventName} from guest ${mapping.peerId} in host-only room ${mapping.roomId.substring(0, 3)}***`);
                        return;
                    }
                    // --- S-2 & S-3: Sanitize ALL relay fields (strings, numbers, booleans) ---
                    const clamp    = (val, max) => typeof val === 'string' ? val.substring(0, max) : undefined;
                    const clampNum = (val, min, max) => typeof val === 'number' && Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : undefined;
                    const validState = (val) => (val === 'playing' || val === 'paused') ? val : undefined;
                    const validBool  = (val) => typeof val === 'boolean' ? val : undefined;

                    const hasSequenceField = data.seq !== undefined;
                    const sequence = Number.isSafeInteger(data.seq) && data.seq >= 0
                        ? data.seq
                        : undefined;
                    if (SEQUENCED_ROOM_EVENTS.has(eventName)) {
                        if (hasSequenceField && sequence === undefined) {
                            log('ROOM', `Dropped ${eventName} with invalid seq from ${mapping.peerId}`);
                            return;
                        }
                        if (sequence !== undefined) {
                            if (socket.data.mediaSequencePeerId !== mapping.peerId) {
                                socket.data.mediaSequencePeerId = mapping.peerId;
                                socket.data.lastMediaSequence = null;
                            }
                            if (Number.isSafeInteger(socket.data.lastMediaSequence)
                                && sequence <= socket.data.lastMediaSequence) {
                                log('ROOM', `Dropped stale ${eventName} from ${mapping.peerId} (seq ${sequence} <= ${socket.data.lastMediaSequence})`);
                                return;
                            }
                            socket.data.lastMediaSequence = sequence;
                        }
                    }
                    // Only validated frames that survive the host-only and stale
                    // sequence gates keep the room alive.
                    room.lastActivity = Date.now();

                    const existing = room.peerData.get(socket.id) || { peerId: mapping.peerId };
                    room.peerData.set(socket.id, { 
                        ...existing,
                        username:      data.username      !== undefined ? (clamp(data.username, 30)   ?? existing.username)      : existing.username,
                        tabTitle:      data.tabTitle      === null ? null : (data.tabTitle      !== undefined ? (clamp(data.tabTitle, 100)  ?? existing.tabTitle)      : existing.tabTitle),
                        mediaTitle:    data.mediaTitle    === null ? null : (data.mediaTitle    !== undefined ? (clamp(data.mediaTitle, 100) ?? existing.mediaTitle)   : existing.mediaTitle),
                        playbackState: data.playbackState !== undefined ? (validState(data.playbackState) ?? existing.playbackState) : existing.playbackState,
                        currentTime:   data.currentTime   === null ? null : (data.currentTime   !== undefined ? (clampNum(data.currentTime, 0, MAX_MEDIA_TIME) ?? existing.currentTime)   : existing.currentTime),
                        volume:        data.volume        !== undefined ? (clampNum(data.volume, 0, 1) ?? existing.volume)                 : existing.volume,
                        muted:         data.muted         !== undefined ? (validBool(data.muted) ?? existing.muted)                       : existing.muted,
                        desynced:      data.desynced      !== undefined ? ((validBool(data.desynced) ?? existing.desynced) === true) : (existing.desynced || false),
                        lastSeen: Date.now()
                    });

                    // --- S-3: Construct clean relay payload — never forward raw client data ---
                    const relayPayload = {
                        senderId:        mapping.peerId,
                        seq:             sequence,
                        currentTime:     data.currentTime === null ? null : clampNum(data.currentTime, 0, MAX_MEDIA_TIME),
                        targetTime:      clampNum(data.targetTime, 0, MAX_MEDIA_TIME),
                        playbackState:   validState(data.playbackState),
                        username:        clamp(data.username, 30),
                        tabTitle:        data.tabTitle === null ? null : clamp(data.tabTitle, 100),
                        mediaTitle:      data.mediaTitle === null ? null : clamp(data.mediaTitle, 100),
                        volume:          clampNum(data.volume, 0, 1),
                        muted:           validBool(data.muted),
                        desynced:        validBool(data.desynced),
                        peerId:          mapping.peerId,
                        status:          typeof data.status === 'string' ? data.status.substring(0, 16) : undefined,
                        expectedTitle:   clamp(data.expectedTitle, 100),
                        title:           clamp(data.title, 100),
                        actionTimestamp:  clampNum(data.actionTimestamp, 0, Number.MAX_SAFE_INTEGER),
                    };
                    // Strip undefined keys for clean wire format
                    Object.keys(relayPayload).forEach(k => relayPayload[k] === undefined && delete relayPayload[k]);

                    if (room.episodeSyncV2
                        && eventName === EVENTS.PEER_STATUS
                        && relayPayload.desynced === true
                        && room.episodeSyncV2.participants.includes(mapping.peerId)) {
                        cancelEpisodeSyncV2(mapping.roomId, room, 'participant_desynced', mapping.peerId);
                    }

                    // The first live lobby owns the room until completion or
                    // cancellation. Drop concurrent lobby starts and stale ready
                    // frames instead of letting clients build divergent lobbies.
                    if (eventName === EVENTS.EPISODE_LOBBY && room.activeLobby) {
                        log('ROOM', `Dropped competing episode lobby from ${mapping.peerId}`);
                        socket.emit(EVENTS.EPISODE_LOBBY, {
                            senderId: room.activeLobby.initiatorPeerId,
                            peerId: room.activeLobby.initiatorPeerId,
                            expectedTitle: room.activeLobby.expectedTitle,
                            readyPeers: [...room.activeLobby.readyPeers],
                            authoritative: true
                        });
                        return;
                    }
                    if (eventName === EVENTS.EPISODE_LOBBY && !relayPayload.expectedTitle) {
                        log('ROOM', `Dropped malformed episode lobby from ${mapping.peerId}`);
                        return;
                    }
                    if (eventName === EVENTS.EPISODE_READY) {
                        if (!room.activeLobby) {
                            log('ROOM', `Dropped stale episode ready from ${mapping.peerId}`);
                            return;
                        }
                        if (relayPayload.expectedTitle
                            && relayPayload.expectedTitle !== room.activeLobby.expectedTitle) {
                            log('ROOM', `Dropped episode ready for an obsolete lobby from ${mapping.peerId}`);
                            return;
                        }
                    }
                    if (eventName === EVENTS.EPISODE_LOBBY_CANCEL && !room.activeLobby) {
                        log('ROOM', `Dropped stale episode lobby cancel from ${mapping.peerId}`);
                        return;
                    }

                    // Reject malformed PREPARE and obsolete EXECUTE before superseding
                    // an active episodeSyncV2 transaction.
                    if (eventName === EVENTS.FORCE_SYNC_PREPARE && !Number.isFinite(relayPayload.targetTime)) {
                        log('ROOM', `Dropped invalid force_sync_prepare from ${mapping.peerId}`);
                        return;
                    }
                    if (eventName === EVENTS.FORCE_SYNC_EXECUTE && !room.forceSyncTarget && room.forceSyncSuperseded) {
                        log('ROOM', `Dropped obsolete force_sync_execute after newer room playback from ${mapping.peerId}`);
                        room.forceSyncInitiator = null;
                        return;
                    }

                    // Loading deliberately tolerates raw player PLAY/PAUSE/SEEK
                    // churn from source swaps. During PREPARE those commands are
                    // newer room intent and release already-paused peers. Force
                    // Sync and an explicit legacy lobby supersede every phase.
                    if (room.episodeSyncV2) {
                        const hardSupersede = EPISODE_SYNC_V2_HARD_SUPERSEDING_EVENTS.has(eventName);
                        const deliberateLoadingSupersede = room.episodeSyncV2.phase === 'loading'
                            && data?.episodeSyncIntent === 'manual'
                            && EPISODE_SYNC_V2_PREPARE_SUPERSEDING_EVENTS.has(eventName);
                        const prepareSupersede = room.episodeSyncV2.phase === 'preparing'
                            && EPISODE_SYNC_V2_PREPARE_SUPERSEDING_EVENTS.has(eventName);
                        // A deliberate user pause/seek/play during the short
                        // execute window must win over the automation too.
                        const executeSupersede = room.episodeSyncV2.phase === 'executing'
                            && data?.episodeSyncIntent === 'manual'
                            && EPISODE_SYNC_V2_PREPARE_SUPERSEDING_EVENTS.has(eventName);
                        if (hardSupersede || deliberateLoadingSupersede || prepareSupersede || executeSupersede) {
                            cancelEpisodeSyncV2(mapping.roomId, room, 'superseded', mapping.peerId);
                        }
                    }

                    const mediaStateNow = Date.now();

                    // Canonical Media State v1: mutate only after rate limiting,
                    // room mapping, Host Control authorization and sanitization.
                    // Heartbeats remain observational and never enter this path.
                    const canonicalStateUpdated = updateMediaStateFromControl(
                        room,
                        eventName,
                        relayPayload,
                        mapping.peerId,
                        {
                            now: mediaStateNow,
                            senderPlaybackState: room.peerData.get(socket.id)?.playbackState,
                            senderMediaTitle: room.peerData.get(socket.id)?.mediaTitle
                        }
                    );
                    const validLobbyTransition = (eventName === EVENTS.EPISODE_LOBBY
                        && typeof relayPayload.expectedTitle === 'string'
                        && relayPayload.expectedTitle.length > 0)
                        || eventName === EVENTS.EPISODE_LOBBY_CANCEL;
                    if (canonicalStateUpdated || validLobbyTransition) {
                        // A later room-driving action supersedes unfinished Force
                        // Sync choreography. Do not let a delayed EXECUTE commit
                        // an obsolete target after peers have moved elsewhere.
                        room.forceSyncSuperseded = true;
                        room.forceSyncInitiator = null;
                        room.forceSyncTarget = null;
                    }
                    if (eventName === EVENTS.FORCE_SYNC_PREPARE) {
                        // One room-wide choreography is visible on the legacy
                        // wire. A newer PREPARE replaces the target every peer
                        // most recently received. Track its initiator in every
                        // control mode so an everyone -> host-only transition
                        // cannot strand that already-authorized transaction.
                        room.forceSyncInitiator = mapping.peerId;
                        room.forceSyncSuperseded = false;
                        room.forceSyncTarget = {
                            initiatorPeerId: mapping.peerId,
                            targetTime: relayPayload.targetTime,
                            preparedAt: mediaStateNow,
                            mediaTitle: room.peerData.get(socket.id)?.mediaTitle || null
                        };
                    } else if (eventName === EVENTS.FORCE_SYNC_EXECUTE) {
                        const forceSyncTarget = room.forceSyncTarget;
                        if (forceSyncTarget) {
                            const targetDelayed = !Number.isFinite(forceSyncTarget.preparedAt)
                                || mediaStateNow - forceSyncTarget.preparedAt > FORCE_SYNC_TARGET_DELAY_WARNING;
                            if (targetDelayed) {
                                log('ROOM', `Relaying delayed force_sync_execute from ${mapping.peerId} to release prepared peers`);
                            }
                            commitForceSyncMediaState(
                                room,
                                forceSyncTarget.targetTime,
                                mapping.peerId,
                                mediaStateNow,
                                forceSyncTarget.mediaTitle
                            );
                        } else {
                            // A relay restart loses transient PREPARE state while legacy
                            // receivers can remain paused in their existing pages. Preserve
                            // the old wire behavior, but do not invent a canonical target.
                            log('ROOM', `Relaying force_sync_execute without server target from ${mapping.peerId}`);
                        }
                        room.forceSyncInitiator = null;
                        room.forceSyncTarget = null;
                        room.forceSyncSuperseded = false;
                    }

                    socket.to(mapping.roomId).emit(eventName, relayPayload);

                    // --- Side-effects: Server-side Episode Lobby Tracking ---
                    if (eventName === EVENTS.EPISODE_LOBBY && relayPayload.expectedTitle) {
                        room.activeLobby = {
                            expectedTitle: relayPayload.expectedTitle,
                            initiatorPeerId: mapping.peerId,
                            readyPeers: [mapping.peerId],
                            createdAt: Date.now()
                        };
                    } else if (eventName === EVENTS.EPISODE_READY && room.activeLobby) {
                        if (!room.activeLobby.readyPeers.includes(mapping.peerId)) {
                            room.activeLobby.readyPeers.push(mapping.peerId);
                        }
                    } else if ((eventName === EVENTS.FORCE_SYNC_PREPARE || eventName === EVENTS.FORCE_SYNC_EXECUTE || eventName === EVENTS.EPISODE_LOBBY_CANCEL) && room.activeLobby) {
                        room.activeLobby = null;
                    }
                    }
                }
            } catch (err) {
                log('ERROR', `Relay handler error for ${eventName}: ${err.message}`);
            }
        });
    });

    socket.on(EVENTS.EPISODE_SYNC_V2, (data) => {
        try {
            if (!checkEventRate(socket.id)) {
                log('SECURITY', `Event rate limit exceeded for socket: ${socket.id}`);
                socket.disconnect(true);
                return;
            }
            if (!data || typeof data !== 'object') return;
            const mapping = socketToRoom.get(socket.id);
            const room = mapping ? rooms.get(mapping.roomId) : null;
            if (!mapping || !room || !clientSupportsEpisodeSyncV2(socket)) return;

            const phase = typeof data.phase === 'string' ? data.phase.substring(0, 16) : '';
            const transactionId = typeof data.transactionId === 'string'
                ? data.transactionId.substring(0, 64)
                : '';
            room.lastActivity = Date.now();
            expireActiveLobby(room);
            expireForceSyncTarget(room);

            if (phase === 'start') {
                const expectedTitle = typeof data.expectedTitle === 'string'
                    ? data.expectedTitle.substring(0, 100)
                    : '';
                const expectedEpisodeId = normalizeExpectedEpisodeId(data.expectedEpisodeId);
                const isController = room.controlMode !== CONTROL_MODES.HOST_ONLY
                    || (room.controllers && room.controllers.has(mapping.peerId));
                const senderData = room.peerData.get(socket.id);
                const rejectStart = (reason) => socket.emit(EVENTS.EPISODE_SYNC_V2, {
                    phase: 'cancel',
                    transactionId: null,
                    senderId: mapping.peerId,
                    expectedTitle,
                    expectedEpisodeId,
                    reason
                });
                if (!expectedTitle) return rejectStart('invalid_title');
                if (!isController) return rejectStart('not_controller');
                if (senderData?.desynced) return rejectStart('desynced');
                if (!roomFullySupportsEpisodeSyncV2(room)) return rejectStart('capability_mismatch');
                if (room.activeLobby || room.forceSyncTarget) return rejectStart('legacy_sync_active');
                if (room.episodeSyncV2) {
                    if (room.episodeSyncV2.participants.includes(mapping.peerId)) {
                        socket.emit(EVENTS.EPISODE_SYNC_V2, {
                            ...publicEpisodeSyncV2(room.episodeSyncV2),
                            senderId: room.episodeSyncV2.initiatorPeerId
                        });
                    } else {
                        rejectStart('transaction_busy');
                    }
                    return;
                }

                const participants = [...new Set([...room.peerData.values()]
                    .filter(candidate => candidate && !candidate.desynced)
                    .map(candidate => candidate.peerId)
                    .filter(Boolean))];
                if (participants.length < 2 || !participants.includes(mapping.peerId)) {
                    return rejectStart('not_enough_participants');
                }

                const now = Date.now();
                const transaction = {
                    transactionId: crypto.randomUUID(),
                    phase: 'loading',
                    expectedTitle,
                    expectedEpisodeId,
                    initiatorPeerId: mapping.peerId,
                    participants,
                    loadedPeers: [],
                    preparedPeers: [],
                    executedPeers: [],
                    createdAt: now,
                    deadlineAt: now + EPISODE_SYNC_V2_LOAD_TIMEOUT,
                    revision: 1,
                    timeout: null
                };
                room.episodeSyncV2 = transaction;
                scheduleEpisodeSyncV2Deadline(mapping.roomId, room, transaction, EPISODE_SYNC_V2_LOAD_TIMEOUT);
                emitEpisodeSyncV2ToParticipants(mapping.roomId, room, transaction, {
                    ...publicEpisodeSyncV2(transaction, 'lobby'),
                    senderId: transaction.initiatorPeerId
                });
                return;
            }

            const transaction = room.episodeSyncV2;
            if (!transaction
                || !transactionId
                || transaction.transactionId !== transactionId
                || !transaction.participants.includes(mapping.peerId)) {
                return;
            }

            if (phase === 'cancel' || phase === 'failed') {
                cancelEpisodeSyncV2(
                    mapping.roomId,
                    room,
                    phase === 'failed' ? 'peer_failed' : 'peer_cancelled',
                    mapping.peerId
                );
                return;
            }

            if (phase === 'failed_execute' && transaction.phase === 'executing') {
                cancelEpisodeSyncV2(mapping.roomId, room, 'execute_failed', mapping.peerId, {
                    settlePaused: true
                });
                return;
            }

            if (phase === 'loaded' && transaction.phase === 'loading') {
                if (transaction.loadedPeers.includes(mapping.peerId)) return;
                transaction.loadedPeers.push(mapping.peerId);
                transaction.revision++;
                if (transaction.loadedPeers.length < transaction.participants.length) {
                    emitEpisodeSyncV2ToParticipants(mapping.roomId, room, transaction, {
                        ...publicEpisodeSyncV2(transaction, 'lobby'),
                        senderId: transaction.initiatorPeerId
                    });
                    return;
                }

                transaction.phase = 'preparing';
                transaction.revision++;
                scheduleEpisodeSyncV2Deadline(mapping.roomId, room, transaction, EPISODE_SYNC_V2_PREPARE_TIMEOUT);
                emitEpisodeSyncV2ToParticipants(mapping.roomId, room, transaction, {
                    ...publicEpisodeSyncV2(transaction, 'prepare'),
                    senderId: transaction.initiatorPeerId,
                    targetTime: 0
                });
                return;
            }

            if (phase === 'prepared' && transaction.phase === 'preparing') {
                if (transaction.preparedPeers.includes(mapping.peerId)) return;
                transaction.preparedPeers.push(mapping.peerId);
                transaction.revision++;
                if (transaction.preparedPeers.length < transaction.participants.length) {
                    emitEpisodeSyncV2ToParticipants(mapping.roomId, room, transaction, {
                        ...publicEpisodeSyncV2(transaction, 'prepare'),
                        senderId: transaction.initiatorPeerId,
                        targetTime: 0
                    });
                    return;
                }

                transaction.phase = 'executing';
                transaction.revision++;
                scheduleEpisodeSyncV2Deadline(
                    mapping.roomId,
                    room,
                    transaction,
                    EPISODE_SYNC_V2_EXECUTE_TIMEOUT
                );
                emitEpisodeSyncV2ToParticipants(mapping.roomId, room, transaction, {
                    ...publicEpisodeSyncV2(transaction, 'execute'),
                    senderId: transaction.initiatorPeerId,
                    targetTime: 0
                });
                return;
            }

            if (phase === 'executed' && transaction.phase === 'executing') {
                if (transaction.executedPeers.includes(mapping.peerId)) return;
                transaction.executedPeers.push(mapping.peerId);
                transaction.revision++;
                if (transaction.executedPeers.length < transaction.participants.length) return;

                clearEpisodeSyncV2Timer(transaction);
                room.episodeSyncV2 = null;
                room.lastEpisodeSyncV2Id = transaction.transactionId;
                room.forceSyncInitiator = null;
                room.forceSyncTarget = null;
                room.forceSyncSuperseded = false;
                commitForceSyncMediaState(
                    room,
                    0,
                    transaction.initiatorPeerId,
                    Date.now(),
                    transaction.expectedTitle
                );
                emitEpisodeSyncV2ToParticipants(mapping.roomId, room, transaction, {
                    ...publicEpisodeSyncV2(transaction, 'complete'),
                    senderId: transaction.initiatorPeerId,
                    targetTime: 0,
                    remainingMs: 0
                });
            }
        } catch (err) {
            log('ERROR', `EPISODE_SYNC_V2 handler error: ${err.message}`);
        }
    });

    socket.on(EVENTS.GET_ROOMS, () => {
        if (!checkEventRate(socket.id)) {
            log('SECURITY', `Event rate limit exceeded for socket (GET_ROOMS): ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        if (!checkCooldown(roomListCooldowns, socket.id, ROOM_LIST_COOLDOWN_MS)) {
            rateLimitDenied.roomList++;
            socket.emit(EVENTS.ERROR, { message: 'Room list refresh is rate limited. Try again in a few seconds.' });
            return;
        }
        const list = Array.from(rooms.entries()).map(([id, r]) => ({
            id,
            peerCount: r.peers.size,
            hasPassword: !!r.passwordHash
        }));
        socket.emit(EVENTS.ROOM_LIST, { rooms: list });
    });

    socket.on(EVENTS.LEAVE_ROOM, () => {
        if (!checkLeaveRoomRate(socket.id)) {
            log('SECURITY', `LEAVE_ROOM rate limit exceeded for socket: ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        try {
            const mapping = socketToRoom.get(socket.id);
            if (mapping) {
                socket.leave(mapping.roomId);
                removePeerFromRoom(socket.id, mapping.roomId, 'leave');
            }
        } catch (err) {
            log('ERROR', 'removePeerFromRoom failed in leave', err);
        }
    });

    socket.on(EVENTS.SET_CONTROL_MODE, (data) => {
        if (!checkEventRate(socket.id)) {
            log('SECURITY', `Event rate limit exceeded for socket (SET_CONTROL_MODE): ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        if (!data || typeof data !== 'object') return;
        const mode = data.controlMode;
        if (mode !== CONTROL_MODES.EVERYONE && mode !== CONTROL_MODES.HOST_ONLY) return;

        const mapping = socketToRoom.get(socket.id);
        if (!mapping) return;
        const room = rooms.get(mapping.roomId);
        if (!room) return;

        // Only the owner may change the control mode.
        if (mapping.peerId !== room.hostPeerId) {
            log('AUTH', `Non-host ${mapping.peerId} tried to set control mode in ${mapping.roomId.substring(0, 3)}***`);
            // Re-sync the sender to the actual room state so any optimistic UI
            // (e.g. popup toggle) reverts — covers stale-local-amHost races (H-5).
            socket.emit(EVENTS.CONTROL_MODE, controlModePayload(room));
            return;
        }
        if (room.controlMode === mode) return; // no-op, ignore (UI debounce backstop)

        // M-4: per-room debounce — reject toggles faster than CONTROL_MODE_MIN_INTERVAL_MS.
        // The host still gets the final state via the next legit change; this just
        // kills the spam vector.
        const now = Date.now();
        if (now - room.lastControlModeChangeAt < CONTROL_MODE_MIN_INTERVAL_MS) {
            log('ROOM', `Control mode toggle debounced in ${mapping.roomId.substring(0, 3)}***`);
            // Re-sync the sender so any optimistic UI matches the actual (unchanged) state.
            socket.emit(EVENTS.CONTROL_MODE, controlModePayload(room));
            return;
        }

        room.controlMode = mode;
        room.lastControlModeChangeAt = now;
        room.lastActivity = now;
        io.to(mapping.roomId).emit(EVENTS.CONTROL_MODE, controlModePayload(room));
        log('ROOM', `Control mode set to '${mode}' by host in room ${mapping.roomId.substring(0, 3)}***`);
    });

    socket.on(EVENTS.SET_PEER_ROLE, (data) => {
        if (!checkEventRate(socket.id)) {
            log('SECURITY', `Event rate limit exceeded for socket (SET_PEER_ROLE): ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        if (!data || typeof data !== 'object') return;
        const targetPeerId = typeof data.peerId === 'string' ? data.peerId.substring(0, 16) : null;
        const makeController = data.controller === true;
        if (!targetPeerId) return;

        const mapping = socketToRoom.get(socket.id);
        if (!mapping) return;
        const room = rooms.get(mapping.roomId);
        if (!room || !room.controllers) return;

        // Only the owner may promote/demote controllers.
        if (mapping.peerId !== room.hostPeerId) {
            log('AUTH', `Non-owner ${mapping.peerId} tried to set peer role in ${mapping.roomId.substring(0, 3)}***`);
            socket.emit(EVENTS.CONTROL_MODE, controlModePayload(room));
            return;
        }
        // The owner is always a controller and cannot be demoted.
        if (targetPeerId === room.hostPeerId) return;
        // Target must be a peer currently in the room.
        const targetPresent = Array.from(room.peerData.values()).some(d => d.peerId === targetPeerId);
        if (!targetPresent) return;

        const now = Date.now();
        if (now - (room.lastRoleChangeAt || 0) < CONTROL_MODE_MIN_INTERVAL_MS) {
            log('ROOM', `Role change debounced in ${mapping.roomId.substring(0, 3)}***`);
            socket.emit(EVENTS.CONTROL_MODE, controlModePayload(room));
            return;
        }

        if (makeController) {
            if (room.controllers.has(targetPeerId)) return; // no-op
            room.controllers.add(targetPeerId);
        } else {
            if (!room.controllers.has(targetPeerId)) return; // no-op
            room.controllers.delete(targetPeerId);
        }
        room.lastRoleChangeAt = now;
        room.lastActivity = now;
        io.to(mapping.roomId).emit(EVENTS.CONTROL_MODE, controlModePayload(room));
        log('ROOM', `Peer ${targetPeerId} ${makeController ? 'promoted to' : 'demoted from'} controller in ${mapping.roomId.substring(0, 3)}***`);
    });

    socket.on(EVENTS.EVENT_ACK, (data) => {
        if (!checkEventRate(socket.id)) {
            log('SECURITY', `Event rate limit exceeded for socket (ACK): ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        if (!data || typeof data !== 'object') return;
        if (typeof data.targetId !== 'string') return;
        if (data.actionTimestamp !== undefined && (typeof data.actionTimestamp !== 'number' || !Number.isFinite(data.actionTimestamp))) return;
        
        const safeTargetId = sanitizeLogValue(data.targetId, 16);
        const senderMapping = socketToRoom.get(socket.id);
        const targetSocketId = senderMapping
            ? peerToSocket.get(peerSocketKey(senderMapping.roomId, data.targetId))
            : null;
        const targetMapping = targetSocketId ? socketToRoom.get(targetSocketId) : null;

        // Security: Only relay ACK if both peers are in the same room
        if (senderMapping && targetMapping && senderMapping.roomId === targetMapping.roomId) {
            io.to(targetSocketId).emit(EVENTS.EVENT_ACK, {
                senderId: senderMapping.peerId,
                actionTimestamp: data.actionTimestamp
            });
        } else if (senderMapping && targetMapping) {
            // Both peers exist but live in different rooms — genuinely suspicious.
            log('SECURITY', `Blocked cross-room ACK attempt from ${socket.id} to ${safeTargetId}`);
        } else {
            // Benign + common: sender or target left/disconnected before the ACK
            // arrived (a command was in-flight when they went). Not an attack —
            // log quietly (verbose only) so it doesn't drown out real signals.
            log('ACKDROP', `Dropped ACK from ${socket.id} to absent peer ${safeTargetId}`);
        }
    });

    socket.on(EVENTS.PING, (data) => {
        if (!checkEventRate(socket.id)) {
            socket.disconnect(true);
            return;
        }
        if (!data || typeof data.t !== 'number' || !Number.isFinite(data.t)) return;

        const senderMapping = socketToRoom.get(socket.id);
        if (senderMapping) {
            const room = rooms.get(senderMapping.roomId);
            const peerEntry = room?.peerData.get(socket.id);
            if (peerEntry) {
                peerEntry.lastSeen = Date.now();
            }
        }

        if (typeof data.target === 'string' && data.target.length > 0) {
            const targetSocketId = senderMapping
                ? peerToSocket.get(peerSocketKey(senderMapping.roomId, data.target))
                : null;
            if (targetSocketId && senderMapping && data.target !== senderMapping.peerId) {
                const targetMapping = socketToRoom.get(targetSocketId);
                if (targetMapping && targetMapping.roomId === senderMapping.roomId) {
                    io.to(targetSocketId).emit(EVENTS.PING, { t: data.t, sender: senderMapping.peerId });
                    return;
                }
            }
        }

        socket.emit(EVENTS.PONG, { t: data.t });
    });

    socket.on(EVENTS.PONG, (data) => {
        if (!checkEventRate(socket.id)) {
            socket.disconnect(true);
            return;
        }
        if (!data || typeof data.target !== 'string' || data.target.length === 0) return;
        if (typeof data.t !== 'number' || !Number.isFinite(data.t)) return;

        const senderMapping = socketToRoom.get(socket.id);
        if (!senderMapping || data.target === senderMapping.peerId) return;

        const targetSocketId = peerToSocket.get(peerSocketKey(senderMapping.roomId, data.target));
        if (!targetSocketId) return;

        const targetMapping = socketToRoom.get(targetSocketId);
        if (targetMapping && targetMapping.roomId === senderMapping.roomId) {
            io.to(targetSocketId).emit(EVENTS.PONG, { t: data.t });
        }
    });

    socket.on(EVENTS.CHAT_MESSAGE, (data) => {
        try {
            if (!checkEventRate(socket.id) || !checkChatMessageRate(socket.id)) {
                log('SECURITY', `Encrypted chat rate limit exceeded for socket: ${socket.id}`);
                socket.disconnect(true);
                return;
            }

            const mapping = socketToRoom.get(socket.id);
            if (!mapping) return;
            const room = rooms.get(mapping.roomId);
            if (!room) return;

            const envelope = createChatEnvelope(data, mapping.peerId);
            if (!envelope) return;
            // Transitional compatibility: the first chat beta did not announce
            // clientCapabilities. Successfully sending a canonical chat frame is
            // sufficient proof that this socket understands the v1 receive event.
            if (!clientSupportsChat(socket)) {
                socket.data.clientCapabilities = [
                    ...(socket.data.clientCapabilities || []),
                    CAPABILITIES.CHAT_V1
                ];
            }
            room.lastActivity = Date.now();
            for (const socketId of room.peers) {
                const recipient = io.sockets.sockets.get(socketId);
                if (clientSupportsChat(recipient)) {
                    recipient.emit(EVENTS.CHAT_MESSAGE, envelope);
                }
            }
        } catch (err) {
            log('ERROR', `CHAT_MESSAGE handler error: ${err.message}`);
        }
    });

    socket.on(EVENTS.SCHEDULED_START, (data) => {
        try {
            if (!checkEventRate(socket.id)) {
                log('SECURITY', `Event rate limit exceeded for socket (SCHEDULED_START): ${socket.id}`);
                socket.disconnect(true);
                return;
            }
            if (!data || typeof data !== 'object') return;
            const mapping = socketToRoom.get(socket.id);
            if (!mapping) return;
            const room = rooms.get(mapping.roomId);
            if (!room) return;

            if (room.controlMode === CONTROL_MODES.HOST_ONLY
                && !(room.controllers && room.controllers.has(mapping.peerId))) {
                log('ROOM', `Dropped SCHEDULED_START from guest ${mapping.peerId} in host-only room ${mapping.roomId.substring(0, 3)}***`);
                return;
            }

            const now = Date.now();
            const rawRemaining = typeof data.remainingMs === 'number' && Number.isFinite(data.remainingMs)
                ? data.remainingMs
                : (typeof data.targetAt === 'number' && Number.isFinite(data.targetAt) ? data.targetAt - now : NaN);
            if (!Number.isFinite(rawRemaining) || rawRemaining < MIN_SCHEDULED_START_MS || rawRemaining > MAX_SCHEDULED_START_MS + 60000) {
                log('ROOM', `Dropped invalid SCHEDULED_START from ${mapping.peerId}`);
                return;
            }

            const senderData = room.peerData.get(socket.id);
            const label = typeof data.label === 'string'
                ? data.label.replace(/[\r\n\x00-\x1f\x7f]/g, '').trim().slice(0, 48)
                : '';
            room.scheduledStart = {
                targetAt: now + Math.round(rawRemaining),
                initiatorPeerId: mapping.peerId,
                initiatorName: senderData?.username || mapping.peerId,
                label,
                createdAt: now
            };
            room.lastActivity = now;
            if (senderData) senderData.lastSeen = now;
            io.to(mapping.roomId).emit(EVENTS.SCHEDULED_START, snapshotScheduledStart(room, now));
        } catch (err) {
            log('ERROR', `SCHEDULED_START handler error: ${err.message}`);
        }
    });

    socket.on(EVENTS.SCHEDULED_START_CANCEL, () => {
        try {
            if (!checkEventRate(socket.id)) {
                log('SECURITY', `Event rate limit exceeded for socket (SCHEDULED_START_CANCEL): ${socket.id}`);
                socket.disconnect(true);
                return;
            }
            const mapping = socketToRoom.get(socket.id);
            if (!mapping) return;
            const room = rooms.get(mapping.roomId);
            if (!room || !room.scheduledStart) return;

            if (room.controlMode === CONTROL_MODES.HOST_ONLY
                && !(room.controllers && room.controllers.has(mapping.peerId))) {
                log('ROOM', `Dropped SCHEDULED_START_CANCEL from guest ${mapping.peerId} in host-only room ${mapping.roomId.substring(0, 3)}***`);
                return;
            }

            const now = Date.now();
            room.scheduledStart = null;
            room.lastActivity = now;
            io.to(mapping.roomId).emit(EVENTS.SCHEDULED_START_CANCEL, { senderId: mapping.peerId });
        } catch (err) {
            log('ERROR', `SCHEDULED_START_CANCEL handler error: ${err.message}`);
        }
    });

    socket.on('disconnect', () => {
        eventCounts.delete(socket.id);
        chatMessageCounts.delete(socket.id);
        roomListCooldowns.delete(socket.id);
        leaveRoomCounts.delete(socket.id);
        const mapping = socketToRoom.get(socket.id);
        if (mapping) {
            try {
                removePeerFromRoom(socket.id, mapping.roomId, 'disconnect');
            } catch (err) {
                log('ERROR', 'removePeerFromRoom failed in disconnect', err);
            }
        }
    });
});

// Active Room & Dead Peer Cleanup (Every 2m)
export function cleanupInactiveRooms(now = Date.now()) {
    expireEpisodeSyncV2Transactions(now);
    const roomCutoff = now - (2 * 60 * 60 * 1000); // 2 hours
    const peerCutoff = now - (5 * 60 * 1000);      // 5 minutes
    
    // Snapshot room keys to avoid mutation during iteration
    const roomIds = Array.from(rooms.keys());
    for (const roomId of roomIds) {
        const room = rooms.get(roomId);
        if (!room) continue; // Room may have been deleted between snapshot and now
        expireActiveLobby(room, now);
        expireForceSyncTarget(room, now);
        // 0. Drop expired scheduled-start countdowns
        if (room.scheduledStart && room.scheduledStart.targetAt <= now) {
            room.scheduledStart = null;
        }
        // 1. Prune dead peers
        // Snapshot keys first — we must not mutate peerData while iterating it.
        // Solo rooms suppress PEER_STATUS for privacy and may be waiting hours
        // for an invited friend, so use the room TTL when alone.
        const effectivePeerCutoff = room.peers.size <= 1 ? roomCutoff : peerCutoff;
        const staleSids = [];
        for (const [sid, data] of room.peerData.entries()) {
            if (data.lastSeen && data.lastSeen < effectivePeerCutoff) {
                staleSids.push(sid);
            }
        }
        for (const sid of staleSids) {
            const deadSocket = io.sockets?.sockets?.get(sid);
            if (deadSocket) {
                deadSocket.emit(EVENTS.ERROR, {
                    code: ERROR_CODES.PEER_TIMED_OUT,
                    message: 'Removed from room after inactivity'
                });
                deadSocket.leave(roomId);
            }
            log('CLEANUP', `Pruning dead peer from room ${roomId.substring(0, 3)}***`);
            try {
                removePeerFromRoom(sid, roomId, 'reaper');
            } catch (err) {
                log('ERROR', 'removePeerFromRoom failed in reaper', err);
            }
        }

        // 2. Prune empty or inactive rooms. A running Scheduled Start countdown
        //    (up to 24h ahead) or an active sync transaction keeps the room alive
        //    even when no media command has been sent for 2 hours.
        const currentRoom = rooms.get(roomId);
        const hasPendingRoomWork = !!currentRoom && (
            (currentRoom.scheduledStart && currentRoom.scheduledStart.targetAt > now)
            || !!currentRoom.episodeSyncV2
            || !!currentRoom.activeLobby
            || !!currentRoom.forceSyncTarget
        );
        if (currentRoom && (currentRoom.peers.size === 0 || (currentRoom.lastActivity < roomCutoff && !hasPendingRoomWork))) {
            clearEpisodeSyncV2Timer(currentRoom.episodeSyncV2);
            io.to(roomId).emit(EVENTS.ERROR, {
                code: ERROR_CODES.ROOM_CLOSED,
                message: 'Room closed'
            });
            // A terminal room timeout is a real leave for every member. Clear
            // the same socket/peer indexes as an explicit leave so a later join
            // cannot be mistaken for the stale membership.
            for (const sid of Array.from(currentRoom.peers)) {
                const memberSocket = io.sockets?.sockets?.get(sid);
                if (memberSocket) memberSocket.leave(roomId);
                removePeerFromRoom(sid, roomId, 'room-timeout', { notifyRemainingPeers: false });
            }
            rooms.delete(roomId);
            log('CLEANUP', `Deleted room ${roomId.substring(0, 3)}*** (Empty/Inactive)`);
        }
    }
}

const roomCleanupInterval = setInterval(cleanupInactiveRooms, 2 * 60 * 1000);

export function startServer(port = PORT, host) {
    if (httpServer.listening) return Promise.resolve(httpServer);
    return new Promise((resolve, reject) => {
        const onError = (err) => {
            httpServer.off('listening', onListening);
            reject(err);
        };
        const onListening = () => {
            httpServer.off('error', onError);
            const address = httpServer.address();
            const actualPort = address && typeof address === 'object' ? address.port : port;
            log('SERVER', `KoalaSync Relay running on port ${actualPort}`);
            resolve(httpServer);
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        if (host) {
            httpServer.listen(port, host);
        } else {
            httpServer.listen(port);
        }
    });
}

// --- M-4: Graceful Shutdown ---
function gracefulShutdown(signal) {
    log('SERVER', `${signal} received — starting graceful shutdown...`);
    // 1. Notify all connected clients so they can display a meaningful message
    io.emit(EVENTS.ERROR, { message: 'Server is restarting. Reconnecting automatically...' });
    // 2. Gracefully disconnect all Socket.IO clients
    io.disconnectSockets(true);
    // 3. Stop accepting new HTTP connections
    httpServer.close(() => {
        log('SERVER', 'HTTP server closed. Exiting.');
        process.exit(0);
    });
    // 4. Safety net: force-exit after 5s if connections don't drain
    setTimeout(() => {
        log('SERVER', 'Force-exit after timeout.');
        process.exit(1);
    }, 5000);
}

export async function stopServerForTests() {
    stopRateLimitCleanup();
    clearInterval(roomCleanupInterval);
    rooms.clear();
    socketToRoom.clear();
    peerToSocket.clear();
    socketsPerIp.clear();
    roomCreationLocks.clear();
    peerJoinLocks.clear();
    clearRateLimitMaps();
    healthResponseCache.clear();
    // Keep the server's connection handler installed so an E2E process can
    // stop and restart this singleton relay for a later isolated scenario.
    io.disconnectSockets(true);
    Object.assign(rateLimitDenied, { connections: 0, events: 0, chatMessages: 0, health: 0, adminMetricsAuth: 0, roomList: 0, leaveRoom: 0 });
    if (!httpServer.listening) return;
    await new Promise((resolve, reject) => {
        httpServer.close((err) => err ? reject(err) : resolve());
    });
}

const isMainModule = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
    startServer(PORT);

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

    process.on('uncaughtException', (err) => {
        log('ERROR', `Uncaught exception: ${err.message}`, err.stack);
        process.exit(1);
    });

    let unhandledRejectionCount = 0;
    let unhandledRejectionReset = Date.now();
    process.on('unhandledRejection', (reason) => {
        log('ERROR', `Unhandled rejection: ${reason}`, reason?.stack || '');
        const now = Date.now();
        if (now - unhandledRejectionReset > 60000) {
            unhandledRejectionCount = 0;
            unhandledRejectionReset = now;
        }
        unhandledRejectionCount++;
        if (unhandledRejectionCount >= 5) {
            log('ERROR', `Too many unhandled rejections (${unhandledRejectionCount}/min) — aborting`);
            process.exit(1);
        }
    });
}
