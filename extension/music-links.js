// Music Sync links (work package 4, see docs/MUSIC_SYNC.md).
//
// Turns a pasted or current-tab URL into what it points at, and reads the
// public Spotify embed page, which lists a track, album or playlist with
// title, artists and duration without any account or API key.

const SPOTIFY_ID = /^[A-Za-z0-9]{1,64}$/;
const APPLE_ID = /^[A-Za-z0-9.]{1,64}$/;

/**
 * Parse a music link.
 * Returns { source, kind, id } with kind 'track' | 'album' | 'playlist' |
 * 'library-playlist', or null.
 */
export function parseMusicLink(value) {
    let url;
    try {
        url = new URL(String(value || '').trim());
    } catch {
        return null;
    }
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean);
    if (host === 'open.spotify.com') {
        // Paths can carry a locale prefix such as /intl-de/track/<id>.
        const index = parts.findIndex(part => ['track', 'album', 'playlist'].includes(part));
        if (index < 0 || !SPOTIFY_ID.test(parts[index + 1] || '')) return null;
        return { source: 'spotify', kind: parts[index], id: parts[index + 1] };
    }
    if (host === 'music.apple.com' || host.endsWith('.music.apple.com')) {
        const songParam = url.searchParams.get('i');
        if (parts.includes('album') && songParam && APPLE_ID.test(songParam)) {
            return { source: 'apple', kind: 'track', id: songParam };
        }
        if (parts[1] === 'playlist' && parts[0] === 'library' && APPLE_ID.test(parts[2] || '')) {
            return { source: 'apple', kind: 'library-playlist', id: parts[2] };
        }
        const last = parts[parts.length - 1] || '';
        for (const [segment, kind] of [['song', 'track'], ['album', 'album'], ['playlist', 'playlist']]) {
            if (parts.includes(segment) && APPLE_ID.test(last)) return { source: 'apple', kind, id: last };
        }
    }
    return null;
}

function spotifyIdFromUri(uri) {
    const match = /^spotify:track:([A-Za-z0-9]{1,64})$/.exec(String(uri || ''));
    return match ? match[1] : null;
}

function cleanText(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** Read the tracks out of an open.spotify.com/embed/<kind>/<id> page. */
export function parseSpotifyEmbed(html) {
    const match = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(String(html || ''));
    if (!match) return [];
    let entity;
    try {
        entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
    } catch {
        return [];
    }
    if (!entity) return [];
    const tracks = [];
    if (entity.type === 'track') {
        const sourceId = spotifyIdFromUri(entity.uri);
        const artist = (entity.artists || []).map(a => cleanText(a?.name)).filter(Boolean).join(', ');
        const title = cleanText(entity.name || entity.title);
        if (sourceId && title && artist && entity.duration > 0) {
            tracks.push({ source: 'spotify', sourceId, title, artist, durationMs: Math.round(entity.duration) });
        }
        return tracks;
    }
    for (const item of entity.trackList || []) {
        const sourceId = spotifyIdFromUri(item?.uri);
        const title = cleanText(item?.title);
        const artist = cleanText(item?.subtitle);
        if (!sourceId || !title || !artist || !(item.duration > 0) || item.isPlayable === false) continue;
        tracks.push({ source: 'spotify', sourceId, title, artist, durationMs: Math.round(item.duration) });
    }
    return tracks;
}

export function spotifyEmbedUrl(link) {
    return `https://open.spotify.com/embed/${link.kind}/${link.id}`;
}
