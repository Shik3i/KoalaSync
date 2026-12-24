import { describe, expect, it } from 'vitest';
import { __test } from './popup-music.js';

const { formatClock, matchNote, trackNote, reasonText } = __test;

describe('popup music helpers', () => {
    it('formats track times', () => {
        expect(formatClock(0)).toBe('0:00');
        expect(formatClock(61_500)).toBe('1:02');
        expect(formatClock(-5)).toBe('0:00');
        expect(formatClock(undefined)).toBe('0:00');
    });

    it('describes who added a track', () => {
        expect(trackNote({ artist: 'A', durationMs: 90_000, addedByName: 'Kim' })).toBe('A · 1:30 · MUSIC_ADDED_BY');
        expect(trackNote({ byMe: true }, { suggestion: true })).toBe('MUSIC_SUGGESTED_BY');
        expect(trackNote({})).toBe('');
    });

    it('lists match problems for me and for others', () => {
        expect(matchNote({ mine: 'found', missing: [], unsure: [] })).toBe('');
        expect(matchNote({ mine: 'missing', missing: ['Kim'], unsure: ['Lu'] }))
            .toBe('MUSIC_MATCH_MISSING_SELF · MUSIC_MATCH_MISSING_FOR · MUSIC_MATCH_UNSURE_FOR');
        expect(matchNote({ mine: 'unsure' })).toBe('MUSIC_MATCH_UNSURE_SELF');
    });

    it('maps failure reasons to messages', () => {
        expect(reasonText('not_controller')).toBe('MUSIC_ERR_NOT_CONTROLLER');
        expect(reasonText('something_else')).toBe('MUSIC_ERR_GENERIC');
    });
});
