// Music Sync track matching (work package 3, see docs/MUSIC_SYNC.md).
//
// Each listener looks a queued track up in their own web player and scores the
// results by title, artist and duration. The outcome is one of three states:
// found (play it), unsure (play the best guess, flag it) or missing (skip it).

const DECORATION = /\s*[([][^)\]]*(?:feat\.?|ft\.?|with|remaster(?:ed)?|radio edit|single version|album version|explicit|clean|mono|stereo|live|edit|version|mix)[^)\]]*[)\]]/gi;
const DASH_SUFFIX = /\s+-\s+(?:.*\b(?:remaster(?:ed)?|radio edit|single version|album version|live|edit|version|mono|stereo)\b.*)$/i;

export function normalizeText(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
        .trim();
}

/** Title without featured artists, remaster and edit notes. */
export function coreTitle(title) {
    return normalizeText(String(title || '').replace(DECORATION, '').replace(DASH_SUFFIX, ''));
}

function tokens(text) {
    return new Set(normalizeText(text).split(' ').filter(Boolean));
}

function overlap(a, b) {
    const left = tokens(a);
    const right = tokens(b);
    if (left.size === 0 || right.size === 0) return 0;
    let shared = 0;
    for (const token of left) if (right.has(token)) shared++;
    return shared / Math.max(left.size, right.size);
}

export function primaryArtist(artist) {
    return String(artist || '').split(/,|&| and | x | feat\.? | ft\.? /i)[0].trim();
}

function artistMatches(wanted, candidate) {
    const first = normalizeText(primaryArtist(wanted));
    const all = normalizeText(candidate);
    if (!first || !all) return false;
    return all === first || ` ${all} `.includes(` ${first} `) || overlap(primaryArtist(wanted), candidate) >= 0.5;
}

function titleScore(wanted, candidate) {
    const a = coreTitle(wanted);
    const b = coreTitle(candidate);
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.startsWith(b) || b.startsWith(a)) return 0.85;
    return overlap(a, b);
}

/**
 * Score search results for one queued track.
 * Returns { status: 'found' | 'unsure' | 'missing', sourceId }.
 */
export function scoreCandidates(track, candidates) {
    let best = null;
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
        if (!candidate || !candidate.sourceId) continue;
        const title = titleScore(track.title, candidate.title);
        const artist = artistMatches(track.artist, candidate.artist);
        const delta = candidate.durationMs > 0 && track.durationMs > 0
            ? Math.abs(candidate.durationMs - track.durationMs)
            : Infinity;
        let status = 'missing';
        if (title === 1 && artist && delta <= 2000) status = 'found';
        else if (title >= 0.85 && artist && delta <= 10000) status = 'unsure';
        else if (title === 1 && artist && delta === Infinity) status = 'unsure';
        const rank = (status === 'found' ? 2 : status === 'unsure' ? 1 : 0) * 1e6
            + title * 1e4 - Math.min(delta, 1e4);
        if (!best || rank > best.rank) best = { rank, status, sourceId: candidate.sourceId };
    }
    if (!best || best.status === 'missing') return { status: 'missing', sourceId: null };
    return { status: best.status, sourceId: best.sourceId };
}

/** The query sent to a web player's search for one track. */
export function searchQuery(track) {
    return `${coreTitle(track.title)} ${normalizeText(primaryArtist(track.artist))}`.trim();
}
