import { describe, expect, it } from 'vitest';
import { CONTROL_MODES, MUSIC_PLAYBACK_MAX_MATCHES } from '../shared/constants.js';
import { applyMusicPlaybackMessage, musicPlaybackSnapshot } from './music-playback.js';

function djRoom() {
    return { controlMode: CONTROL_MODES.HOST_ONLY, hostPeerId: 'dj', controllers: new Set(['dj']) };
}

describe('music playback state', () => {
    it('lets controllers set the state and extrapolates the position while playing', () => {
        const room = djRoom();
        const result = applyMusicPlaybackMessage(room, {
            kind: 'state', trackId: 't1', phase: 'playing', positionMs: 1000, settings: { shuffle: true }
        }, 'dj', 5000);
        expect(result.ok).toBe(true);
        expect(result.broadcast).toEqual({
            kind: 'state', revision: 1, trackId: 't1', phase: 'playing', positionMs: 1000,
            settings: { shuffle: true, autoDj: false, whenEmpty: 'stop' }, senderId: 'dj'
        });
        expect(musicPlaybackSnapshot(room.musicPlayback, 7500).positionMs).toBe(3500);
        applyMusicPlaybackMessage(room, { kind: 'state', trackId: 't1', phase: 'paused', positionMs: 4000 }, 'dj', 8000);
        // Settings carry over, a paused position stays put.
        expect(musicPlaybackSnapshot(room.musicPlayback, 20000)).toMatchObject({
            revision: 2, positionMs: 4000, settings: { shuffle: true }
        });
    });

    it('keeps guests in a DJ room from pausing or skipping', () => {
        const room = djRoom();
        expect(applyMusicPlaybackMessage(room, { kind: 'state', trackId: 't1', phase: 'paused' }, 'guest'))
            .toEqual({ ok: false, reason: 'not_controller' });
        const equal = { controlMode: CONTROL_MODES.EVERYONE, hostPeerId: 'dj', controllers: new Set(['dj']) };
        expect(applyMusicPlaybackMessage(equal, { kind: 'state', trackId: 't1', phase: 'paused' }, 'guest').ok).toBe(true);
    });

    it('rejects malformed states', () => {
        const room = djRoom();
        const bad = [
            { kind: 'state', trackId: 'x1', phase: 'playing' },
            { kind: 'state', trackId: 't1', phase: 'dancing' },
            { kind: 'state', trackId: null, phase: 'playing' },
            { kind: 'state', trackId: 't1', phase: 'playing', positionMs: -1 },
            { kind: 'state', trackId: 't1', phase: 'playing', positionMs: 1.5 }
        ];
        for (const msg of bad) expect(applyMusicPlaybackMessage(room, msg, 'dj').ok).toBe(false);
        expect(applyMusicPlaybackMessage(room, { kind: 'state', trackId: null, phase: 'stopped' }, 'dj').ok).toBe(true);
        expect(room.musicPlayback.revision).toBe(1);
    });
});

describe('music peer status', () => {
    it('relays ticks, presence, matches, readiness and ends from anyone', () => {
        const room = djRoom();
        expect(applyMusicPlaybackMessage(room, { kind: 'tick', trackId: 't1', positionMs: 10, playing: true }, 'guest').broadcast)
            .toEqual({ kind: 'tick', trackId: 't1', positionMs: 10, playing: true });
        expect(applyMusicPlaybackMessage(room, { kind: 'presence', source: 'apple' }, 'guest').broadcast)
            .toEqual({ kind: 'presence', source: 'apple' });
        expect(applyMusicPlaybackMessage(room, { kind: 'presence', source: null }, 'guest').ok).toBe(true);
        expect(applyMusicPlaybackMessage(room, { kind: 'matches', items: [['t1', 'found', 'extra'], ['t2', 'missing']] }, 'guest').broadcast)
            .toEqual({ kind: 'matches', items: [['t1', 'found'], ['t2', 'missing']] });
        expect(applyMusicPlaybackMessage(room, { kind: 'ready', trackId: 't1', status: 'skip' }, 'guest').ok).toBe(true);
        expect(applyMusicPlaybackMessage(room, { kind: 'ended', trackId: 't1' }, 'guest').ok).toBe(true);
        expect(room.musicPlayback).toBeUndefined();
    });

    it('rejects bad peer messages', () => {
        const room = djRoom();
        const many = Array.from({ length: MUSIC_PLAYBACK_MAX_MATCHES + 1 }, (_, i) => [`t${i}`, 'found']);
        expect(applyMusicPlaybackMessage(room, { kind: 'matches', items: many }, 'g')).toEqual({ ok: false, reason: 'too_many_matches' });
        expect(applyMusicPlaybackMessage(room, { kind: 'matches', items: [['t1', 'maybe']] }, 'g').ok).toBe(false);
        expect(applyMusicPlaybackMessage(room, { kind: 'presence', source: 'deezer' }, 'g').ok).toBe(false);
        expect(applyMusicPlaybackMessage(room, { kind: 'ready', trackId: 't1', status: 'ok' }, 'g').ok).toBe(false);
        expect(applyMusicPlaybackMessage(room, { kind: 'tick', trackId: 't1', positionMs: 1 }, 'g').ok).toBe(false);
        expect(applyMusicPlaybackMessage(room, { kind: 'nope' }, 'g').ok).toBe(false);
        expect(applyMusicPlaybackMessage(room, null, 'g').ok).toBe(false);
    });
});
