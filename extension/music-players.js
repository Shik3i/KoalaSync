// Music Sync player adapters (work package 2, see docs/MUSIC_SYNC.md).
//
// Runs in the page's MAIN world on music.apple.com and open.spotify.com.
// Both adapters expose one interface, with all times in milliseconds:
//
//   load(sourceId)  -> { ok, reason? }   load a track, leave it paused at 0
//   play() / pause() / seek(ms) -> { ok, reason? }
//   getState()      -> { source, sourceId, positionMs, durationMs, playing, at }
//   onEvent(cb)     -> unsubscribe; cb({ type: 'state' | 'ended', ...state })
//   setAutoAdvance(allowed)  let the site start its own next track or not
//   search(query)   -> { ok, tracks: [{ sourceId, title, artist, durationMs }] }
//   nowPlaying()    -> { ok, track: { sourceId|null, title, artist, durationMs } }
//   destroy()
//
// Apple Music also answers catalog(kind, id) for songs, albums and playlists.
//
// Apple Music is driven through the MusicKit instance the page ships with.
// Spotify is driven through its media element and its own player buttons.
// Nothing here talks to the relay; the content script relays commands and
// events through installMusicPlayerBridge().
(function(root) {
    const MUSIC_HOSTS = [
        { source: 'apple', domain: 'music.apple.com' },
        { source: 'spotify', domain: 'open.spotify.com' }
    ];
    const BRIDGE_TAG = '__koalaMusic';
    const SOURCE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
    // MusicKit PlaybackStates: 2 playing, 3 paused, 5 ended, 10 completed.
    const MK_PLAYING = 2;
    const MK_ENDED_STATES = new Set([5, 10]);

    function detectMusicSource(hostname) {
        const host = String(hostname || '').toLowerCase();
        const match = MUSIC_HOSTS.find(entry => host === entry.domain || host.endsWith(`.${entry.domain}`));
        return match ? match.source : null;
    }

    function fail(reason) {
        return { ok: false, reason };
    }

    function defaultEnv(win) {
        return {
            win,
            doc: win.document,
            now: () => Date.now(),
            sleep: ms => new Promise(resolve => win.setTimeout(resolve, ms))
        };
    }

    async function waitFor(env, check, timeoutMs, stepMs = 100) {
        const start = env.now();
        for (;;) {
            const value = check();
            if (value) return value;
            if (env.now() - start >= timeoutMs) return null;
            await env.sleep(stepMs);
        }
    }

    function cleanText(value) {
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    }

    function parseClock(text) {
        const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(cleanText(text));
        if (!match) return 0;
        return ((Number(match[1] || 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000;
    }

    function trackOf(sourceId, title, artist, durationMs) {
        const entry = {
            sourceId: sourceId == null ? null : String(sourceId),
            title: cleanText(title),
            artist: cleanText(artist),
            durationMs: Math.round(Number(durationMs) || 0)
        };
        return entry.title ? entry : null;
    }

    function createEmitter() {
        const listeners = new Set();
        return {
            on(cb) {
                listeners.add(cb);
                return () => listeners.delete(cb);
            },
            emit(event) {
                for (const cb of Array.from(listeners)) {
                    try { cb(event); } catch (_e) { /* a listener must not break the player */ }
                }
            },
            clear() { listeners.clear(); }
        };
    }

    // Pick the page's main media element. Spotify plays through a detached,
    // DRM-protected <video> and keeps a short looping canvas video in the DOM,
    // so remember elements the page called play() on and prefer a playing one
    // with media keys, then the most recent one with media keys, then the
    // longest one.
    function createMediaTracker(env, onPlay = () => {}) {
        const proto = env.win.HTMLMediaElement && env.win.HTMLMediaElement.prototype;
        const played = [];
        // The newest element with media keys stays known even after five
        // other elements were played since.
        let lastKeyed = null;
        let originalPlay = null;
        if (proto && typeof proto.play === 'function' && !proto.play.__koalaMusicWrapped) {
            originalPlay = proto.play;
            const wrapped = function(...args) {
                // Keep the most recent play() last, also for an element played before.
                const index = played.indexOf(this);
                if (index !== -1) played.splice(index, 1);
                played.push(this);
                if (played.length > 5) played.shift();
                if (this.mediaKeys) lastKeyed = this;
                // Let the adapter attach its listeners before playback starts.
                try { onPlay(this); } catch (_e) { /* never block the page's play() */ }
                return originalPlay.apply(this, args);
            };
            wrapped.__koalaMusicWrapped = true;
            proto.play = wrapped;
        }
        return {
            current() {
                // Most recently played first: Spotify may use a new element per track.
                const candidates = played.slice().reverse();
                if (lastKeyed && !candidates.includes(lastKeyed)) candidates.push(lastKeyed);
                for (const el of env.doc.querySelectorAll('video, audio')) {
                    if (!candidates.includes(el)) candidates.push(el);
                }
                // Looping clips without DRM are decoration (Spotify's Canvas
                // videos), never the track itself.
                const usable = candidates.filter(el => Number.isFinite(el.duration) && el.duration > 0
                    && !(el.loop && !el.mediaKeys));
                return usable.find(el => el.mediaKeys && !el.paused)
                    || usable.find(el => el.mediaKeys)
                    || usable.sort((a, b) => b.duration - a.duration)[0]
                    || null;
            },
            restore() {
                if (proto && originalPlay && proto.play.__koalaMusicWrapped) proto.play = originalPlay;
            }
        };
    }

    function createAppleMusicAdapter(env) {
        const emitter = createEmitter();
        const media = createMediaTracker(env);
        let mk = null;
        let endedCycle = false;
        let destroyed = false;
        let detach = () => {};
        // What the room asked for; load() re-applies it after quieting the queue.
        let allowAutoAdvance = false;

        // Before the first play, MusicKit has no nowPlayingItem: the loaded
        // track only sits in the queue. After it ends, nowPlayingItem is
        // cleared again, so the queue is the stable source of the track.
        function currentItem(kit) {
            if (!kit) return null;
            if (kit.nowPlayingItem) return kit.nowPlayingItem;
            const queue = kit.queue;
            const items = queue && Array.isArray(queue.items) ? queue.items : [];
            const position = queue && Number.isInteger(queue.position) && queue.position > 0 ? queue.position : 0;
            return items[position] || null;
        }

        function instance() {
            if (mk) return mk;
            const kit = env.win.MusicKit;
            const candidate = kit && typeof kit.getInstance === 'function' ? kit.getInstance() : null;
            if (!candidate) return null;
            mk = candidate;
            const onState = event => {
                const state = event && typeof event.state === 'number' ? event.state : mk.playbackState;
                const snapshot = getState();
                if (MK_ENDED_STATES.has(state)) {
                    // 'ended' (5) and then 'completed' (10) both arrive; report once.
                    const item = event && event.nowPlayingItem;
                    const sourceId = item && item.id != null ? String(item.id) : snapshot.sourceId;
                    // One report per playback cycle: the second terminal state
                    // may already see the next queue if a listener loaded it.
                    if (!endedCycle) {
                        endedCycle = true;
                        emitter.emit({ type: 'ended', ...snapshot, sourceId, playing: false });
                    }
                    return;
                }
                // A new cycle starts only when something plays; a load started
                // from an 'ended' listener must not re-arm the old one.
                if (state === MK_PLAYING) endedCycle = false;
                emitter.emit({ type: 'state', ...snapshot });
            };
            if (typeof mk.addEventListener === 'function') {
                mk.addEventListener('playbackStateDidChange', onState);
                detach = () => mk.removeEventListener?.('playbackStateDidChange', onState);
            }
            return mk;
        }

        function getState() {
            const kit = instance();
            const item = currentItem(kit);
            const el = media.current();
            let positionMs = 0;
            if (el && Number.isFinite(el.currentTime)) positionMs = el.currentTime * 1000;
            else if (kit && Number.isFinite(kit.currentPlaybackTime)) positionMs = kit.currentPlaybackTime * 1000;
            let durationMs = 0;
            if (item && Number.isFinite(item.playbackDuration)) durationMs = item.playbackDuration;
            else if (kit && Number.isFinite(kit.currentPlaybackDuration)) durationMs = kit.currentPlaybackDuration * 1000;
            return {
                source: 'apple',
                sourceId: item && item.id != null ? String(item.id) : null,
                positionMs: Math.round(positionMs),
                durationMs: Math.round(durationMs),
                playing: Boolean(kit && kit.playbackState === MK_PLAYING),
                at: env.now()
            };
        }

        // Catalog songs carry their ID directly; library songs point at it.
        function appleSong(song) {
            if (!song || (song.type && !/songs$/.test(song.type))) return null;
            const attributes = song.attributes || {};
            const catalogId = attributes.playParams?.catalogId || song.id;
            if (!SOURCE_ID_RE.test(String(catalogId || ''))) return null;
            return trackOf(catalogId, attributes.name, attributes.artistName, attributes.durationInMillis);
        }

        function quietQueue(kit) {
            // One-track queue, no shuffle or repeat: the room queue decides what's next.
            try { kit.shuffleMode = 0; } catch (_e) { /* read-only in some builds */ }
            try { kit.repeatMode = 0; } catch (_e) { /* read-only in some builds */ }
            if ('autoplayEnabled' in kit) {
                try { kit.autoplayEnabled = allowAutoAdvance; } catch (_e) { /* not supported */ }
            }
        }

        return {
            source: 'apple',
            isReady: () => Boolean(instance()),
            async load(sourceId) {
                if (destroyed) return fail('destroyed');
                if (!SOURCE_ID_RE.test(String(sourceId || ''))) return fail('invalid_source_id');
                const kit = instance();
                if (!kit || typeof kit.setQueue !== 'function') return fail('player_unavailable');
                try {
                    quietQueue(kit);
                    await kit.setQueue({ song: String(sourceId), startPlaying: false });
                    if (destroyed) return fail('destroyed');
                    if (kit.playbackState === MK_PLAYING && typeof kit.pause === 'function') await kit.pause();
                    const loaded = await waitFor(env, () => destroyed || getState().sourceId === String(sourceId), 5000);
                    if (destroyed) return fail('destroyed');
                    if (!loaded) return fail('load_timeout');
                    // Contract: the loaded track waits paused at 0.
                    if (getState().positionMs > 0) {
                        if (typeof kit.seekToTime === 'function') await kit.seekToTime(0);
                        if (destroyed) return fail('destroyed');
                        const el = media.current();
                        if (el && el.currentTime > 0) el.currentTime = 0;
                        if (getState().positionMs > 0) return fail('position_reset_failed');
                    }
                    return { ok: true };
                } catch (err) {
                    return fail(`load_failed:${err && err.message ? err.message : 'unknown'}`);
                }
            },
            async play() {
                if (destroyed) return fail('destroyed');
                const kit = instance();
                if (!kit || typeof kit.play !== 'function') return fail('player_unavailable');
                await kit.play();
                // playbackState can trail the resolved promise briefly.
                const done = await waitFor(env, () => kit.playbackState === MK_PLAYING, 2000);
                return done ? { ok: true } : fail('play_timeout');
            },
            async pause() {
                if (destroyed) return fail('destroyed');
                const kit = instance();
                if (!kit || typeof kit.pause !== 'function') return fail('player_unavailable');
                await kit.pause();
                const done = await waitFor(env, () => kit.playbackState !== MK_PLAYING, 2000);
                return done ? { ok: true } : fail('pause_timeout');
            },
            async seek(ms) {
                if (destroyed) return fail('destroyed');
                const kit = instance();
                if (!Number.isFinite(ms) || ms < 0) return fail('invalid_position');
                if (!kit || typeof kit.seekToTime !== 'function') return fail('player_unavailable');
                await kit.seekToTime(ms / 1000);
                return { ok: true };
            },
            getState,
            onEvent: cb => emitter.on(cb),
            async search(query) {
                const kit = instance();
                const text = cleanText(query).slice(0, 200);
                if (!text) return fail('invalid_query');
                if (!kit || !kit.api || typeof kit.api.music !== 'function') return fail('player_unavailable');
                try {
                    const response = await kit.api.music('/v1/catalog/{{storefrontId}}/search', {
                        term: text, types: 'songs', limit: 10
                    });
                    const songs = response?.data?.results?.songs?.data || [];
                    return { ok: true, tracks: songs.map(appleSong).filter(Boolean) };
                } catch (err) {
                    return fail(`search_failed:${err && err.message ? err.message : 'unknown'}`);
                }
            },
            nowPlaying() {
                const kit = instance();
                const item = currentItem(kit);
                if (!item) return fail('nothing_playing');
                const attributes = item.attributes || {};
                const track = trackOf(
                    attributes.playParams?.catalogId || item.id,
                    attributes.name || item.title,
                    attributes.artistName || item.artistName,
                    attributes.durationInMillis || item.playbackDuration
                );
                return track ? { ok: true, track } : fail('nothing_playing');
            },
            async catalog(kind, id) {
                const kit = instance();
                if (!['song', 'album', 'playlist', 'library-playlist'].includes(kind)) return fail('invalid_kind');
                if (!SOURCE_ID_RE.test(String(id || ''))) return fail('invalid_source_id');
                if (!kit || !kit.api || typeof kit.api.music !== 'function') return fail('player_unavailable');
                try {
                    if (kind === 'song') {
                        const response = await kit.api.music(`/v1/catalog/{{storefrontId}}/songs/${id}`);
                        const track = appleSong(response?.data?.data?.[0]);
                        return track ? { ok: true, tracks: [track] } : fail('not_found');
                    }
                    const base = kind === 'library-playlist'
                        ? `/v1/me/library/playlists/${id}/tracks`
                        : `/v1/catalog/{{storefrontId}}/${kind}s/${id}/tracks`;
                    const tracks = [];
                    for (let offset = 0; offset < 500; offset += 100) {
                        const response = await kit.api.music(base, { limit: 100, offset });
                        const items = response?.data?.data || [];
                        tracks.push(...items.map(appleSong).filter(Boolean));
                        if (items.length < 100 || !response?.data?.next) break;
                    }
                    return { ok: true, tracks };
                } catch (err) {
                    return fail(`catalog_failed:${err && err.message ? err.message : 'unknown'}`);
                }
            },
            setAutoAdvance(allowed) {
                // The room relies on this, so report whether MusicKit took it.
                const kit = instance();
                if (!kit) return fail('player_unavailable');
                if (!('autoplayEnabled' in kit)) return fail('unsupported');
                allowAutoAdvance = Boolean(allowed);
                try { kit.autoplayEnabled = Boolean(allowed); } catch (_e) { /* checked below */ }
                return kit.autoplayEnabled === Boolean(allowed) ? { ok: true } : fail('not_applied');
            },
            destroy() {
                destroyed = true;
                detach();
                media.restore();
                emitter.clear();
            }
        };
    }

    const SPOTIFY = {
        playPause: '[data-testid="control-button-playpause"]',
        shuffle: '[data-testid="control-button-shuffle"]',
        repeat: '[data-testid="control-button-repeat"]',
        pageTitle: '[data-testid="entityTitle"]',
        trackPagePlay: '[data-testid="action-bar-row"] [data-testid="play-button"]',
        trackRow: '[data-testid="tracklist-row"]',
        duration: '[data-testid="playback-duration"]'
    };

    function spotifyTrackId(href) {
        const match = /\/track\/([A-Za-z0-9]{1,64})/.exec(String(href || ''));
        return match ? match[1] : null;
    }

    function isToggledOn(button) {
        return Boolean(button) && (button.getAttribute('aria-checked') === 'true'
            || button.getAttribute('aria-checked') === 'mixed');
    }

    function createSpotifyAdapter(env) {
        const emitter = createEmitter();
        let destroyed = false;
        // A new element can start Spotify's next track on its own; bind it
        // before playback so the autoplay hold applies to it too.
        const media = createMediaTracker(env, el => { if (!destroyed) bindTo(el); });
        let allowAutoAdvance = false;
        // After our track ends, hold any playback the site starts on its own
        // until the next command from us. Its next track can start before the
        // Media Session title changes, so this cannot go by track id.
        let holdAfterEnd = false;
        let endedFor = null;
        // Listeners stay on every element the page played (a few at most), so a
        // canvas video starting or failing never drops the player's listeners.
        const bound = new Map();
        // The player bar links the album, not the track, so remember the title
        // of the track we loaded and compare it with the Media Session metadata.
        let loaded = null;

        function playingTitle() {
            const metadata = env.win.navigator && env.win.navigator.mediaSession
                && env.win.navigator.mediaSession.metadata;
            return metadata && metadata.title ? String(metadata.title) : null;
        }

        function nowPlayingId() {
            return loaded && playingTitle() === loaded.title ? loaded.id : null;
        }

        /** Like nowPlayingId, but also needs the very element that was loaded. */
        function verifiedLoadedId() {
            const id = nowPlayingId();
            return id && loaded.el && loaded.el === media.current() ? id : null;
        }

        function getState() {
            const el = bind();
            return {
                source: 'spotify',
                sourceId: nowPlayingId(),
                positionMs: el && Number.isFinite(el.currentTime) ? Math.round(el.currentTime * 1000) : 0,
                durationMs: el && Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : 0,
                playing: Boolean(el && !el.paused && !el.ended),
                at: env.now()
            };
        }

        function bind() {
            return bindTo(media.current());
        }

        // The player is the DRM element; without one, whatever current() picks.
        function isPlayer(el) {
            return Boolean(el.mediaKeys) || el === media.current();
        }

        function unbindAll() {
            for (const remove of bound.values()) remove();
            bound.clear();
        }

        function bindTo(el) {
            if (destroyed || !el || bound.has(el)) return el;
            const onState = () => {
                if (!isPlayer(el)) return;
                // Judge by this element: another one may still be marked playing.
                if (holdAfterEnd && !el.paused && !el.ended) {
                    const button = env.doc.querySelector(SPOTIFY.playPause);
                    if (button) button.click();
                    if (!el.paused) el.pause();
                    return;
                }
                const snapshot = getState();
                emitter.emit({ type: 'state', ...snapshot });
            };
            const onEnded = () => {
                if (!isPlayer(el)) return;
                const snapshot = getState();
                if (!allowAutoAdvance) holdAfterEnd = true;
                // The title alone cannot tell the next recording from this one,
                // so the loaded identity ends with its track. Clear it before
                // listeners run, so a load they start keeps its own identity.
                loaded = null;
                if (endedFor !== snapshot.sourceId) {
                    endedFor = snapshot.sourceId;
                    emitter.emit({ type: 'ended', ...snapshot, playing: false });
                }
            };
            el.addEventListener('play', onState);
            el.addEventListener('playing', onState);
            el.addEventListener('pause', onState);
            el.addEventListener('seeked', onState);
            el.addEventListener('ended', onEnded);
            bound.set(el, () => {
                el.removeEventListener('play', onState);
                el.removeEventListener('playing', onState);
                el.removeEventListener('pause', onState);
                el.removeEventListener('seeked', onState);
                el.removeEventListener('ended', onEnded);
            });
            // Drop the oldest elements, never the current player or the newest
            // element with media keys, however many others were played since.
            const keep = media.current();
            const keyed = Array.from(bound.keys()).filter(item => item.mediaKeys).pop();
            for (const [old, remove] of bound) {
                if (bound.size <= 6) break;
                if (old === keep || old === el || old === keyed) continue;
                remove();
                bound.delete(old);
            }
            return el;
        }

        function quietPlayer() {
            const shuffle = env.doc.querySelector(SPOTIFY.shuffle);
            if (isToggledOn(shuffle)) shuffle.click();
            // Repeat cycles off -> all -> one -> off.
            for (let i = 0; i < 2; i++) {
                const repeat = env.doc.querySelector(SPOTIFY.repeat);
                if (!isToggledOn(repeat)) break;
                repeat.click();
            }
        }

        // A native play() started by the fallback, until it settles.
        let pendingPlay = null;

        function cancelPendingPlay() {
            const pending = pendingPlay;
            pendingPlay = null;
            if (pending && !pending.settled && typeof pending.el.pause === 'function') pending.el.pause();
        }

        async function setPlaying(wanted) {
            if (destroyed) return fail('destroyed');
            // Only an explicit play releases the hold after a track ended.
            if (wanted) holdAfterEnd = false;
            else cancelPendingPlay();
            const reached = () => {
                const current = bind();
                // 'paused' turns false before a pending play() has data, so a
                // play counts only once the native promise settled.
                if (wanted && pendingPlay && !pendingPlay.settled) return false;
                return current && !current.paused === wanted;
            };
            if (reached()) return { ok: true };
            // The site button keeps Spotify's own state right, but a click can be
            // swallowed while a track is still starting. Retry, then fall back
            // to the media element itself.
            for (let attempt = 0; attempt < 3; attempt++) {
                const button = env.doc.querySelector(SPOTIFY.playPause);
                const el = bind();
                if (button && attempt < 2) {
                    button.click();
                } else if (el) {
                    // Never await the native promise: it can stay pending while
                    // the element buffers, and the bridge runs one command at a
                    // time. The wait below bounds it instead.
                    if (wanted) {
                        const token = { el, settled: false };
                        pendingPlay = token;
                        const settle = () => { token.settled = true; };
                        const pending = el.play();
                        if (pending && typeof pending.then === 'function') pending.then(settle, settle);
                        else settle();
                    } else {
                        el.pause();
                    }
                } else {
                    return fail('player_unavailable');
                }
                if (await waitFor(env, () => destroyed || reached(), 1200)) {
                    if (destroyed) {
                        cancelPendingPlay();
                        return fail('destroyed');
                    }
                    pendingPlay = null;
                    return { ok: true };
                }
            }
            // Cancel a play that is still pending, so it cannot start later.
            cancelPendingPlay();
            return fail(wanted ? 'play_timeout' : 'pause_timeout');
        }

        function openTrackPage(sourceId) {
            const path = `/track/${sourceId}`;
            if (env.win.location.pathname === path) return;
            // Spotify is a single-page app: route in place so this script survives.
            // replaceState keeps the user's Back history free of handled tracks.
            env.win.history.replaceState({}, '', path);
            env.win.dispatchEvent(new env.win.PopStateEvent('popstate', { state: {} }));
        }

        function readSearchRows() {
            const rows = Array.from(env.doc.querySelectorAll(SPOTIFY.trackRow));
            const tracks = [];
            for (const row of rows.slice(0, 10)) {
                const link = row.querySelector('a[href*="/track/"]');
                const sourceId = link ? spotifyTrackId(link.getAttribute('href')) : null;
                if (!sourceId) continue;
                const artists = Array.from(row.querySelectorAll('a[href*="/artist/"]')).map(a => cleanText(a.textContent));
                let durationMs = 0;
                for (const node of row.querySelectorAll('div, span')) {
                    if (node.childElementCount === 0 && parseClock(node.textContent)) {
                        durationMs = parseClock(node.textContent);
                    }
                }
                const track = trackOf(sourceId, link.textContent, artists.filter(Boolean).join(', '), durationMs);
                if (track) tracks.push(track);
            }
            return tracks;
        }

        return {
            source: 'spotify',
            isReady: () => Boolean(env.doc.querySelector(SPOTIFY.playPause)),
            async search(query) {
                if (destroyed) return fail('destroyed');
                const text = cleanText(query).slice(0, 200);
                if (!text) return fail('invalid_query');
                // Spotify has no search call a page can use, so read its own
                // search results page. Routing there keeps playback going.
                const firstHref = () => {
                    const link = env.doc.querySelector(`${SPOTIFY.trackRow} a[href*="/track/"]`);
                    return link ? link.getAttribute('href') : null;
                };
                const before = firstHref();
                const path = `/search/${encodeURIComponent(text)}/tracks`;
                const routedAt = env.now();
                // replaceState: matching a playlist must not pile up Back entries.
                env.win.history.replaceState({}, '', path);
                env.win.dispatchEvent(new env.win.PopStateEvent('popstate', { state: {} }));
                const ready = await waitFor(env, () => {
                    const href = firstHref();
                    if (!href) return null;
                    // The old rows can linger for a moment after routing.
                    return href !== before || env.now() - routedAt >= 1500 ? href : null;
                }, 8000);
                if (destroyed) return fail('destroyed');
                if (!ready) return { ok: true, tracks: [] };
                return { ok: true, tracks: readSearchRows() };
            },
            nowPlaying() {
                const metadata = env.win.navigator && env.win.navigator.mediaSession
                    && env.win.navigator.mediaSession.metadata;
                if (!metadata || !metadata.title) return fail('nothing_playing');
                const el = bind();
                // Before the DRM element has played once it is not known yet;
                // the player bar's duration label is right in that case.
                const durationMs = el && el.mediaKeys && Number.isFinite(el.duration)
                    ? el.duration * 1000
                    : parseClock(env.doc.querySelector(SPOTIFY.duration)?.textContent)
                        || (el && Number.isFinite(el.duration) ? el.duration * 1000 : 0);
                let sourceId = nowPlayingId();
                if (!sourceId) {
                    // On the track's own page the heading names it.
                    const pageId = spotifyTrackId(env.win.location.pathname);
                    const heading = env.doc.querySelector(SPOTIFY.pageTitle);
                    if (pageId && heading && cleanText(heading.textContent) === cleanText(metadata.title)) sourceId = pageId;
                }
                const track = trackOf(sourceId, metadata.title, metadata.artist, durationMs);
                return track ? { ok: true, track } : fail('nothing_playing');
            },
            async load(sourceId) {
                if (destroyed) return fail('destroyed');
                if (!/^[A-Za-z0-9]{1,64}$/.test(String(sourceId || ''))) return fail('invalid_source_id');
                quietPlayer();
                holdAfterEnd = false;
                endedFor = null;
                // Spotify starts a new DRM element per track, so the element ties
                // a cache hit to the recording; a matching title alone does not.
                if (verifiedLoadedId() !== sourceId) {
                    loaded = null;
                    const headingText = () => {
                        const heading = env.doc.querySelector(SPOTIFY.pageTitle);
                        return heading && heading.textContent ? heading.textContent.trim() : '';
                    };
                    // Right after routing, the previous page's heading is still
                    // shown. Wait for it to change; a track with the very same
                    // title is accepted after a short grace period.
                    const routed = spotifyTrackId(env.win.location.pathname) !== sourceId;
                    const previous = routed ? headingText() : '';
                    // Stop whatever plays now, so that playback after routing can
                    // only be the routed track starting, even under the same title.
                    const before = bind();
                    if (before && !before.paused) {
                        const stopped = await setPlaying(false);
                        if (!stopped.ok) return stopped;
                        if (destroyed) return fail('destroyed');
                    }
                    const routedAt = env.now();
                    openTrackPage(sourceId);
                    const title = await waitFor(env, () => {
                        const text = headingText();
                        if (!text || spotifyTrackId(env.win.location.pathname) !== sourceId) return null;
                        if (previous && text === previous && env.now() - routedAt < 2500) return null;
                        return text;
                    }, 8000);
                    if (destroyed) return fail('destroyed');
                    if (!title) return fail('track_page_timeout');
                    // Wait until it really plays: the metadata switches before
                    // playback starts, and a pause sent earlier would be undone.
                    const isPlaying = () => {
                        const el = playingTitle() === title ? bind() : null;
                        return el && !el.paused ? el : null;
                    };
                    // Routing to a track page usually starts it on its own.
                    let started = await waitFor(env, isPlaying, 4000);
                    if (destroyed) return fail('destroyed');
                    if (!started) {
                        const playButton = env.doc.querySelector(SPOTIFY.trackPagePlay);
                        if (playButton) playButton.click();
                        started = await waitFor(env, isPlaying, 8000);
                        if (destroyed) return fail('destroyed');
                    }
                    if (!started) return fail('load_timeout');
                    loaded = { id: sourceId, title, el: media.current() };
                }
                const paused = await setPlaying(false);
                if (!paused.ok) return paused;
                if (destroyed) return fail('destroyed');
                const el = bind();
                if (el) el.currentTime = 0;
                return { ok: true };
            },
            play: () => setPlaying(true),
            pause: () => setPlaying(false),
            async seek(ms) {
                if (destroyed) return fail('destroyed');
                if (!Number.isFinite(ms) || ms < 0) return fail('invalid_position');
                const el = bind();
                if (!el) return fail('player_unavailable');
                el.currentTime = ms / 1000;
                return { ok: true };
            },
            getState,
            onEvent: cb => {
                bind();
                return emitter.on(cb);
            },
            setAutoAdvance(allowed) {
                allowAutoAdvance = Boolean(allowed);
                if (allowAutoAdvance) {
                    holdAfterEnd = false;
                } else {
                    // A track that already ended must not let Spotify's next one
                    // through; one still playing keeps playing.
                    const el = media.current();
                    if (el && el.ended) holdAfterEnd = true;
                }
                return { ok: true };
            },
            destroy() {
                destroyed = true;
                cancelPendingPlay();
                unbindAll();
                media.restore();
                emitter.clear();
            }
        };
    }

    function createMusicPlayerAdapter(env) {
        const source = detectMusicSource(env.win.location && env.win.location.hostname);
        if (source === 'apple') return createAppleMusicAdapter(env);
        if (source === 'spotify') return createSpotifyAdapter(env);
        return null;
    }

    // MAIN world <-> content script bridge over window.postMessage.
    // Commands: { [BRIDGE_TAG]: 'command', id, command, args }
    // Replies:  { [BRIDGE_TAG]: 'reply', id, result }
    // Events:   { [BRIDGE_TAG]: 'event', event }
    const COMMANDS = new Set(['load', 'play', 'pause', 'seek', 'getState', 'setAutoAdvance', 'search', 'nowPlaying', 'catalog']);

    function installMusicPlayerBridge(win, env = defaultEnv(win)) {
        if (win.__koalaMusicPlayerBridge) return win.__koalaMusicPlayerBridge;
        const adapter = createMusicPlayerAdapter(env);
        if (!adapter) return null;
        const origin = win.location.origin;
        const post = message => win.postMessage({ [BRIDGE_TAG]: message.kind, ...message.body }, origin);
        let removed = false;
        const stopEvents = adapter.onEvent(event => { if (!removed) post({ kind: 'event', body: { event } }); });
        // Commands run one at a time, in arrival order, so a later load can
        // never interleave with an earlier one on the same player.
        let chain = Promise.resolve();
        const run = async data => {
            if (removed) return;
            let result;
            try {
                const args = Array.isArray(data.args) ? data.args : [];
                result = typeof adapter[data.command] === 'function'
                    ? await adapter[data.command](...args)
                    : fail('unsupported');
            } catch (err) {
                result = fail(`error:${err && err.message ? err.message : 'unknown'}`);
            }
            if (removed) return;
            post({ kind: 'reply', body: { id: data.id, result: result === undefined ? { ok: true } : result } });
        };
        const onMessage = message => {
            if (removed || message.source !== win || message.origin !== origin) return;
            const data = message.data;
            if (!data || data[BRIDGE_TAG] !== 'command' || !COMMANDS.has(data.command)) return;
            chain = chain.then(() => run(data));
        };
        win.addEventListener('message', onMessage);
        const bridge = {
            adapter,
            remove() {
                removed = true;
                win.removeEventListener('message', onMessage);
                stopEvents();
                adapter.destroy();
                delete win.__koalaMusicPlayerBridge;
            }
        };
        win.__koalaMusicPlayerBridge = bridge;
        return bridge;
    }

    root.koalaMusicPlayers = {
        BRIDGE_TAG,
        detectMusicSource,
        createAppleMusicAdapter,
        createSpotifyAdapter,
        createMusicPlayerAdapter,
        installMusicPlayerBridge,
        defaultEnv
    };
})(globalThis);
