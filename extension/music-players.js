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
//   destroy()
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

    // Pick the page's main media element: the longest playable one in the DOM,
    // or the last one the page called play() on (Spotify may keep it detached).
    function createMediaTracker(env) {
        const proto = env.win.HTMLMediaElement && env.win.HTMLMediaElement.prototype;
        let lastPlayed = null;
        let originalPlay = null;
        if (proto && typeof proto.play === 'function' && !proto.play.__koalaMusicWrapped) {
            originalPlay = proto.play;
            const wrapped = function(...args) {
                lastPlayed = this;
                return originalPlay.apply(this, args);
            };
            wrapped.__koalaMusicWrapped = true;
            proto.play = wrapped;
        }
        return {
            current() {
                const inDom = Array.from(env.doc.querySelectorAll('video, audio'))
                    .filter(el => Number.isFinite(el.duration) && el.duration > 0)
                    .sort((a, b) => b.duration - a.duration)[0];
                return inDom || lastPlayed;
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
        let endedFor = null;
        let detach = () => {};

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
                    if (endedFor !== snapshot.sourceId) {
                        endedFor = snapshot.sourceId;
                        emitter.emit({ type: 'ended', ...snapshot });
                    }
                    return;
                }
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
            const item = kit && kit.nowPlayingItem;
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

        function quietQueue(kit) {
            // One-track queue, no shuffle or repeat: the room queue decides what's next.
            try { kit.shuffleMode = 0; } catch (_e) { /* read-only in some builds */ }
            try { kit.repeatMode = 0; } catch (_e) { /* read-only in some builds */ }
            if ('autoplayEnabled' in kit) {
                try { kit.autoplayEnabled = false; } catch (_e) { /* not supported */ }
            }
        }

        return {
            source: 'apple',
            isReady: () => Boolean(instance()),
            async load(sourceId) {
                if (!SOURCE_ID_RE.test(String(sourceId || ''))) return fail('invalid_source_id');
                const kit = instance();
                if (!kit || typeof kit.setQueue !== 'function') return fail('player_unavailable');
                try {
                    endedFor = null;
                    quietQueue(kit);
                    await kit.setQueue({ song: String(sourceId), startPlaying: false });
                    if (kit.playbackState === MK_PLAYING && typeof kit.pause === 'function') await kit.pause();
                    const loaded = await waitFor(env, () => getState().sourceId === String(sourceId), 5000);
                    return loaded ? { ok: true } : fail('load_timeout');
                } catch (err) {
                    return fail(`load_failed:${err && err.message ? err.message : 'unknown'}`);
                }
            },
            async play() {
                const kit = instance();
                if (!kit || typeof kit.play !== 'function') return fail('player_unavailable');
                await kit.play();
                return { ok: true };
            },
            async pause() {
                const kit = instance();
                if (!kit || typeof kit.pause !== 'function') return fail('player_unavailable');
                await kit.pause();
                return { ok: true };
            },
            async seek(ms) {
                const kit = instance();
                if (!Number.isFinite(ms) || ms < 0) return fail('invalid_position');
                if (!kit || typeof kit.seekToTime !== 'function') return fail('player_unavailable');
                await kit.seekToTime(ms / 1000);
                return { ok: true };
            },
            getState,
            onEvent: cb => emitter.on(cb),
            setAutoAdvance(allowed) {
                const kit = instance();
                if (kit && 'autoplayEnabled' in kit) {
                    try { kit.autoplayEnabled = Boolean(allowed); } catch (_e) { /* not supported */ }
                }
            },
            destroy() {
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
        nowPlayingTrack: '[data-testid="now-playing-widget"] a[href*="/track/"], [data-testid="context-item-link"][href*="/track/"]',
        trackPagePlay: '[data-testid="action-bar-row"] [data-testid="play-button"]'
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
        const media = createMediaTracker(env);
        let allowAutoAdvance = false;
        let blockNextAfter = null;
        let endedFor = null;
        let boundEl = null;
        let unbind = () => {};

        function nowPlayingId() {
            const link = env.doc.querySelector(SPOTIFY.nowPlayingTrack);
            return link ? spotifyTrackId(link.getAttribute('href')) : null;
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
            const el = media.current();
            if (!el || el === boundEl) return el;
            unbind();
            boundEl = el;
            const onState = () => {
                const snapshot = getState();
                // The site's own autoplay started another track after ours ended.
                if (blockNextAfter && snapshot.playing && snapshot.sourceId !== blockNextAfter) {
                    blockNextAfter = null;
                    el.pause();
                    return;
                }
                emitter.emit({ type: 'state', ...snapshot });
            };
            const onEnded = () => {
                const snapshot = getState();
                if (!allowAutoAdvance) blockNextAfter = snapshot.sourceId || '__unknown__';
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
            unbind = () => {
                el.removeEventListener('play', onState);
                el.removeEventListener('playing', onState);
                el.removeEventListener('pause', onState);
                el.removeEventListener('seeked', onState);
                el.removeEventListener('ended', onEnded);
                boundEl = null;
            };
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

        async function setPlaying(wanted) {
            const el = bind();
            if (el && !el.paused === wanted) return { ok: true };
            const button = env.doc.querySelector(SPOTIFY.playPause);
            if (button) {
                button.click();
            } else if (el) {
                if (wanted) await el.play(); else el.pause();
            } else {
                return fail('player_unavailable');
            }
            const done = await waitFor(env, () => {
                const current = bind();
                return current && !current.paused === wanted;
            }, 3000);
            return done ? { ok: true } : fail(wanted ? 'play_timeout' : 'pause_timeout');
        }

        function openTrackPage(sourceId) {
            const path = `/track/${sourceId}`;
            if (env.win.location.pathname === path) return;
            // Spotify is a single-page app: route in place so this script survives.
            env.win.history.pushState({}, '', path);
            env.win.dispatchEvent(new env.win.PopStateEvent('popstate', { state: {} }));
        }

        return {
            source: 'spotify',
            isReady: () => Boolean(env.doc.querySelector(SPOTIFY.playPause)),
            async load(sourceId) {
                if (!/^[A-Za-z0-9]{1,64}$/.test(String(sourceId || ''))) return fail('invalid_source_id');
                quietPlayer();
                blockNextAfter = null;
                endedFor = null;
                if (nowPlayingId() !== sourceId) {
                    openTrackPage(sourceId);
                    const playButton = await waitFor(env, () => {
                        const button = env.doc.querySelector(SPOTIFY.trackPagePlay);
                        return button && spotifyTrackId(env.win.location.pathname) === sourceId ? button : null;
                    }, 8000);
                    if (!playButton) return fail('track_page_timeout');
                    playButton.click();
                    const started = await waitFor(env, () => nowPlayingId() === sourceId && bind(), 8000);
                    if (!started) return fail('load_timeout');
                }
                const paused = await setPlaying(false);
                if (!paused.ok) return paused;
                const el = bind();
                if (el) el.currentTime = 0;
                return { ok: true };
            },
            play: () => setPlaying(true),
            pause: () => setPlaying(false),
            async seek(ms) {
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
                if (allowAutoAdvance) blockNextAfter = null;
            },
            destroy() {
                unbind();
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
    const COMMANDS = new Set(['load', 'play', 'pause', 'seek', 'getState', 'setAutoAdvance']);

    function installMusicPlayerBridge(win, env = defaultEnv(win)) {
        if (win.__koalaMusicPlayerBridge) return win.__koalaMusicPlayerBridge;
        const adapter = createMusicPlayerAdapter(env);
        if (!adapter) return null;
        const origin = win.location.origin;
        const post = message => win.postMessage({ [BRIDGE_TAG]: message.kind, ...message.body }, origin);
        const stopEvents = adapter.onEvent(event => post({ kind: 'event', body: { event } }));
        const onMessage = async message => {
            if (message.source !== win || message.origin !== origin) return;
            const data = message.data;
            if (!data || data[BRIDGE_TAG] !== 'command' || !COMMANDS.has(data.command)) return;
            let result;
            try {
                const args = Array.isArray(data.args) ? data.args : [];
                result = await adapter[data.command](...args);
            } catch (err) {
                result = fail(`error:${err && err.message ? err.message : 'unknown'}`);
            }
            post({ kind: 'reply', body: { id: data.id, result: result === undefined ? { ok: true } : result } });
        };
        win.addEventListener('message', onMessage);
        const bridge = {
            adapter,
            remove() {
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
