/**
 * KoalaSync Rate Limiter
 * Connection, event, health, and auth rate limiting for the relay server.
 */

export const ROOM_LIST_COOLDOWN_MS = 10000;
export const HEALTH_RATE_LIMIT_PER_MINUTE = 10;
export const ADMIN_METRICS_AUTH_RATE_LIMIT_PER_MINUTE = 5;

// --- Connection & event budgets (formerly inline magic numbers) ---
export const CONNECTION_RATE_LIMIT = 10;           // max new connections per IP per window
export const CONNECTION_RATE_WINDOW_MS = 60000;    // 1 minute
export const EVENT_RATE_LIMIT = 50;                // max relayed events per socket per window
export const EVENT_RATE_WINDOW_MS = 10000;         // 10 seconds
export const CHAT_MESSAGE_RATE_LIMIT = 10;         // max encrypted chat messages per socket per window
export const CHAT_MESSAGE_RATE_WINDOW_MS = 10000;  // 10 seconds
export const HEALTH_RATE_WINDOW_MS = 60000;        // 1 minute
export const ADMIN_METRICS_AUTH_WINDOW_MS = 60000; // 1 minute
export const LEAVE_ROOM_RATE_LIMIT = 10;           // max LEAVE_ROOM events per socket per window
export const LEAVE_ROOM_RATE_WINDOW_MS = 60000;    // 1 minute
export const MAX_RATE_LIMIT_MAP_SIZE = 50000;      // max tracked entries per bounded rate-limit map
const RATE_LIMIT_MAP_EVICT_TARGET = 45000;

export const connectionCounts = new Map(); // ip -> { count, resetTime }
export const failedAuthAttempts = new Map(); // Map<IP+RoomID, {count, lastAttempt}>
export const eventCounts = new Map(); // socketId -> { count, resetTime }
export const chatMessageCounts = new Map(); // socketId -> { count, resetTime }
export const healthCounts = new Map(); // ip -> { count, resetTime }
export const adminMetricsAuthCounts = new Map(); // ip -> { count, resetTime }
export const roomListCooldowns = new Map(); // socketId -> last allowed timestamp
export const leaveRoomCounts = new Map();    // socketId -> { count, resetTime }

export const rateLimitDenied = {
    connections: 0,
    events: 0,
    chatMessages: 0,
    health: 0,
    adminMetricsAuth: 0,
    roomList: 0,
    leaveRoom: 0
};

let authCleanupId = null;
let rateLimitCleanupId = null;

export function checkAuthRate(ip, roomId) {
    const key = `${ip}:${roomId}`;
    const now = Date.now();
    const record = failedAuthAttempts.get(key) || { count: 0, lastAttempt: 0 };

    if (record.count >= 5 && (now - record.lastAttempt) < 15 * 60 * 1000) {
        return false;
    }

    if ((now - record.lastAttempt) > 2 * 60 * 1000) {
        record.count = 0;
    }

    return true;
}

export function recordAuthFailure(ip, roomId) {
    if (failedAuthAttempts.size > 200000) {
        const now = Date.now();
        for (const [key, record] of failedAuthAttempts.entries()) {
            if (now - record.lastAttempt > 15 * 60 * 1000) {
                failedAuthAttempts.delete(key);
            } else {
                break;
            }
        }

        if (failedAuthAttempts.size > 200000) {
            console.warn('SECURITY: failedAuthAttempts size exceeded 200000. Performing insertion-order eviction.');
            for (const [key] of failedAuthAttempts.entries()) {
                if (failedAuthAttempts.size <= 190000) {
                    break;
                }
                failedAuthAttempts.delete(key);
            }
        }
    }
    const key = `${ip}:${roomId}`;
    const record = failedAuthAttempts.get(key) || { count: 0, lastAttempt: 0 };
    record.count++;
    record.lastAttempt = Date.now();
    failedAuthAttempts.delete(key);
    failedAuthAttempts.set(key, record);
}

export function enforceRateLimitMapCap(
    map,
    now = Date.now(),
    maxSize = MAX_RATE_LIMIT_MAP_SIZE,
    targetSize = RATE_LIMIT_MAP_EVICT_TARGET,
    label = 'rateLimitMap'
) {
    if (map.size < maxSize) return;
    // Because recordWindowHit refreshes entries in LRU order (keeping hot
    // attackers at the back while leaving their fixed resetTime unchanged),
    // entries are NOT strictly sorted by resetTime — scan the full map so
    // expired entries behind a refreshed live entry are always pruned first.
    for (const [key, entry] of map.entries()) {
        if (now > entry.resetTime) {
            map.delete(key);
        }
    }
    if (map.size >= maxSize) {
        console.warn(`SECURITY: ${label} size exceeded ${maxSize}. Performing insertion-order eviction.`);
        const effectiveTarget = Math.min(targetSize, maxSize - 1);
        for (const [key] of map.entries()) {
            if (map.size <= effectiveTarget) break;
            map.delete(key);
        }
    }
}

function recordWindowHit(map, key, windowMs, limit, counterName, label) {
    const now = Date.now();
    let entry = map.get(key);
    if (!entry) {
        enforceRateLimitMapCap(map, now, MAX_RATE_LIMIT_MAP_SIZE, RATE_LIMIT_MAP_EVICT_TARGET, label);
        entry = { count: 0, resetTime: now + windowMs };
    } else if (now > entry.resetTime) {
        entry.count = 0;
        entry.resetTime = now + windowMs;
    }
    entry.count++;
    map.delete(key);
    map.set(key, entry);
    if (entry.count <= limit) return true;
    rateLimitDenied[counterName]++;
    return false;
}

export function checkConnectionRate(ip) {
    return recordWindowHit(
        connectionCounts,
        ip,
        CONNECTION_RATE_WINDOW_MS,
        CONNECTION_RATE_LIMIT,
        'connections',
        'connectionCounts'
    );
}

export function checkEventRate(socketId) {
    const now = Date.now();
    const entry = eventCounts.get(socketId) || { count: 0, resetTime: now + EVENT_RATE_WINDOW_MS };
    if (now > entry.resetTime) { entry.count = 0; entry.resetTime = now + EVENT_RATE_WINDOW_MS; }
    entry.count++;
    eventCounts.set(socketId, entry);
    if (entry.count <= EVENT_RATE_LIMIT) return true;
    rateLimitDenied.events++;
    return false;
}

export function checkChatMessageRate(socketId) {
    return recordWindowHit(
        chatMessageCounts,
        socketId,
        CHAT_MESSAGE_RATE_WINDOW_MS,
        CHAT_MESSAGE_RATE_LIMIT,
        'chatMessages',
        'chatMessageCounts'
    );
}

export function checkHealthRate(ip) {
    return recordWindowHit(
        healthCounts,
        ip,
        HEALTH_RATE_WINDOW_MS,
        HEALTH_RATE_LIMIT_PER_MINUTE,
        'health',
        'healthCounts'
    );
}

export function checkAdminMetricsAuthRate(ip) {
    return recordWindowHit(
        adminMetricsAuthCounts,
        ip,
        ADMIN_METRICS_AUTH_WINDOW_MS,
        ADMIN_METRICS_AUTH_RATE_LIMIT_PER_MINUTE,
        'adminMetricsAuth',
        'adminMetricsAuthCounts'
    );
}

export function checkLeaveRoomRate(socketId) {
    return recordWindowHit(
        leaveRoomCounts,
        socketId,
        LEAVE_ROOM_RATE_WINDOW_MS,
        LEAVE_ROOM_RATE_LIMIT,
        'leaveRoom',
        'leaveRoomCounts'
    );
}

export function startRateLimitCleanup(io) {
    if (authCleanupId !== null || rateLimitCleanupId !== null) return; // guard double-start
    // Clean up old auth failure records (every 15 minutes)
    authCleanupId = setInterval(() => {
        const now = Date.now();
        for (const [key, record] of failedAuthAttempts.entries()) {
            if (now - record.lastAttempt > 15 * 60 * 1000) {
                failedAuthAttempts.delete(key);
            }
        }
    }, 15 * 60 * 1000);

    // Clean up rate-limit maps to prevent memory leaks (every 60 seconds)
    rateLimitCleanupId = setInterval(() => {
        const now = Date.now();
        for (const [ip, entry] of connectionCounts.entries()) {
            if (now > entry.resetTime) connectionCounts.delete(ip);
        }
        for (const [socketId, entry] of eventCounts.entries()) {
            if (now > entry.resetTime || !io.sockets.sockets.has(socketId)) {
                eventCounts.delete(socketId);
            }
        }
        for (const [socketId, entry] of chatMessageCounts.entries()) {
            if (now > entry.resetTime || !io.sockets.sockets.has(socketId)) {
                chatMessageCounts.delete(socketId);
            }
        }
        for (const [socketId, entry] of leaveRoomCounts.entries()) {
            if (now > entry.resetTime || !io.sockets.sockets.has(socketId)) {
                leaveRoomCounts.delete(socketId);
            }
        }
        for (const [ip, entry] of healthCounts.entries()) {
            if (now > entry.resetTime) healthCounts.delete(ip);
        }
        for (const [ip, entry] of adminMetricsAuthCounts.entries()) {
            if (now > entry.resetTime) adminMetricsAuthCounts.delete(ip);
        }
        for (const [socketId] of roomListCooldowns.entries()) {
            if (!io.sockets.sockets.has(socketId)) roomListCooldowns.delete(socketId);
        }
    }, 60000);
}

export function stopRateLimitCleanup() {
    if (authCleanupId) { clearInterval(authCleanupId); authCleanupId = null; }
    if (rateLimitCleanupId) { clearInterval(rateLimitCleanupId); rateLimitCleanupId = null; }
}

export function clearRateLimitMaps() {
    connectionCounts.clear();
    failedAuthAttempts.clear();
    eventCounts.clear();
    chatMessageCounts.clear();

    healthCounts.clear();
    adminMetricsAuthCounts.clear();
    roomListCooldowns.clear();
    leaveRoomCounts.clear();
}
