import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(extensionDir, 'music-players.js'), 'utf8');

function loadModule() {
    const sandbox = {};
    vm.runInNewContext(source, { globalThis: sandbox });
    return sandbox.koalaMusicPlayers;
}

class FakeTarget {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, cb) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(cb);
    }
    removeEventListener(type, cb) { this.listeners.get(type)?.delete(cb); }
    dispatch(type, event = {}) {
        for (const cb of Array.from(this.listeners.get(type) || [])) cb({ type, ...event });
    }
}

class FakeMedia extends FakeTarget {
    constructor(durationSec) {
        super();
        this.duration = durationSec;
        this.currentTime = 0;
        this.paused = true;
        this.ended = false;
    }
    play() { this.paused = false; this.dispatch('play'); return Promise.resolve(); }
    pause() { this.paused = true; this.dispatch('pause'); }
}

function makeEnv({ hostname, selectors = {}, media = [] }) {
    let clock = 1000;
    const win = new FakeTarget();
    win.location = { hostname, pathname: '/', origin: `https://${hostname}` };
    // A fresh class per page, as each page has its own prototype to wrap.
    win.HTMLMediaElement = class PageMedia extends FakeMedia {};
    win.history = {
        pushState: (_s, _t, url) => { win.location.pathname = url; },
        replaceState: (_s, _t, url) => { win.location.pathname = url; }
    };
    win.PopStateEvent = class { constructor(type) { this.type = type; } };
    win.dispatchEvent = event => win.dispatch(event.type, event);
    win.postMessage = message => { win.posted.push(message); };
    win.posted = [];
    const doc = {
        querySelector: sel => {
            const value = selectors[sel];
            return typeof value === 'function' ? value() : value || null;
        },
        querySelectorAll: () => media
    };
    win.document = doc;
    const env = {
        win,
        doc,
        now: () => clock,
        sleep: ms => { clock += ms; return Promise.resolve(); }
    };
    return env;
}

function button(attrs = {}, onClick = () => {}) {
    return {
        clicks: 0,
        getAttribute: name => attrs[name] ?? null,
        setAttribute: (name, value) => { attrs[name] = value; },
        click() { this.clicks++; onClick(attrs); }
    };
}

describe('detectMusicSource', () => {
    it('recognises the two web players only', () => {
        const m = loadModule();
        expect(m.detectMusicSource('music.apple.com')).toBe('apple');
        expect(m.detectMusicSource('beta.music.apple.com')).toBe('apple');
        expect(m.detectMusicSource('open.spotify.com')).toBe('spotify');
        expect(m.detectMusicSource('evilopen.spotify.com.example')).toBe(null);
        expect(m.detectMusicSource('www.apple.com')).toBe(null);
    });
});

function makeMusicKit() {
    const kit = new FakeTarget();
    Object.assign(kit, {
        playbackState: 0,
        currentPlaybackTime: 0,
        currentPlaybackDuration: 0,
        nowPlayingItem: null,
        shuffleMode: 1,
        repeatMode: 2,
        autoplayEnabled: true,
        calls: [],
        queue: { items: [], position: -1 },
        async setQueue(opts) {
            kit.calls.push(['setQueue', opts]);
            // Like MusicKit: the track waits in the queue, nothing is "now playing" yet.
            kit.queue = { items: [{ id: opts.song, playbackDuration: 370000 }], position: -1 };
            kit.nowPlayingItem = null;
            kit.playbackState = 4;
        },
        async play() {
            kit.calls.push(['play']);
            kit.queue.position = 0;
            kit.nowPlayingItem = kit.queue.items[0] || null;
            kit.playbackState = 2;
            kit.dispatch('playbackStateDidChange', { state: 2 });
        },
        async pause() { kit.calls.push(['pause']); kit.playbackState = 3; kit.dispatch('playbackStateDidChange', { state: 3 }); },
        async seekToTime(sec) { kit.calls.push(['seekToTime', sec]); kit.currentPlaybackTime = sec; }
    });
    return kit;
}

describe('Apple Music adapter', () => {
    it('loads one quiet track and drives play, pause and seek through MusicKit', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);

        expect(adapter.isReady()).toBe(true);
        expect(await adapter.load('617154366')).toEqual({ ok: true });
        expect(kit.calls[0]).toEqual(['setQueue', { song: '617154366', startPlaying: false }]);
        expect(kit.shuffleMode).toBe(0);
        expect(kit.repeatMode).toBe(0);
        expect(kit.autoplayEnabled).toBe(false);

        await adapter.play();
        await adapter.seek(123456);
        expect(kit.calls).toContainEqual(['seekToTime', 123.456]);
        const state = adapter.getState();
        expect(state).toMatchObject({ source: 'apple', sourceId: '617154366', positionMs: 123456, durationMs: 370000, playing: true });
        await adapter.pause();
        expect(adapter.getState().playing).toBe(false);
    });

    it('prefers the media element position and reports the end once per track', async () => {
        const m = loadModule();
        const el = new FakeMedia(370);
        el.currentTime = 12.3456;
        const env = makeEnv({ hostname: 'music.apple.com', media: [el] });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);
        await adapter.load('1');
        // load() leaves the track paused at 0, even if the element kept a position.
        expect(adapter.getState()).toMatchObject({ positionMs: 0, playing: false });
        el.currentTime = 12.3456;
        expect(adapter.getState().positionMs).toBe(12346);

        await adapter.play();
        const events = [];
        adapter.onEvent(e => events.push([e.type, e.sourceId]));
        // MusicKit clears nowPlayingItem first, then reports ended (5) and completed (10).
        const item = kit.nowPlayingItem;
        kit.nowPlayingItem = null;
        kit.dispatch('playbackStateDidChange', { state: 5, nowPlayingItem: item });
        kit.dispatch('playbackStateDidChange', { state: 10 });
        expect(events).toEqual([['ended', '1']]);
        expect(adapter.getState().sourceId).toBe('1');
    });

    it('reports the old track once when an ended listener loads the next one', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);
        await adapter.load('1');
        await adapter.play();
        const events = [];
        const loads = [];
        adapter.onEvent(e => {
            events.push([e.type, e.sourceId]);
            if (e.type === 'ended') loads.push(adapter.load('2'));
        });
        const item = kit.nowPlayingItem;
        kit.nowPlayingItem = null;
        kit.dispatch('playbackStateDidChange', { state: 5, nowPlayingItem: item });
        kit.dispatch('playbackStateDidChange', { state: 10 });
        await Promise.all(loads);
        expect(events.filter(e => e[0] === 'ended')).toEqual([['ended', '1']]);
        // Loading and playing the same track again is a new cycle.
        await adapter.play();
        kit.nowPlayingItem = null;
        kit.dispatch('playbackStateDidChange', { state: 5, nowPlayingItem: { id: '2' } });
        expect(events.filter(e => e[0] === 'ended')).toEqual([['ended', '1'], ['ended', '2']]);
    });

    it('fails the load when the position cannot be reset to 0', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        delete kit.seekToTime;
        kit.currentPlaybackTime = 30;
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);
        expect(await adapter.load('1')).toEqual({ ok: false, reason: 'position_reset_failed' });
    });

    it('reports whether MusicKit accepted the autoplay setting', () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const noKit = m.createAppleMusicAdapter(env);
        expect(noKit.setAutoAdvance(true)).toEqual({ ok: false, reason: 'player_unavailable' });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);
        expect(adapter.setAutoAdvance(true)).toEqual({ ok: true });
        expect(kit.autoplayEnabled).toBe(true);
        Object.defineProperty(kit, 'autoplayEnabled', { get: () => false, set: () => {}, configurable: true });
        expect(adapter.setAutoAdvance(true)).toEqual({ ok: false, reason: 'not_applied' });
        delete kit.autoplayEnabled;
        expect(adapter.setAutoAdvance(true)).toEqual({ ok: false, reason: 'unsupported' });
    });

    it('keeps an allowed auto-advance across later loads', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);
        expect(adapter.setAutoAdvance(true)).toEqual({ ok: true });
        expect(await adapter.load('617154366')).toEqual({ ok: true });
        expect(kit.autoplayEnabled).toBe(true);
        expect(kit.shuffleMode).toBe(0);
    });

    it('rejects bad input and reports a missing player', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const adapter = m.createAppleMusicAdapter(env);
        expect(adapter.isReady()).toBe(false);
        expect(await adapter.load('bad id!')).toEqual({ ok: false, reason: 'invalid_source_id' });
        expect(await adapter.load('1')).toEqual({ ok: false, reason: 'player_unavailable' });
        expect(await adapter.seek(-1)).toEqual({ ok: false, reason: 'invalid_position' });
    });
});

function makeSpotify({ autoplayOnRoute = true } = {}) {
    const state = { nowPlaying: null };
    const titles = { abc: 'Get Lucky', other: 'Other Song' };
    const selectors = {};
    const media = [];
    // The DRM element is detached; only the short canvas loop sits in the DOM.
    const env = makeEnv({ hostname: 'open.spotify.com', selectors, media });
    const el = new env.win.HTMLMediaElement(369.674);
    el.mediaKeys = {};
    const canvas = new env.win.HTMLMediaElement(7.4);
    canvas.loop = true;
    media.push(canvas);
    env.win.navigator = { mediaSession: { get metadata() {
        return state.nowPlaying ? { title: titles[state.nowPlaying] || state.nowPlaying } : null;
    } } };
    const startRoutedTrack = () => {
        state.nowPlaying = env.win.location.pathname.split('/').pop();
        el.currentTime = 0;
        el.play();
    };
    env.win.addEventListener('popstate', () => { if (autoplayOnRoute) startRoutedTrack(); });
    // The site button drives whichever element Spotify uses right now.
    const ctl = { el };
    const playPause = button({}, () => { if (ctl.el.paused) ctl.el.play(); else ctl.el.pause(); });
    const shuffle = button({ 'aria-checked': 'true' }, attrs => { attrs['aria-checked'] = 'false'; });
    let repeatStep = 1;
    const repeat = button({ 'aria-checked': 'true' }, attrs => {
        repeatStep = (repeatStep + 1) % 3;
        attrs['aria-checked'] = repeatStep === 0 ? 'false' : 'true';
    });
    const trackPagePlay = button({}, startRoutedTrack);
    const onTrackPage = () => env.win.location.pathname.startsWith('/track/');
    Object.assign(selectors, {
        '[data-testid="control-button-playpause"]': playPause,
        '[data-testid="control-button-shuffle"]': shuffle,
        '[data-testid="control-button-repeat"]': repeat,
        '[data-testid="action-bar-row"] [data-testid="play-button"]': () => onTrackPage() ? trackPagePlay : null,
        '[data-testid="entityTitle"]': () => onTrackPage()
            ? { textContent: titles[env.win.location.pathname.split('/').pop()] || 'Unknown' }
            : null
    });
    return { env, el, ctl, canvas, state, titles, playPause, shuffle, repeat, trackPagePlay };
}

describe('Spotify adapter', () => {
    it('routes to the track page in place, starts it, then leaves it paused at 0', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const popstates = [];
        s.env.win.addEventListener('popstate', e => popstates.push(e));
        const adapter = m.createSpotifyAdapter(s.env);

        expect(await adapter.load('abc')).toEqual({ ok: true });
        expect(s.env.win.location.pathname).toBe('/track/abc');
        expect(popstates).toHaveLength(1);
        expect(s.trackPagePlay.clicks).toBe(0);
        expect(s.shuffle.getAttribute('aria-checked')).toBe('false');
        expect(s.repeat.getAttribute('aria-checked')).toBe('false');
        expect(adapter.getState()).toMatchObject({
            source: 'spotify', sourceId: 'abc', positionMs: 0, durationMs: 369674, playing: false
        });
    });

    it('clicks the track page play button when routing does not start the track', async () => {
        const m = loadModule();
        const s = makeSpotify({ autoplayOnRoute: false });
        const adapter = m.createSpotifyAdapter(s.env);
        expect(await adapter.load('abc')).toEqual({ ok: true });
        expect(s.trackPagePlay.clicks).toBe(1);
        expect(adapter.getState().sourceId).toBe('abc');
    });

    it('falls back to the media element when the site button is swallowed', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        s.playPause.clicks = 0;
        s.playPause.click = function() { this.clicks++; };
        expect(await adapter.play()).toEqual({ ok: true });
        expect(s.playPause.clicks).toBe(2);
        expect(s.el.paused).toBe(false);
    });

    it('follows the newest DRM element when the site switches elements', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        const next = new s.env.win.HTMLMediaElement(192.8);
        next.mediaKeys = {};
        await next.play();
        expect(adapter.getState().durationMs).toBe(192800);
        next.pause();
        expect(adapter.getState().durationMs).toBe(192800);
    });

    it('waits for the new track page instead of reading the old heading', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        // The heading lags one poll behind the route, like React rendering.
        const headingSel = '[data-testid="entityTitle"]';
        const real = s.env.doc.querySelector;
        let stale = 2;
        s.env.doc.querySelector = sel => {
            if (sel === headingSel && stale > 0) { stale--; return { textContent: 'Get Lucky' }; }
            return real(sel);
        };
        expect(await adapter.load('other')).toEqual({ ok: true });
        expect(adapter.getState().sourceId).toBe('other');
        expect(s.trackPagePlay.clicks).toBe(0);
    });

    it('holds autoplay that starts on a new element without any adapter call', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        await adapter.play();
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        const next = new s.env.win.HTMLMediaElement(200);
        next.mediaKeys = {};
        s.state.nowPlaying = 'other';
        s.ctl.el = next;
        next.play();
        expect(next.paused).toBe(true);
    });

    it('stops the current track before routing, so a same-titled track cannot pass as loaded', async () => {
        const m = loadModule();
        const s = makeSpotify({ autoplayOnRoute: false });
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        await adapter.play();
        // 'twin' has the same title as the playing track.
        s.titles.twin = 'Get Lucky';
        s.trackPagePlay.clicks = 0;
        const result = await adapter.load('twin');
        expect(result).toEqual({ ok: true });
        // Without the pause first, the old track would have satisfied the check and no click happened.
        expect(s.trackPagePlay.clicks).toBe(1);
    });

    it('stops pending work once destroyed', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        const sleep = s.env.sleep;
        let calls = 0;
        s.env.sleep = ms => { if (++calls === 1) adapter.destroy(); return sleep(ms); };
        s.env.doc.querySelector = (orig => sel => sel === '[data-testid="entityTitle"]' ? null : orig(sel))(s.env.doc.querySelector);
        expect(await adapter.load('abc')).toEqual({ ok: false, reason: 'destroyed' });
        expect(await adapter.play()).toEqual({ ok: false, reason: 'destroyed' });
    });

    it('neither routes nor rewinds once destroyed during a pause', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        await adapter.play();
        s.el.currentTime = 42;
        // Destroyed after the pause before routing succeeded, before load() resumes.
        const click = s.playPause.click;
        s.playPause.click = () => { click.call(s.playPause); Promise.resolve().then(() => {}).then(() => adapter.destroy()); };
        expect(await adapter.load('other')).toEqual({ ok: false, reason: 'destroyed' });
        expect(s.env.win.location.pathname).toBe('/track/abc');
        expect(s.el.currentTime).toBe(42);
    });

    it('does not claim a track it did not load', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        s.state.nowPlaying = 'other';
        expect(adapter.getState().sourceId).toBe(null);
    });

    it('plays, pauses with the site button and seeks on the media element', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        expect(await adapter.play()).toEqual({ ok: true });
        expect(adapter.getState().playing).toBe(true);
        expect(await adapter.play()).toEqual({ ok: true });
        await adapter.seek(200500);
        expect(s.el.currentTime).toBe(200.5);
        expect(await adapter.pause()).toEqual({ ok: true });
        expect(s.el.paused).toBe(true);
    });

    it('reports the end and stops the site from starting its own next track', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        const events = [];
        adapter.onEvent(e => events.push([e.type, e.sourceId]));
        await adapter.play();
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        expect(events.at(-1)).toEqual(['ended', 'abc']);

        // Spotify autoplay: the next track starts before the title changes.
        s.el.ended = false;
        s.el.play();
        expect(s.el.paused).toBe(true);
        s.state.nowPlaying = 'other';
        s.el.play();
        expect(s.el.paused).toBe(true);

        // Our own command releases the hold.
        expect(await adapter.play()).toEqual({ ok: true });
        expect(s.el.paused).toBe(false);
    });

    it('keeps the autoplay hold through a pause and arms it when auto-advance is turned off late', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        await adapter.play();
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        expect(await adapter.pause()).toEqual({ ok: true });
        s.el.ended = false;
        s.el.play();
        expect(s.el.paused).toBe(true);

        const late = makeSpotify();
        const second = m.createSpotifyAdapter(late.env);
        await second.load('abc');
        second.setAutoAdvance(true);
        await second.play();
        late.el.ended = true;
        late.el.paused = true;
        late.el.dispatch('ended');
        second.setAutoAdvance(false);
        late.el.ended = false;
        late.el.play();
        expect(late.el.paused).toBe(true);
    });

    it('does not wait on a native play that never settles, and cancels it on timeout', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        s.playPause.click = () => {};
        let pauses = 0;
        const nativePause = s.el.pause.bind(s.el);
        s.el.pause = () => { pauses++; nativePause(); };
        // Like a buffering element: no longer paused, but play() never settles.
        s.el.play = function() { this.paused = false; return new Promise(() => {}); };
        expect(await adapter.play()).toEqual({ ok: false, reason: 'play_timeout' });
        expect(pauses).toBe(1);
        expect(s.el.paused).toBe(true);
    });

    it('counts a fallback play only once it settled, and cancels it on teardown', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        s.playPause.click = () => {};
        let resolvePlay;
        s.el.play = function() {
            this.paused = false;
            return new Promise(resolve => { resolvePlay = resolve; });
        };
        const sleep = s.env.sleep;
        let polls = 0;
        // Settle the play only after a few polls of the fallback attempt.
        s.env.sleep = ms => {
            if (resolvePlay) {
                polls++;
                if (polls === 3) resolvePlay();
            }
            return sleep(ms);
        };
        expect(await adapter.play()).toEqual({ ok: true });
        expect(polls).toBeGreaterThanOrEqual(3);

        const t = makeSpotify();
        const second = m.createSpotifyAdapter(t.env);
        await second.load('abc');
        t.playPause.click = () => {};
        let pauses = 0;
        const nativePause = t.el.pause.bind(t.el);
        t.el.pause = () => { pauses++; nativePause(); };
        let started = false;
        t.el.play = function() { started = true; this.paused = false; return new Promise(() => {}); };
        const tSleep = t.env.sleep;
        t.env.sleep = ms => {
            if (started) second.destroy();
            return tSleep(ms);
        };
        expect(await second.play()).toEqual({ ok: false, reason: 'destroyed' });
        expect(pauses).toBe(1);
    });

    it('reloads a same-titled track that is playing on another element', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        const popstates = [];
        s.env.win.addEventListener('popstate', e => popstates.push(e));
        // The user starts another recording of "Get Lucky" by hand.
        const other = new s.env.win.HTMLMediaElement(250);
        other.mediaKeys = {};
        s.ctl.el = other;
        s.env.win.location.pathname = '/album/x';
        other.play();
        const routed = adapter.load('abc');
        expect(await routed).toEqual({ ok: true });
        expect(popstates).toHaveLength(1);
    });

    it('keeps the identity of a track loaded from an ended listener', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        await adapter.play();
        let reload = null;
        adapter.setAutoAdvance(true);
        adapter.onEvent(e => { if (e.type === 'ended' && !reload) reload = adapter.load('abc'); });
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        s.el.ended = false;
        expect(await reload).toEqual({ ok: true });
        expect(adapter.getState().sourceId).toBe('abc');
    });

    it('keeps the player listeners when the canvas video fails to play', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        const events = [];
        adapter.onEvent(e => events.push(e.type));
        await adapter.play();
        s.canvas.play = function() {
            return s.env.win.HTMLMediaElement.prototype.play.call(this).then(() => Promise.reject(new Error('not supported')));
        };
        s.canvas.dispatch = () => {};
        await s.canvas.play().catch(() => {});
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        expect(events).toContain('ended');
    });

    it('keeps the player listeners after many failed plays on other elements', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        const events = [];
        adapter.onEvent(e => events.push(e.type));
        await adapter.play();
        const play = s.env.win.HTMLMediaElement.prototype.play;
        for (let i = 0; i < 8; i++) {
            const aux = new s.env.win.HTMLMediaElement(7);
            aux.dispatch = () => {};
            await play.call(aux).then(() => Promise.reject(new Error('not supported'))).catch(() => {});
        }
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        expect(events).toContain('ended');
        expect(adapter.getState().durationMs).toBe(369674);
    });

    it('does not report a same-titled next recording as the loaded track', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        adapter.setAutoAdvance(true);
        const events = [];
        adapter.onEvent(e => events.push([e.type, e.sourceId]));
        await adapter.play();
        s.el.ended = true;
        s.el.paused = true;
        s.el.dispatch('ended');
        expect(events.at(-1)).toEqual(['ended', 'abc']);
        // Another recording with the very same title follows.
        s.el.ended = false;
        s.el.play();
        expect(adapter.getState().sourceId).toBe(null);
        s.el.ended = true;
        s.el.dispatch('ended');
        expect(events.at(-1)).toEqual(['ended', null]);
    });

    it('lets the site continue when auto-advance is allowed', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        await adapter.load('abc');
        adapter.setAutoAdvance(true);
        await adapter.play();
        s.el.dispatch('ended');
        s.state.nowPlaying = 'other';
        s.el.play();
        expect(s.el.paused).toBe(false);
    });

    it('validates ids and fails when the track page never shows', async () => {
        const m = loadModule();
        const s = makeSpotify();
        const adapter = m.createSpotifyAdapter(s.env);
        expect(await adapter.load('spotify:track:x')).toEqual({ ok: false, reason: 'invalid_source_id' });
        s.env.doc.querySelector = () => null;
        expect(await adapter.load('abc')).toEqual({ ok: false, reason: 'track_page_timeout' });
    });
});

describe('installMusicPlayerBridge', () => {
    it('answers same-window commands and forwards events', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const bridge = m.installMusicPlayerBridge(env.win, env);
        expect(m.installMusicPlayerBridge(env.win, env)).toBe(bridge);

        const send = (data, extra = {}) => env.win.dispatch('message', {
            source: env.win, origin: 'https://music.apple.com', data, ...extra
        });
        send({ __koalaMusic: 'command', id: 'a', command: 'load', args: ['42'] });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(env.win.posted).toContainEqual({ __koalaMusic: 'reply', id: 'a', result: { ok: true } });

        send({ __koalaMusic: 'command', id: 'b', command: 'destroy' });
        send({ __koalaMusic: 'command', id: 'c', command: 'play' }, { origin: 'https://evil.example' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(env.win.posted.some(p => p.id === 'b' || p.id === 'c')).toBe(false);

        await bridge.adapter.play();
        expect(env.win.posted.some(p => p.__koalaMusic === 'event' && p.event.type === 'state' && p.event.playing)).toBe(true);

        bridge.remove();
        expect(env.win.__koalaMusicPlayerBridge).toBeUndefined();
    });

    it('runs commands one at a time and stays silent after removal', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        env.win.MusicKit = { getInstance: () => kit };
        const bridge = m.installMusicPlayerBridge(env.win, env);
        const order = [];
        const realSetQueue = kit.setQueue;
        kit.setQueue = async opts => { order.push(`start ${opts.song}`); await Promise.resolve(); await realSetQueue(opts); order.push(`end ${opts.song}`); };
        const send = (id, song) => env.win.dispatch('message', {
            source: env.win, origin: 'https://music.apple.com', data: { __koalaMusic: 'command', id, command: 'load', args: [song] }
        });
        send('a', '1');
        send('b', '2');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
        env.win.posted.length = 0;
        send('c', '3');
        bridge.remove();
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(env.win.posted).toEqual([]);
    });

    it('does nothing outside the music players', () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'www.youtube.com' });
        expect(m.installMusicPlayerBridge(env.win, env)).toBe(null);
    });
});

describe('track lookup helpers', () => {
    function textNode(text) {
        return { childElementCount: 0, textContent: text };
    }

    function spotifyRow(id, title, artists, clock) {
        const link = { textContent: title, getAttribute: () => `/intl-de/track/${id}` };
        const artistLinks = artists.map(name => ({ textContent: name }));
        return {
            querySelector: sel => (sel.includes('/track/') ? link : null),
            querySelectorAll: sel => (sel.includes('/artist/') ? artistLinks : [textNode(title), textNode(clock)])
        };
    }

    it('reads Spotify search rows after routing to the search page', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'open.spotify.com' });
        let rows = [];
        env.win.addEventListener('popstate', () => {
            rows = [spotifyRow('id1', 'Midnight City', ['M83'], '4:03'), spotifyRow('id2', 'Kids', ['MGMT', 'X'], '5:02')];
        });
        env.doc.querySelector = sel => (sel.includes('tracklist-row') && rows.length
            ? { getAttribute: () => `/track/${rows[0] ? 'id1' : ''}` }
            : null);
        env.doc.querySelectorAll = sel => (sel.includes('tracklist-row') ? rows : []);
        const adapter = m.createSpotifyAdapter(env);
        const result = await adapter.search('  Midnight   City M83 ');
        expect(env.win.location.pathname).toBe('/search/Midnight%20City%20M83/tracks');
        expect(result.ok).toBe(true);
        expect(result.tracks).toEqual([
            { sourceId: 'id1', title: 'Midnight City', artist: 'M83', durationMs: 243000 },
            { sourceId: 'id2', title: 'Kids', artist: 'MGMT, X', durationMs: 302000 }
        ]);
        expect(await adapter.search('   ')).toEqual({ ok: false, reason: 'invalid_query' });
    });

    it('names the Spotify track playing now, with the bar duration before the DRM element is known', () => {
        const m = loadModule();
        const s = makeSpotify();
        s.state.nowPlaying = 'abc';
        s.env.win.location.pathname = '/track/abc';
        s.env.win.document.querySelector = sel => (sel === '[data-testid="playback-duration"]'
            ? { textContent: '6:10' }
            : sel === '[data-testid="entityTitle"]' ? { textContent: 'Get Lucky' } : null);
        const adapter = m.createSpotifyAdapter(s.env);
        expect(adapter.nowPlaying()).toEqual({
            ok: true,
            track: { sourceId: 'abc', title: 'Get Lucky', artist: '', durationMs: 370000 }
        });
        s.state.nowPlaying = null;
        expect(adapter.nowPlaying()).toEqual({ ok: false, reason: 'nothing_playing' });
    });

    it('searches and reads the Apple Music catalog through MusicKit', async () => {
        const m = loadModule();
        const env = makeEnv({ hostname: 'music.apple.com' });
        const kit = makeMusicKit();
        const song = (id, name) => ({ id, type: 'songs', attributes: { name, artistName: 'M83', durationInMillis: 243000 } });
        const requests = [];
        kit.api = {
            music: async (path, params) => {
                requests.push([path, params]);
                if (path.endsWith('/search')) return { data: { results: { songs: { data: [song('1', 'Midnight City'), { id: 'x', type: 'music-videos' }] } } } };
                if (path.includes('/songs/')) return { data: { data: [song('2', 'Wait')] } };
                return { data: { data: [song('3', 'Outro')], next: null } };
            }
        };
        kit.queue = { items: [{ id: '9', attributes: { name: 'Reunion', artistName: 'M83', durationInMillis: 1000, playParams: { catalogId: '9' } } }], position: 0 };
        env.win.MusicKit = { getInstance: () => kit };
        const adapter = m.createAppleMusicAdapter(env);

        expect(await adapter.search('Midnight City')).toEqual({
            ok: true, tracks: [{ sourceId: '1', title: 'Midnight City', artist: 'M83', durationMs: 243000 }]
        });
        expect(requests[0]).toEqual(['/v1/catalog/{{storefrontId}}/search', { term: 'Midnight City', types: 'songs', limit: 10 }]);
        expect((await adapter.catalog('song', '2')).tracks[0].title).toBe('Wait');
        expect((await adapter.catalog('playlist', 'pl.abc')).tracks).toHaveLength(1);
        expect(requests.at(-1)[0]).toBe('/v1/catalog/{{storefrontId}}/playlists/pl.abc/tracks');
        expect(await adapter.catalog('artist', '1')).toEqual({ ok: false, reason: 'invalid_kind' });
        expect(adapter.nowPlaying()).toEqual({ ok: true, track: { sourceId: '9', title: 'Reunion', artist: 'M83', durationMs: 1000 } });
    });
});
