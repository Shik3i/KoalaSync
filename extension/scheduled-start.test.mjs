import { describe, expect, it } from 'vitest';
import {
    formatClockTime,
    formatRemaining,
    getCountdownBlockers,
    parseExactClockTime,
    parseRelativeCountdown,
    sanitizeCountdownLabel
} from './scheduled-start.js';

describe('scheduled-start helpers', () => {
    it('formats remaining milliseconds as T- HH:MM:SS', () => {
        expect(formatRemaining(0)).toBe('T- 00:00:00');
        expect(formatRemaining(5100)).toBe('T- 00:00:06');
        expect(formatRemaining(3661000)).toBe('T- 01:01:01');
        expect(formatRemaining(-5000)).toBe('T- 00:00:00');
    });

    it('parses valid relative countdowns and rejects invalid bounds', () => {
        const now = new Date(2026, 11, 31, 17, 0, 0, 0).getTime();
        const ok = parseRelativeCountdown('0', '5', '30', now);
        expect(ok.ok).toBe(true);
        expect(ok.remainingMs).toBe(330000);
        expect(ok.targetAt).toBe(now + 330000);

        expect(parseRelativeCountdown(0, 0, 2, now)).toEqual({ ok: false, error: 'too_soon' });
        expect(parseRelativeCountdown(25, 0, 0, now)).toEqual({ ok: false, error: 'too_far' });
        expect(parseRelativeCountdown(-1, 5, 0, now)).toEqual({ ok: false, error: 'invalid_time' });
        expect(parseRelativeCountdown(0, 1.5, 0, now)).toEqual({ ok: false, error: 'invalid_time' });
    });

    it('parses exact local clock times and rolls past times to tomorrow', () => {
        const now = new Date(2026, 11, 31, 17, 15, 0, 0).getTime();

        const today = parseExactClockTime('17:21:29', now);
        expect(today.ok).toBe(true);
        expect(today.rolledToTomorrow).toBe(false);
        expect(today.formattedTarget).toBe('17:21:29');
        expect(today.remainingMs).toBe((6 * 60 + 29) * 1000);

        const midnight = parseExactClockTime('00:00:00', now);
        expect(midnight.ok).toBe(true);
        expect(midnight.rolledToTomorrow).toBe(true);
        expect(midnight.formattedTarget).toBe('00:00:00');

        const shortFmt = parseExactClockTime('18:30', now);
        expect(shortFmt.ok).toBe(true);
        expect(shortFmt.formattedTarget).toBe('18:30:00');

        expect(parseExactClockTime('24:00:00', now)).toEqual({ ok: false, error: 'invalid_time' });
        expect(parseExactClockTime('abc', now)).toEqual({ ok: false, error: 'invalid_time' });
    });

    it('formats clock timestamps and sanitizes labels', () => {
        const ts = new Date(2026, 11, 31, 9, 5, 3, 0).getTime();
        expect(formatClockTime(ts)).toBe('09:05:03');
        expect(formatClockTime(NaN)).toBe('--:--:--');
        expect(sanitizeCountdownLabel('  LotR\nExtended\x00 ')).toBe('LotRExtended');
        expect(sanitizeCountdownLabel('a'.repeat(80)).length).toBe(48);
    });

    it('reports clear countdown blockers', () => {
        expect(getCountdownBlockers({ inRoom: false })).toEqual(['not_in_room']);
        expect(getCountdownBlockers({
            inRoom: true,
            hasOtherPeers: true,
            relaySupported: false,
            canControl: false,
            hasTab: false,
            hasVideo: false
        })).toEqual(['relay_unsupported', 'host_only', 'no_tab']);
        expect(getCountdownBlockers({
            inRoom: true,
            hasOtherPeers: true,
            relaySupported: true,
            canControl: true,
            hasTab: true,
            hasVideo: false
        })).toEqual(['no_video']);
        expect(getCountdownBlockers({
            inRoom: true,
            hasOtherPeers: true,
            relaySupported: true,
            canControl: true,
            hasTab: true,
            hasVideo: true
        })).toEqual([]);
    });
});
