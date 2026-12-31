/**
 * Pure helpers for KoalaSync's Scheduled Start / Countdown feature.
 * Zero DOM dependencies so it can be shared between background, popup, and unit tests.
 */
import { MAX_SCHEDULED_START_MS, MIN_SCHEDULED_START_MS } from './shared/constants.js';

export function pad2(value) {
    return String(Math.max(0, Math.floor(Number(value) || 0))).padStart(2, '0');
}

export function formatRemaining(ms) {
    const clamped = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const hours = Math.floor(clamped / 3600);
    const minutes = Math.floor((clamped % 3600) / 60);
    const seconds = clamped % 60;
    return `T- ${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

export function formatClockTime(timestamp) {
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return '--:--:--';
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function parseRelativeCountdown(hoursRaw, minutesRaw, secondsRaw, now = Date.now()) {
    const parsePart = (raw) => {
        if (raw === '' || raw === null || raw === undefined) return 0;
        const num = Number(raw);
        if (!Number.isFinite(num) || num < 0 || !Number.isInteger(num)) return NaN;
        return num;
    };
    const hours = parsePart(hoursRaw);
    const minutes = parsePart(minutesRaw);
    const seconds = parsePart(secondsRaw);
    if (Number.isNaN(hours) || Number.isNaN(minutes) || Number.isNaN(seconds)) {
        return { ok: false, error: 'invalid_time' };
    }
    const remainingMs = (hours * 3600 + minutes * 60 + seconds) * 1000;
    if (remainingMs < MIN_SCHEDULED_START_MS) {
        return { ok: false, error: 'too_soon' };
    }
    if (remainingMs > MAX_SCHEDULED_START_MS) {
        return { ok: false, error: 'too_far' };
    }
    const targetAt = now + remainingMs;
    return {
        ok: true,
        remainingMs,
        targetAt,
        rolledToTomorrow: false,
        formattedTarget: formatClockTime(targetAt)
    };
}

export function parseExactClockTime(timeStr, now = Date.now()) {
    if (typeof timeStr !== 'string') return { ok: false, error: 'invalid_time' };
    const trimmed = timeStr.trim();
    const match = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return { ok: false, error: 'invalid_time' };

    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = match[3] !== undefined ? Number(match[3]) : 0;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
        return { ok: false, error: 'invalid_time' };
    }

    const base = new Date(now);
    const target = new Date(base.getTime());
    target.setHours(hours, minutes, seconds, 0);

    let rolledToTomorrow = false;
    if (target.getTime() <= now + 1000) {
        target.setDate(target.getDate() + 1);
        rolledToTomorrow = true;
    }
    const remainingMs = target.getTime() - now;
    if (remainingMs < MIN_SCHEDULED_START_MS) {
        return { ok: false, error: 'too_soon' };
    }
    if (remainingMs > MAX_SCHEDULED_START_MS) {
        return { ok: false, error: 'too_far' };
    }

    return {
        ok: true,
        remainingMs,
        targetAt: target.getTime(),
        rolledToTomorrow,
        formattedTarget: formatClockTime(target.getTime())
    };
}

export function sanitizeCountdownLabel(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\r\n\x00-\x1f\x7f]/g, '').trim().slice(0, 48);
}

/**
 * Returns prioritized user-facing blocker codes explaining why a scheduled
 * start either cannot be controlled or cannot auto-play on the local tab.
 */
export function getCountdownBlockers({
    inRoom = false,
    hasOtherPeers = false,
    relaySupported = true,
    canControl = true,
    hasTab = false,
    hasVideo = false,
    active = false
} = {}) {
    const blockers = [];
    if (!inRoom) {
        blockers.push('not_in_room');
        return blockers;
    }
    if (hasOtherPeers && !relaySupported) {
        blockers.push('relay_unsupported');
    }
    if (!canControl) {
        blockers.push('host_only');
    }
    if (!hasTab) {
        blockers.push('no_tab');
    } else if (!hasVideo) {
        blockers.push('no_video');
    }
    if (active && blockers.length === 1 && blockers[0] === 'host_only') {
        // Viewing an active countdown in host-only mode is informational, not a playback blocker.
        return blockers;
    }
    return blockers;
}
