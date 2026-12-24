import { describe, expect, it } from 'vitest';
import {
    CONTROL_MODES,
    MUSIC_QUEUE_MAX_SUGGESTIONS,
    MUSIC_QUEUE_MAX_TRACKS,
    MUSIC_QUEUE_MAX_TRACKS_PER_ADD
} from '../shared/constants.js';
import {
    applyMusicQueueOp,
    canControlQueue,
    createMusicQueue,
    musicQueueSnapshotParts,
    normalizeTrack
} from './music-queue.js';

function track(n, overrides = {}) {
    return {
        source: 'spotify',
        sourceId: `sp${n}`,
        title: `Song ${n}`,
        artist: 'Artist',
        durationMs: 200000 + n,
        ...overrides
    };
}

function everyoneRoom() {
    return { controlMode: CONTROL_MODES.EVERYONE, hostPeerId: 'dj', controllers: new Set(['dj']) };
}

function djRoom() {
    return { controlMode: CONTROL_MODES.HOST_ONLY, hostPeerId: 'dj', controllers: new Set(['dj', 'cohost']) };
}

function ids(room) {
    return room.musicQueue.tracks.map(t => t.id);
}

describe('music queue track validation', () => {
    it('keeps only known fields and trims text', () => {
        expect(normalizeTrack({ ...track(1), title: '  Get Lucky  ', extra: 'x', addedBy: 'spoof' })).toEqual({
            source: 'spotify', sourceId: 'sp1', title: 'Get Lucky', artist: 'Artist', durationMs: 200001
        });
    });

    it('rejects unknown sources, bad IDs, empty text and bad durations', () => {
        expect(normalizeTrack(track(1, { source: 'deezer' }))).toBeNull();
        expect(normalizeTrack(track(1, { sourceId: 'has space' }))).toBeNull();
        expect(normalizeTrack(track(1, { title: '   ' }))).toBeNull();
        expect(normalizeTrack(track(1, { durationMs: 0 }))).toBeNull();
        expect(normalizeTrack(track(1, { durationMs: 1.5 }))).toBeNull();
        expect(normalizeTrack(null)).toBeNull();
    });

    it('clamps long titles to 100 characters', () => {
        expect(normalizeTrack(track(1, { title: 'x'.repeat(300) })).title).toHaveLength(100);
    });
});

describe('equal room (everyone)', () => {
    it('lets any peer add, move and remove with server IDs and revisions', () => {
        const room = everyoneRoom();
        const added = applyMusicQueueOp(room, { op: 'add', tracks: [track(1), track(2), track(3)] }, 'guest');
        expect(added.ok).toBe(true);
        expect(added.change).toMatchObject({ revision: 1, kind: 'added' });
        expect(added.change.tracks.map(t => t.addedBy)).toEqual(['guest', 'guest', 'guest']);
        expect(ids(room)).toEqual(['t1', 't2', 't3']);

        expect(applyMusicQueueOp(room, { op: 'move', id: 't3', toIndex: 0 }, 'other').change)
            .toMatchObject({ revision: 2, kind: 'moved', id: 't3', toIndex: 0 });
        expect(ids(room)).toEqual(['t3', 't1', 't2']);

        expect(applyMusicQueueOp(room, { op: 'remove', ids: ['t1'] }, 'other').change)
            .toMatchObject({ revision: 3, kind: 'removed', ids: ['t1'] });
        expect(ids(room)).toEqual(['t3', 't2']);
    });

    it('clamps a move past the end and rejects a no-op move', () => {
        const room = everyoneRoom();
        applyMusicQueueOp(room, { op: 'add', tracks: [track(1), track(2)] }, 'a');
        expect(applyMusicQueueOp(room, { op: 'move', id: 't1', toIndex: 99 }, 'a').change.toIndex).toBe(1);
        expect(applyMusicQueueOp(room, { op: 'move', id: 't1', toIndex: 1 }, 'a')).toEqual({ ok: false, reason: 'no_change' });
        expect(applyMusicQueueOp(room, { op: 'move', id: 't1', toIndex: -1 }, 'a')).toEqual({ ok: false, reason: 'invalid_index' });
        expect(applyMusicQueueOp(room, { op: 'move', id: 't9', toIndex: 0 }, 'a')).toEqual({ ok: false, reason: 'unknown_ids' });
    });

    it('rejects a whole add when any track is invalid and leaves the revision alone', () => {
        const room = everyoneRoom();
        expect(applyMusicQueueOp(room, { op: 'add', tracks: [track(1), { title: 'x' }] }, 'a'))
            .toEqual({ ok: false, reason: 'invalid_tracks' });
        expect(room.musicQueue.revision).toBe(0);
        expect(room.musicQueue.tracks).toEqual([]);
    });

    it('limits batch size and total queue length', () => {
        const room = everyoneRoom();
        const tooMany = Array.from({ length: MUSIC_QUEUE_MAX_TRACKS_PER_ADD + 1 }, (_, i) => track(i));
        expect(applyMusicQueueOp(room, { op: 'add', tracks: tooMany }, 'a').reason).toBe('too_many_tracks');
        room.musicQueue.tracks = Array.from({ length: MUSIC_QUEUE_MAX_TRACKS }, (_, i) => ({ id: `t${i}` }));
        expect(applyMusicQueueOp(room, { op: 'add', tracks: [track(1)] }, 'a').reason).toBe('queue_full');
    });
});

describe('DJ room (host-only)', () => {
    it('turns a guest add into a suggestion and lets only a DJ approve it to the end', () => {
        const room = djRoom();
        applyMusicQueueOp(room, { op: 'add', tracks: [track(1), track(2)] }, 'dj');
        const suggested = applyMusicQueueOp(room, { op: 'add', tracks: [track(3)] }, 'guest');
        expect(suggested.change).toMatchObject({ kind: 'suggested' });
        expect(room.musicQueue.suggestions.map(t => t.id)).toEqual(['t3']);
        expect(ids(room)).toEqual(['t1', 't2']);

        expect(applyMusicQueueOp(room, { op: 'approve', ids: ['t3'] }, 'guest')).toEqual({ ok: false, reason: 'not_controller' });
        expect(applyMusicQueueOp(room, { op: 'approve', ids: ['t3'] }, 'cohost').change)
            .toMatchObject({ kind: 'approved', ids: ['t3'] });
        expect(ids(room)).toEqual(['t1', 't2', 't3']);
        expect(room.musicQueue.suggestions).toEqual([]);
    });

    it('blocks guests from moving, clearing and removing queued tracks', () => {
        const room = djRoom();
        applyMusicQueueOp(room, { op: 'add', tracks: [track(1), track(2)] }, 'dj');
        expect(applyMusicQueueOp(room, { op: 'move', id: 't2', toIndex: 0 }, 'guest').reason).toBe('not_controller');
        expect(applyMusicQueueOp(room, { op: 'clear' }, 'guest').reason).toBe('not_controller');
        expect(applyMusicQueueOp(room, { op: 'remove', ids: ['t1'] }, 'guest').reason).toBe('not_controller');
        expect(ids(room)).toEqual(['t1', 't2']);
    });

    it('lets a guest withdraw their own suggestion but not someone else\'s', () => {
        const room = djRoom();
        applyMusicQueueOp(room, { op: 'add', tracks: [track(1)] }, 'guest');
        applyMusicQueueOp(room, { op: 'add', tracks: [track(2)] }, 'other');
        expect(applyMusicQueueOp(room, { op: 'remove', ids: ['t2'] }, 'guest').reason).toBe('not_controller');
        expect(applyMusicQueueOp(room, { op: 'remove', ids: ['t1', 't2'] }, 'guest').change.ids).toEqual(['t1']);
        expect(room.musicQueue.suggestions.map(t => t.id)).toEqual(['t2']);
    });

    it('caps pending suggestions', () => {
        const room = djRoom();
        room.musicQueue = createMusicQueue();
        room.musicQueue.suggestions = Array.from({ length: MUSIC_QUEUE_MAX_SUGGESTIONS }, (_, i) => ({ id: `t${i}` }));
        expect(applyMusicQueueOp(room, { op: 'add', tracks: [track(1)] }, 'guest').reason).toBe('queue_full');
    });

    it('lets a DJ clear everything once', () => {
        const room = djRoom();
        applyMusicQueueOp(room, { op: 'add', tracks: [track(1)] }, 'dj');
        applyMusicQueueOp(room, { op: 'add', tracks: [track(2)] }, 'guest');
        expect(applyMusicQueueOp(room, { op: 'clear' }, 'dj').change.kind).toBe('cleared');
        expect(room.musicQueue.tracks).toEqual([]);
        expect(room.musicQueue.suggestions).toEqual([]);
        expect(applyMusicQueueOp(room, { op: 'clear' }, 'dj').reason).toBe('no_change');
    });

    it('follows control mode changes immediately', () => {
        const room = djRoom();
        expect(canControlQueue(room, 'guest')).toBe(false);
        room.controlMode = CONTROL_MODES.EVERYONE;
        expect(canControlQueue(room, 'guest')).toBe(true);
    });
});

describe('invalid input', () => {
    it('rejects unknown ops and missing senders', () => {
        expect(applyMusicQueueOp(everyoneRoom(), { op: 'explode' }, 'a').reason).toBe('invalid_op');
        expect(applyMusicQueueOp(everyoneRoom(), { op: 'add', tracks: [track(1)] }, '').reason).toBe('invalid_op');
        expect(applyMusicQueueOp(null, { op: 'clear' }, 'a').reason).toBe('invalid_op');
    });

    it('rejects more than 50 IDs instead of truncating', () => {
        const room = djRoom();
        const many = Array.from({ length: 51 }, (_, i) => `t${i + 1}`);
        expect(applyMusicQueueOp(room, { op: 'remove', ids: many }, 'dj').reason).toBe('too_many_ids');
        expect(applyMusicQueueOp(room, { op: 'approve', ids: many }, 'dj').reason).toBe('too_many_ids');
    });

    it('ignores malformed IDs', () => {
        const room = everyoneRoom();
        applyMusicQueueOp(room, { op: 'add', tracks: [track(1)] }, 'a');
        expect(applyMusicQueueOp(room, { op: 'remove', ids: ['x', 5, null] }, 'a').reason).toBe('unknown_ids');
        expect(applyMusicQueueOp(room, { op: 'remove', ids: 't1' }, 'a').reason).toBe('unknown_ids');
    });
});

describe('snapshots', () => {
    it('returns one empty part for an empty or missing queue', () => {
        expect(musicQueueSnapshotParts(null)).toEqual([
            { kind: 'snapshot', revision: 0, part: 0, parts: 1, tracks: [], suggestions: [] }
        ]);
    });

    it('splits tracks and suggestions into ordered chunks with one revision', () => {
        const room = djRoom();
        for (let i = 0; i < 6; i++) applyMusicQueueOp(room, { op: 'add', tracks: [track(i)] }, 'dj');
        applyMusicQueueOp(room, { op: 'add', tracks: [track(9)] }, 'guest');
        const parts = musicQueueSnapshotParts(room.musicQueue, 3);
        expect(parts).toHaveLength(3);
        expect(parts.every(p => p.revision === 7 && p.parts === 3)).toBe(true);
        expect(parts.flatMap(p => p.tracks).map(t => t.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6']);
        expect(parts.flatMap(p => p.suggestions).map(t => t.id)).toEqual(['t7']);
    });
});
