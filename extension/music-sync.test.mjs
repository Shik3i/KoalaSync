/* global structuredClone, setImmediate */
import { describe, expect, it } from 'vitest';
import { CONTROL_MODES } from '../shared/constants.js';
import { applyMusicQueueOp, musicQueueSnapshotParts } from '../server/music-queue.js';
import { applyMusicPlaybackMessage } from '../server/music-playback.js';
import { createMusicSync, MUSIC_BARRIER_TIMEOUT_MS } from './music-sync.js';
import { coreTitle, scoreCandidates } from './music-match.js';
import { parseMusicLink, parseSpotifyEmbed } from './music-links.js';

// A tiny relay and clock: the real relay modules decide, every client gets
// the result, and timers run when the test advances time.
function createWorld({ mode = CONTROL_MODES.HOST_ONLY } = {}) {
    let time = 1000;
    const timers = [];
    const clients = new Map();
    const relayRoom = { controlMode: mode, hostPeerId: 'dj', controllers: new Set(['dj']) };
    const sent = [];

    function deliver(event, message) {
        for (const client of clients.values()) {
            if (event === 'queue') client.sync.onQueue(structuredClone(message));
            else client.sync.onPlayback(structuredClone(message));
        }
    }

    function relay(senderId, event, data) {
        sent.push({ senderId, event, data });
        if (event === 'queue') {
            if (data.op === 'sync') {
                for (const part of musicQueueSnapshotParts(relayRoom.musicQueue)) clients.get(senderId).sync.onQueue(part);
                return;
            }
            const result = applyMusicQueueOp(relayRoom, data, senderId);
            if (!result.ok) {
                clients.get(senderId).sync.onQueue({ kind: 'rejected', reason: result.reason, requestId: data.requestId });
                return;
            }
            for (const [id, client] of clients) {
                const message = { ...result.change, senderId };
                if (id === senderId && data.requestId) message.requestId = data.requestId;
                client.sync.onQueue(structuredClone(message));
            }
            return;
        }
        const result = applyMusicPlaybackMessage(relayRoom, data, senderId, time);
        if (!result.ok) {
            clients.get(senderId).sync.onPlayback({ kind: 'rejected', reason: result.reason });
            return;
        }
        deliver('playback', { ...result.broadcast, senderId });
    }

    function addClient(peerId, source, catalog = {}) {
        const player = { sourceId: null, playing: false, positionMs: 0, calls: [], autoAdvance: false };
        const tab = source ? {
            source,
            async command(name, ...args) {
                player.calls.push([name, ...args]);
                switch (name) {
                case 'load': player.sourceId = args[0]; player.playing = false; player.positionMs = 0; return { ok: true };
                case 'play': player.playing = true; return { ok: true };
                case 'pause': player.playing = false; return { ok: true };
                case 'seek': player.positionMs = args[0]; return { ok: true };
                case 'getState': return { ok: true, sourceId: player.sourceId, positionMs: player.positionMs, playing: player.playing, at: time };
                case 'setAutoAdvance': player.autoAdvance = args[0]; return { ok: true };
                case 'search': return { ok: true, tracks: catalog[args[0]] || [] };
                case 'nowPlaying': return player.nowPlaying ? { ok: true, track: player.nowPlaying } : { ok: false };
                default: return { ok: false, reason: 'unsupported' };
                }
            }
        } : null;
        const notes = [];
        const sync = createMusicSync({
            send: (event, data) => relay(peerId, event, data),
            room: () => ({
                selfId: peerId,
                hostId: relayRoom.hostPeerId,
                controllers: [...relayRoom.controllers],
                everyone: relayRoom.controlMode === CONTROL_MODES.EVERYONE,
                peers: [...clients.keys()].map(id => ({ peerId: id, username: id.toUpperCase() })),
                rttMs: 0
            }),
            now: () => time,
            setTimeout(fn, ms) {
                const timer = { at: time + ms, fn };
                timers.push(timer);
                return timer;
            },
            clearTimeout(timer) {
                const index = timers.indexOf(timer);
                if (index >= 0) timers.splice(index, 1);
            },
            notify: note => notes.push(note),
            log: () => {},
            changed: () => {}
        });
        const client = { sync, player, notes, tab };
        clients.set(peerId, client);
        for (const other of clients.values()) other.sync.onPeersChanged();
        // Like PEER_STATUS 'joined': everyone already here announces again.
        for (const [id, other] of clients) if (id !== peerId) other.sync.onPeerJoined();
        if (tab) sync.setTab(tab);
        return client;
    }

    async function settle() {
        for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
    }

    async function advance(ms) {
        const end = time + ms;
        for (;;) {
            await settle();
            timers.sort((a, b) => a.at - b.at);
            const next = timers[0];
            if (!next || next.at > end) break;
            timers.shift();
            time = next.at;
            next.fn();
        }
        time = end;
        await settle();
    }

    return { addClient, advance, settle, relayRoom, sent, clients, get time() { return time; } };
}

const LUCKY_APPLE = { source: 'apple', sourceId: '617154366', title: 'Get Lucky (feat. Pharrell Williams & Nile Rodgers)', artist: 'Daft Punk', durationMs: 369600 };
const SAFE_APPLE = { source: 'apple', sourceId: '1766005776', title: 'Safe and Sound', artist: 'Capital Cities', durationMs: 192000 };
const RARE_APPLE = { source: 'apple', sourceId: '42', title: 'Apple Exclusive', artist: 'Somebody', durationMs: 180000 };
const SPOTIFY_CATALOG = {
    'get lucky daft punk': [{ sourceId: '69kOkLUCkxIZYexIgSG8rq', title: 'Get Lucky (feat. Pharrell Williams and Nile Rodgers)', artist: 'Daft Punk, Pharrell Williams', durationMs: 369000 }],
    'safe and sound capital cities': [{ sourceId: '5JVbvCHX10U2pLa5DEqGav', title: 'Safe and Sound', artist: 'Capital Cities', durationMs: 192000 }]
};

async function djAndGuest(options) {
    const world = createWorld(options);
    const dj = world.addClient('dj', 'apple');
    const guest = world.addClient('guest', 'spotify', SPOTIFY_CATALOG);
    await world.advance(1000);
    return { world, dj, guest };
}

describe('matching', () => {
    it('strips featured artists and notes from titles', () => {
        expect(coreTitle('Get Lucky (feat. Pharrell Williams & Nile Rodgers)')).toBe('get lucky');
        expect(coreTitle('Bohemian Rhapsody - Remastered 2011')).toBe('bohemian rhapsody');
        expect(coreTitle('Café del Mar')).toBe('cafe del mar');
    });

    it('scores found, unsure and missing', () => {
        const wanted = { title: 'Get Lucky', artist: 'Daft Punk', durationMs: 369000 };
        expect(scoreCandidates(wanted, [{ sourceId: 'a', title: 'Get Lucky', artist: 'Daft Punk', durationMs: 370500 }]))
            .toEqual({ status: 'found', sourceId: 'a' });
        expect(scoreCandidates(wanted, [{ sourceId: 'b', title: 'Get Lucky (Radio Edit)', artist: 'Daft Punk', durationMs: 247000 }]).status)
            .toBe('missing');
        expect(scoreCandidates(wanted, [{ sourceId: 'c', title: 'Get Lucky', artist: 'Daft Punk', durationMs: 375000 }]))
            .toEqual({ status: 'unsure', sourceId: 'c' });
        expect(scoreCandidates(wanted, [{ sourceId: 'd', title: 'Get Lucky', artist: 'Someone Else', durationMs: 369000 }]).status)
            .toBe('missing');
        // The closest of several equal titles wins.
        expect(scoreCandidates(wanted, [
            { sourceId: 'far', title: 'Get Lucky', artist: 'Daft Punk', durationMs: 378000 },
            { sourceId: 'near', title: 'Get Lucky', artist: 'Daft Punk', durationMs: 369400 }
        ]).sourceId).toBe('near');
    });
});

describe('links', () => {
    it('parses Spotify and Apple Music links', () => {
        expect(parseMusicLink('https://open.spotify.com/intl-de/track/69kOkLUCkxIZYexIgSG8rq?si=x'))
            .toEqual({ source: 'spotify', kind: 'track', id: '69kOkLUCkxIZYexIgSG8rq' });
        expect(parseMusicLink('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'))
            .toEqual({ source: 'spotify', kind: 'playlist', id: '37i9dQZF1DXcBWIGoYBM5M' });
        expect(parseMusicLink('https://music.apple.com/de/album/get-lucky/617154241?i=617154366'))
            .toEqual({ source: 'apple', kind: 'track', id: '617154366' });
        expect(parseMusicLink('https://music.apple.com/us/song/safe-and-sound/1766005776'))
            .toEqual({ source: 'apple', kind: 'track', id: '1766005776' });
        expect(parseMusicLink('https://music.apple.com/de/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb'))
            .toEqual({ source: 'apple', kind: 'playlist', id: 'pl.f4d106fed2bd41149aaacabb233eb5eb' });
        expect(parseMusicLink('https://music.apple.com/library/playlist/p.abc123'))
            .toEqual({ source: 'apple', kind: 'library-playlist', id: 'p.abc123' });
        expect(parseMusicLink('http://open.spotify.com/track/abc')).toBeNull();
        expect(parseMusicLink('https://evil.example/track/abc')).toBeNull();
        expect(parseMusicLink('not a link')).toBeNull();
    });

    it('reads tracks from a Spotify embed page', () => {
        const page = entity => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script></html>`;
        expect(parseSpotifyEmbed(page({
            type: 'track', uri: 'spotify:track:69kOkLUCkxIZYexIgSG8rq', name: 'Get Lucky',
            artists: [{ name: 'Daft Punk' }, { name: 'Pharrell Williams' }], duration: 369626
        }))).toEqual([{ source: 'spotify', sourceId: '69kOkLUCkxIZYexIgSG8rq', title: 'Get Lucky', artist: 'Daft Punk, Pharrell Williams', durationMs: 369626 }]);
        expect(parseSpotifyEmbed(page({
            type: 'playlist',
            trackList: [
                { uri: 'spotify:track:aaa', title: 'One', subtitle: 'A', duration: 1000 },
                { uri: 'spotify:episode:bbb', title: 'Podcast', subtitle: 'B', duration: 1000 },
                { uri: 'spotify:track:ccc', title: 'Gone', subtitle: 'C', duration: 1000, isPlayable: false }
            ]
        }))).toEqual([{ source: 'spotify', sourceId: 'aaa', title: 'One', artist: 'A', durationMs: 1000 }]);
        expect(parseSpotifyEmbed('<html></html>')).toEqual([]);
    });
});

describe('music room', () => {
    it('matches a track for the other service and starts it once everyone is ready', async () => {
        const { world, dj, guest } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [LUCKY_APPLE, SAFE_APPLE] });
        await world.advance(2000);
        const guestView = guest.sync.view();
        expect(guestView.tracks.map(t => t.mine)).toEqual(['found', 'found']);
        expect(dj.sync.view().tracks[0].missing).toEqual([]);

        expect(await dj.sync.runCommand('play')).toEqual({ ok: true });
        await world.advance(100);
        expect(guest.player.sourceId).toBe('69kOkLUCkxIZYexIgSG8rq');
        expect(dj.player.sourceId).toBe('617154366');
        expect(dj.player.playing).toBe(true);
        expect(guest.player.playing).toBe(true);
        expect(world.relayRoom.musicPlayback.phase).toBe('playing');
    });

    it('keeps guests in a DJ room from pausing, also from the web player itself', async () => {
        const { world, dj, guest } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [SAFE_APPLE] });
        await world.advance(2000);
        await dj.sync.runCommand('play');
        await world.advance(100);
        expect(await guest.sync.runCommand('pause')).toEqual({ ok: false, reason: 'not_controller' });
        expect(await guest.sync.runCommand('next')).toEqual({ ok: false, reason: 'not_controller' });
        // The guest pauses in Spotify: the room keeps playing and so does the guest.
        await world.advance(2000);
        guest.player.playing = false;
        await guest.sync.onTabEvent({ type: 'state', playing: false, positionMs: 5000 });
        await world.advance(100);
        expect(guest.player.playing).toBe(true);
        expect(world.relayRoom.musicPlayback.phase).toBe('playing');
        // The DJ pausing in Apple Music pauses the room.
        await world.advance(2000);
        dj.player.playing = false;
        await dj.sync.onTabEvent({ type: 'state', playing: false, positionMs: 6000 });
        await world.advance(100);
        expect(world.relayRoom.musicPlayback.phase).toBe('paused');
        expect(guest.player.playing).toBe(false);
    });

    it('lets everyone pause in an equal room', async () => {
        const { world, dj, guest } = await djAndGuest({ mode: CONTROL_MODES.EVERYONE });
        await dj.sync.runCommand('add', { tracks: [SAFE_APPLE] });
        await world.advance(2000);
        await guest.sync.runCommand('play');
        await world.advance(100);
        expect(dj.player.playing).toBe(true);
        expect(await guest.sync.runCommand('pause')).toEqual({ ok: true });
        await world.advance(100);
        expect(dj.player.playing).toBe(false);
    });

    it('asks the person who added a track right away when a listener lacks it, and skips it there', async () => {
        const { world, dj, guest } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [RARE_APPLE] });
        await world.advance(2000);
        expect(dj.notes).toEqual([{ trackId: 't1', name: 'GUEST', status: 'missing', title: 'Apple Exclusive' }]);
        expect(dj.sync.view().alerts).toHaveLength(1);
        expect(dj.sync.view().tracks[0].missing).toEqual(['GUEST']);
        await dj.sync.runCommand('play');
        await world.advance(100);
        expect(dj.player.playing).toBe(true);
        expect(guest.player.sourceId).toBe(null);
        expect(guest.sync.view().playback.skipping).toBe(true);
        await dj.sync.runCommand('dismissAlert', { trackId: 't1', peerId: 'guest' });
        expect(dj.sync.view().alerts).toHaveLength(0);
    });

    it('starts without a listener that never gets ready', async () => {
        const { world, dj, guest } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [SAFE_APPLE] });
        await world.advance(2000);
        guest.tab.command = () => new Promise(() => {}); // the guest's tab hangs
        await dj.sync.runCommand('play');
        await world.advance(100);
        expect(dj.player.playing).toBe(false);
        await world.advance(MUSIC_BARRIER_TIMEOUT_MS);
        expect(dj.player.playing).toBe(true);
    });

    it('moves on when the clock reports the end, and stops after the last track', async () => {
        const { world, dj } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [LUCKY_APPLE, SAFE_APPLE] });
        await world.advance(2000);
        await dj.sync.runCommand('play');
        await world.advance(100);
        await dj.sync.onTabEvent({ type: 'ended' });
        await world.advance(100);
        expect(world.relayRoom.musicPlayback).toMatchObject({ trackId: 't2', phase: 'playing' });
        expect(dj.player.sourceId).toBe('1766005776');
        await dj.sync.onTabEvent({ type: 'ended' });
        await world.advance(100);
        expect(world.relayRoom.musicPlayback.phase).toBe('stopped');
        // Play after the end starts over from the top.
        await dj.sync.runCommand('play');
        await world.advance(100);
        expect(world.relayRoom.musicPlayback).toMatchObject({ trackId: 't1', phase: 'playing' });
    });

    it('ignores an end reported by a listener that is not the clock', async () => {
        const { world, dj, guest } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [LUCKY_APPLE, SAFE_APPLE] });
        await world.advance(2000);
        await dj.sync.runCommand('play');
        await world.advance(100);
        await guest.sync.onTabEvent({ type: 'ended' });
        await world.advance(100);
        expect(world.relayRoom.musicPlayback.trackId).toBe('t1');
    });

    it('lets Auto-DJ pick from the added songs when the queue runs out', async () => {
        const { world, dj } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [LUCKY_APPLE, SAFE_APPLE] });
        await world.advance(2000);
        await dj.sync.runCommand('settings', { settings: { autoDj: true } });
        await world.advance(100);
        await dj.sync.runCommand('playTrack', { id: 't2' });
        await world.advance(100);
        await dj.sync.onTabEvent({ type: 'ended' });
        await world.advance(100);
        expect(world.relayRoom.musicPlayback).toMatchObject({ trackId: 't1', phase: 'playing', settings: { autoDj: true } });
        // The pick moves to the end, so the queue order shows what played.
        expect(world.relayRoom.musicQueue.tracks.map(t => t.id)).toEqual(['t2', 't1']);
    });

    it('shuffles by moving the random pick right after the current track', async () => {
        const { dj } = await djAndGuest();
        const sync = dj.sync;
        const tracks = ['t1', 't2', 't3', 't4'].map(id => ({ id }));
        sync.onQueue({ kind: 'added', revision: 1, tracks });
        sync.onPlayback({ kind: 'state', trackId: 't1', phase: 'playing', positionMs: 0, settings: { shuffle: true, autoDj: false, whenEmpty: 'stop' } });
        expect(sync.pickNext(() => 0.99)).toEqual({ trackId: 't4', moveTo: 1 });
        expect(sync.pickNext(() => 0)).toEqual({ trackId: 't2' });
    });

    it('lets the DJ player continue with its own autoplay when chosen', async () => {
        const { world, dj } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [SAFE_APPLE] });
        await world.advance(2000);
        await dj.sync.runCommand('settings', { settings: { whenEmpty: 'autoplay' } });
        await dj.sync.runCommand('play');
        await world.advance(100);
        expect(dj.player.autoAdvance).toBe(true);
        dj.player.nowPlaying = { sourceId: '617154366', title: 'Get Lucky', artist: 'Daft Punk', durationMs: 369600 };
        await dj.sync.onTabEvent({ type: 'ended' });
        await world.advance(4000);
        expect(world.relayRoom.musicQueue.tracks.map(t => t.sourceId)).toEqual(['1766005776', '617154366']);
        expect(world.relayRoom.musicPlayback).toMatchObject({ trackId: 't2', phase: 'playing' });
    });

    it('routes guest adds to suggestions that the DJ approves', async () => {
        const { world, dj, guest } = await djAndGuest();
        await guest.sync.runCommand('add', { tracks: [{ ...SAFE_APPLE, source: 'spotify', sourceId: '5JVbvCHX10U2pLa5DEqGav' }] });
        await world.advance(2000);
        expect(dj.sync.view().suggestions.map(t => t.id)).toEqual(['t1']);
        await dj.sync.runCommand('approve', { ids: ['t1'] });
        await world.advance(100);
        expect(guest.sync.view().tracks.map(t => t.id)).toEqual(['t1']);
    });

    it('paces large adds inside the relay budget', async () => {
        const { world, dj } = await djAndGuest();
        const many = Array.from({ length: 20 }, (_, i) => ({ ...SAFE_APPLE, sourceId: `id${i}` }));
        expect(await dj.sync.runCommand('add', { tracks: many })).toEqual({ ok: true, count: 20 });
        const adds = () => world.sent.filter(entry => entry.data.op === 'add').length;
        expect(adds()).toBe(1);
        await world.advance(500);
        expect(adds()).toBe(2);
        await world.advance(500);
        expect(adds()).toBe(3);
        expect(world.relayRoom.musicQueue.tracks).toHaveLength(20);
    });

    it('rebuilds the queue from snapshot parts and asks again after a gap', async () => {
        const { world, guest } = await djAndGuest();
        const sync = guest.sync;
        sync.onQueue({ kind: 'snapshot', revision: 5, part: 1, parts: 2, tracks: [{ id: 't2' }], suggestions: [] });
        expect(sync.view().tracks).toEqual([]);
        sync.onQueue({ kind: 'snapshot', revision: 5, part: 0, parts: 2, tracks: [{ id: 't1' }], suggestions: [] });
        expect(sync.view().tracks.map(t => t.id)).toEqual(['t1', 't2']);
        const before = world.sent.length;
        sync.onQueue({ kind: 'added', revision: 7, tracks: [{ id: 't9' }] });
        expect(world.sent.slice(before).filter(entry => entry.event === 'queue').map(entry => entry.data.op)).toEqual(['sync']);
    });

    it('corrects drift from the clock ticks', async () => {
        const { world, dj, guest } = await djAndGuest();
        await dj.sync.runCommand('add', { tracks: [SAFE_APPLE] });
        await world.advance(2000);
        await dj.sync.runCommand('play');
        await world.advance(100);
        dj.player.positionMs = 30000;
        guest.player.positionMs = 29000;
        await world.advance(4000);
        expect(guest.player.calls.filter(call => call[0] === 'seek').at(-1)).toEqual(['seek', 30000]);
    });

    it('discards a match result that arrives after switching the music tab', async () => {
        const { world, dj, guest } = await djAndGuest();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const originalSearch = guest.tab.command.bind(guest.tab);
        guest.tab.command = async (name, ...args) => {
            if (name === 'search') { await gate; return { ok: false, reason: 'timeout' }; }
            return originalSearch(name, ...args);
        };
        await dj.sync.runCommand('add', { tracks: [SAFE_APPLE] });
        await world.advance(50);
        // The user switches to the other service's player while the search runs.
        guest.sync.setTab(dj.tab);
        release();
        await world.advance(1000);
        expect(guest.sync.view().tracks[0].mine).toBe('found');
        expect(guest.sync.view().tracks[0].missing).toEqual([]);
    });

    it('prompts the host when the person who added a track has left', async () => {
        const world = createWorld({ mode: CONTROL_MODES.EVERYONE });
        const dj = world.addClient('dj', 'apple');
        const guest = world.addClient('guest', 'spotify', {});
        const other = world.addClient('other', 'spotify', {});
        guest.tab.command = () => new Promise(() => {});
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const originalSearch = other.tab.command.bind(other.tab);
        other.tab.command = async (name, ...args) => {
            if (name === 'search') { await gate; return { ok: false, reason: 'timeout' }; }
            return originalSearch(name, ...args);
        };
        await world.advance(1000);
        await guest.sync.runCommand('add', { tracks: [RARE_APPLE] });
        await world.advance(50);
        // The guest leaves before the other listener reports its match.
        world.clients.delete('guest');
        dj.sync.onPeersChanged();
        other.sync.onPeersChanged();
        release();
        await world.advance(1000);
        expect(dj.notes).toEqual([{ trackId: 't1', name: 'OTHER', status: 'missing', title: 'Apple Exclusive' }]);
        expect(dj.sync.view().alerts).toHaveLength(1);
    });
});
