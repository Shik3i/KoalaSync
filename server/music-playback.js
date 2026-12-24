import {
    MAX_MEDIA_TIME,
    MUSIC_PLAYBACK_MAX_MATCHES,
    MUSIC_SOURCES,
    MUSIC_WHEN_EMPTY
} from '../shared/constants.js';
import { canControlQueue } from './music-queue.js';

// Music Sync playback (capability music-v1).
//
// The relay keeps one playback state per room: which queue track is current,
// its phase and position. Only controllers may change it, so guests in a DJ
// room cannot pause or skip. Everything else (clock ticks, matching results,
// readiness for a track) is peer status that the relay checks for shape and
// relays with the sender's peer ID; clients decide what to do with it.

const TRACK_ID_PATTERN = /^t[0-9]{1,9}$/;
const PHASES = ['loading', 'playing', 'paused', 'stopped'];
const MATCH_STATUSES = ['found', 'unsure', 'missing'];
const READY_STATUSES = ['ready', 'skip'];
const MAX_POSITION_MS = MAX_MEDIA_TIME * 1000;

function validTrackId(value) {
    return typeof value === 'string' && TRACK_ID_PATTERN.test(value);
}

function validPosition(value) {
    return Number.isSafeInteger(value) && value >= 0 && value <= MAX_POSITION_MS;
}

function normalizeSettings(value, previous) {
    const base = previous || { shuffle: false, autoDj: false, whenEmpty: 'stop' };
    if (!value || typeof value !== 'object') return base;
    return {
        shuffle: typeof value.shuffle === 'boolean' ? value.shuffle : base.shuffle,
        autoDj: typeof value.autoDj === 'boolean' ? value.autoDj : base.autoDj,
        whenEmpty: MUSIC_WHEN_EMPTY.includes(value.whenEmpty) ? value.whenEmpty : base.whenEmpty
    };
}

function reject(reason) {
    return { ok: false, reason };
}

/** Position of a stored state at `now`, extrapolated while playing. */
export function musicPlaybackSnapshot(playback, now) {
    if (!playback) return null;
    const elapsed = playback.phase === 'playing' ? Math.max(0, now - playback.updatedAt) : 0;
    return {
        kind: 'state',
        revision: playback.revision,
        trackId: playback.trackId,
        phase: playback.phase,
        positionMs: Math.min(MAX_POSITION_MS, playback.positionMs + elapsed),
        settings: playback.settings,
        senderId: playback.senderId
    };
}

/**
 * Check one music_playback message. Returns { ok: true, broadcast } with the
 * message to relay, or { ok: false, reason }. A 'state' message is stored on
 * the room.
 */
export function applyMusicPlaybackMessage(room, msg, senderPeerId, now = Date.now()) {
    if (!room || !msg || typeof msg !== 'object' || typeof senderPeerId !== 'string' || !senderPeerId) {
        return reject('invalid_message');
    }
    switch (msg.kind) {
    case 'state': {
        if (!canControlQueue(room, senderPeerId)) return reject('not_controller');
        const trackId = msg.trackId === null ? null : (validTrackId(msg.trackId) ? msg.trackId : undefined);
        if (trackId === undefined) return reject('invalid_track');
        if (!PHASES.includes(msg.phase)) return reject('invalid_phase');
        if (trackId === null && msg.phase !== 'stopped') return reject('invalid_phase');
        const positionMs = msg.positionMs === undefined ? 0 : msg.positionMs;
        if (!validPosition(positionMs)) return reject('invalid_position');
        const previous = room.musicPlayback;
        room.musicPlayback = {
            revision: (previous?.revision || 0) + 1,
            trackId,
            phase: msg.phase,
            positionMs,
            updatedAt: now,
            settings: normalizeSettings(msg.settings, previous?.settings),
            senderId: senderPeerId
        };
        return { ok: true, broadcast: musicPlaybackSnapshot(room.musicPlayback, now) };
    }
    case 'tick': {
        if (!validTrackId(msg.trackId) || !validPosition(msg.positionMs) || typeof msg.playing !== 'boolean') {
            return reject('invalid_tick');
        }
        return { ok: true, broadcast: { kind: 'tick', trackId: msg.trackId, positionMs: msg.positionMs, playing: msg.playing } };
    }
    case 'presence': {
        const source = msg.source === null ? null : (MUSIC_SOURCES.includes(msg.source) ? msg.source : undefined);
        if (source === undefined) return reject('invalid_source');
        return { ok: true, broadcast: { kind: 'presence', source } };
    }
    case 'matches': {
        if (!Array.isArray(msg.items) || msg.items.length === 0) return reject('invalid_matches');
        if (msg.items.length > MUSIC_PLAYBACK_MAX_MATCHES) return reject('too_many_matches');
        const items = [];
        for (const item of msg.items) {
            if (!Array.isArray(item) || !validTrackId(item[0]) || !MATCH_STATUSES.includes(item[1])) {
                return reject('invalid_matches');
            }
            items.push([item[0], item[1]]);
        }
        return { ok: true, broadcast: { kind: 'matches', items } };
    }
    case 'ready': {
        if (!validTrackId(msg.trackId) || !READY_STATUSES.includes(msg.status)) return reject('invalid_ready');
        return { ok: true, broadcast: { kind: 'ready', trackId: msg.trackId, status: msg.status } };
    }
    case 'ended': {
        if (!validTrackId(msg.trackId)) return reject('invalid_track');
        return { ok: true, broadcast: { kind: 'ended', trackId: msg.trackId } };
    }
    default:
        return reject('invalid_message');
    }
}
