import {
    MUSIC_QUEUE_MAX_TRACKS,
    MUSIC_QUEUE_MAX_SUGGESTIONS,
    MUSIC_QUEUE_MAX_TRACKS_PER_ADD,
    MUSIC_QUEUE_SNAPSHOT_CHUNK,
    MUSIC_QUEUE_MAX_IDS_PER_OP,
    MUSIC_SOURCES,
    MAX_MEDIA_TIME,
    CONTROL_MODES
} from '../shared/constants.js';

// Music Sync queue (capability music-v1).
//
// The relay owns one queue per room, in memory only, and vanishes with the
// room. Clients send small operations; the relay validates them against the
// room's Host Control mode, assigns IDs and a revision, and broadcasts the
// applied change. Peers that join late or notice a revision gap request a
// snapshot, which is delivered in chunks.

const SOURCE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const TRACK_ID_PATTERN = /^t[0-9]{1,9}$/;

export function createMusicQueue() {
    return { revision: 0, nextId: 1, tracks: [], suggestions: [] };
}

function clampText(value, max) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.substring(0, max) : null;
}

export function normalizeTrack(value) {
    if (!value || typeof value !== 'object') return null;
    const source = MUSIC_SOURCES.includes(value.source) ? value.source : null;
    const sourceId = typeof value.sourceId === 'string' && SOURCE_ID_PATTERN.test(value.sourceId)
        ? value.sourceId
        : null;
    const title = clampText(value.title, 100);
    const artist = clampText(value.artist, 100);
    const durationMs = Number.isSafeInteger(value.durationMs)
        && value.durationMs > 0
        && value.durationMs <= MAX_MEDIA_TIME * 1000
        ? value.durationMs
        : null;
    if (!source || !sourceId || !title || !artist || durationMs === null) return null;
    return { source, sourceId, title, artist, durationMs };
}

function normalizeIds(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter(id => typeof id === 'string' && TRACK_ID_PATTERN.test(id)))];
}

function tooManyIds(op) {
    return Array.isArray(op.ids) && op.ids.length > MUSIC_QUEUE_MAX_IDS_PER_OP;
}

export function canControlQueue(room, peerId) {
    return room.controlMode !== CONTROL_MODES.HOST_ONLY
        || Boolean(room.controllers && room.controllers.has(peerId));
}

function reject(reason) {
    return { ok: false, reason };
}

function commit(queue, change) {
    queue.revision += 1;
    return { ok: true, change: { revision: queue.revision, ...change } };
}

/**
 * Apply one client operation to the room queue.
 *
 * Returns { ok: true, change } with the change to broadcast, or
 * { ok: false, reason } with a stable reason code for the sender.
 */
export function applyMusicQueueOp(room, op, senderPeerId) {
    if (!room || !op || typeof op !== 'object' || typeof senderPeerId !== 'string' || !senderPeerId) {
        return reject('invalid_op');
    }
    if (!room.musicQueue) room.musicQueue = createMusicQueue();
    const queue = room.musicQueue;
    const isController = canControlQueue(room, senderPeerId);

    switch (op.op) {
    case 'add': {
        if (!Array.isArray(op.tracks) || op.tracks.length === 0) return reject('invalid_tracks');
        if (op.tracks.length > MUSIC_QUEUE_MAX_TRACKS_PER_ADD) return reject('too_many_tracks');
        const tracks = op.tracks.map(normalizeTrack);
        if (tracks.some(track => track === null)) return reject('invalid_tracks');
        // In a DJ room a guest's add becomes a suggestion the DJ must approve.
        const target = isController ? queue.tracks : queue.suggestions;
        const limit = isController ? MUSIC_QUEUE_MAX_TRACKS : MUSIC_QUEUE_MAX_SUGGESTIONS;
        if (target.length + tracks.length > limit) return reject('queue_full');
        const added = tracks.map(track => ({ id: `t${queue.nextId++}`, ...track, addedBy: senderPeerId }));
        target.push(...added);
        return commit(queue, isController
            ? { kind: 'added', tracks: added }
            : { kind: 'suggested', tracks: added });
    }
    case 'approve': {
        if (!isController) return reject('not_controller');
        if (tooManyIds(op)) return reject('too_many_ids');
        const ids = normalizeIds(op.ids);
        const approved = queue.suggestions.filter(track => ids.includes(track.id));
        if (approved.length === 0) return reject('unknown_ids');
        if (queue.tracks.length + approved.length > MUSIC_QUEUE_MAX_TRACKS) return reject('queue_full');
        queue.suggestions = queue.suggestions.filter(track => !ids.includes(track.id));
        // Approved suggestions always go to the end of the queue.
        queue.tracks.push(...approved);
        return commit(queue, { kind: 'approved', ids: approved.map(track => track.id) });
    }
    case 'remove': {
        if (tooManyIds(op)) return reject('too_many_ids');
        const ids = normalizeIds(op.ids);
        // A controller may remove anything. Anyone may withdraw their own
        // pending suggestions.
        const removable = track => ids.includes(track.id)
            && (isController || track.addedBy === senderPeerId);
        const removedTracks = isController ? queue.tracks.filter(removable) : [];
        const removedSuggestions = queue.suggestions.filter(removable);
        const removedIds = [...removedTracks, ...removedSuggestions].map(track => track.id);
        if (removedIds.length === 0) {
            return reject(ids.length > 0 && !isController ? 'not_controller' : 'unknown_ids');
        }
        queue.tracks = queue.tracks.filter(track => !removedIds.includes(track.id));
        queue.suggestions = queue.suggestions.filter(track => !removedIds.includes(track.id));
        return commit(queue, { kind: 'removed', ids: removedIds });
    }
    case 'move': {
        if (!isController) return reject('not_controller');
        const [id] = normalizeIds([op.id]);
        const from = id ? queue.tracks.findIndex(track => track.id === id) : -1;
        if (from < 0) return reject('unknown_ids');
        if (!Number.isSafeInteger(op.toIndex) || op.toIndex < 0) return reject('invalid_index');
        const toIndex = Math.min(op.toIndex, queue.tracks.length - 1);
        if (from === toIndex) return reject('no_change');
        const [track] = queue.tracks.splice(from, 1);
        queue.tracks.splice(toIndex, 0, track);
        return commit(queue, { kind: 'moved', id, toIndex });
    }
    case 'clear': {
        if (!isController) return reject('not_controller');
        if (queue.tracks.length === 0 && queue.suggestions.length === 0) return reject('no_change');
        queue.tracks = [];
        queue.suggestions = [];
        return commit(queue, { kind: 'cleared' });
    }
    default:
        return reject('invalid_op');
    }
}

/**
 * Split the queue into snapshot messages. Each part carries the same
 * revision so a client can discard a set that a newer change overtook.
 */
export function musicQueueSnapshotParts(queue, chunkSize = MUSIC_QUEUE_SNAPSHOT_CHUNK) {
    const state = queue || createMusicQueue();
    const items = [
        ...state.tracks.map(track => ({ list: 'tracks', track })),
        ...state.suggestions.map(track => ({ list: 'suggestions', track }))
    ];
    const parts = Math.max(1, Math.ceil(items.length / chunkSize));
    const result = [];
    for (let part = 0; part < parts; part++) {
        const slice = items.slice(part * chunkSize, (part + 1) * chunkSize);
        result.push({
            kind: 'snapshot',
            revision: state.revision,
            part,
            parts,
            tracks: slice.filter(item => item.list === 'tracks').map(item => item.track),
            suggestions: slice.filter(item => item.list === 'suggestions').map(item => item.track)
        });
    }
    return result;
}
