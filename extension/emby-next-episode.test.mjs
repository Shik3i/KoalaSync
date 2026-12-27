import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractEpisodeId, sameEpisode, sameEpisodeIdentity } from './episode-utils.js';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

function extractFunction(name) {
    const start = contentSource.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let bodyStart = contentSource.indexOf('{', start);
    for (let i = bodyStart; i < contentSource.length; i++) {
        if (contentSource[i] === '{') depth++;
        else if (contentSource[i] === '}') {
            depth--;
            if (depth === 0) return contentSource.slice(start, i + 1);
        }
    }
    throw new Error(`Unclosed function ${name}`);
}

describe('Emby-only Next Episode integration', () => {
    it('gates Emby detection strictly on Emby DOM markers and excludes Jellyfin without recursion', () => {
        const diagSrc = extractFunction('getEmbyDetectionDiagnostics');
        const isSrc = extractFunction('isEmbyWebClient');
        const findVisibleSrc = extractFunction('findVisibleEmbyNextEpisodeButton');
        const findBtnSrc = extractFunction('findEmbyNextEpisodeButton');
        const evalWithDoc = (doc, { autoSync = true, autoSkip = false, autoSkipStatus = 'idle', lastKey = null } = {}) => new Function(
            'document',
            'window',
            '_autoSyncEnabled',
            '_autoSkipEmbyEnabled',
            'embyAutoSkipLastStatus',
            'embyAutoNextClickedKey',
            `${diagSrc}\n${isSrc}\n${findVisibleSrc}\n${findBtnSrc}\nreturn { diag: getEmbyDetectionDiagnostics(), detected: isEmbyWebClient(), btn: findEmbyNextEpisodeButton() };`
        )(doc, { getComputedStyle: () => ({ display: 'inline-flex', visibility: 'visible', opacity: '1' }) }, autoSync, autoSkip, autoSkipStatus, lastKey);

        const makeDoc = ({
            appMeta = null,
            title = '',
            classes = [],
            appVersion = null,
            selectors = [],
            upNextHidden = false
        } = {}) => ({
            title,
            documentElement: {
                classList: { contains: (c) => classes.includes(c) },
                hasAttribute: (a) => a === 'data-appversion' && appVersion !== null,
                getAttribute: (a) => (a === 'data-appversion' ? appVersion : null)
            },
            querySelector: (sel) => {
                if (sel === 'meta[name="application-name"]') return appMeta;
                if (sel === '.upNextContainer button.btnPlayNextFromUpNext') {
                    return selectors.includes('.btnPlayNextFromUpNext')
                        ? {
                            disabled: false,
                            closest: () => ({ classList: { contains: (c) => c === 'hide' && upNextHidden } }),
                            getBoundingClientRect: () => ({ width: 140, height: 36 })
                        }
                        : null;
                }
                return selectors.some(s => sel.includes(s)) ? {} : null;
            }
        });

        // Emby v4.10.3.0 screenshot markers (with visible Up-Next button)
        const embyResult = evalWithDoc(
            makeDoc({ classes: ['accent-emby'], appVersion: '4.10.3.0', selectors: ['apploader.js', '.view-videoosd-videoosd', '.btnPlayNextFromUpNext'] }),
            { lastKey: 'v2:tx-1' }
        );
        expect(embyResult.detected).toBe(true);
        expect(embyResult.btn).not.toBeNull();
        expect(embyResult.diag).toMatchObject({
            detected: true,
            reason: 'accent-emby',
            jellyfinExcluded: false,
            appVersion: '4.10.3.0',
            upNextButtonFound: true,
            upNextButtonVisible: true,
            autoSyncEnabled: true,
            autoSkipEnabled: false,
            autoSkipStatus: 'idle',
            lastAutoNextKey: 'v2:tx-1'
        });
        // Hidden Up-Next button in DOM
        const hiddenResult = evalWithDoc(
            makeDoc({ classes: ['accent-emby'], appVersion: '4.10.3.0', selectors: ['.btnPlayNextFromUpNext'], upNextHidden: true })
        );
        expect(hiddenResult.btn).toBeNull();
        expect(hiddenResult.diag).toMatchObject({ detected: true, upNextButtonFound: true, upNextButtonVisible: false });
        // Emby with custom accent theme (still has apploader.js)
        expect(evalWithDoc(makeDoc({ appVersion: '4.10.3.0', selectors: ['apploader.js'] })).diag)
            .toMatchObject({ detected: true, reason: 'apploader.js' });
        // Emby with data-appversion + emby-button
        expect(evalWithDoc(makeDoc({ appVersion: '4.10.3.0', selectors: ['[is="emby-button"]'] })).diag)
            .toMatchObject({ detected: true, reason: 'data-appversion+emby-dom' });

        // Jellyfin rejected even if emby-like markers exist
        expect(evalWithDoc(makeDoc({ appMeta: { getAttribute: () => 'Jellyfin' }, classes: ['accent-emby'], selectors: ['apploader.js'] })).diag)
            .toMatchObject({ detected: false, jellyfinExcluded: true, reason: 'rejected:jellyfin-meta' });
        expect(evalWithDoc(makeDoc({ title: 'Jellyfin - Episode 1', appVersion: '10.9.0', selectors: ['[is="emby-button"]'] })).diag)
            .toMatchObject({ detected: false, jellyfinExcluded: true, reason: 'rejected:jellyfin-title' });

        // Non-Emby sites rejected
        expect(evalWithDoc(makeDoc({ title: 'Netflix' })).diag).toMatchObject({ detected: false, reason: 'none' });
        expect(evalWithDoc(makeDoc({ title: 'YouTube' })).detected).toBe(false);
        expect(evalWithDoc(makeDoc({ appVersion: '1.0.0' })).detected).toBe(false);
    });

    it('only auto-advances when the lobby targets the immediately following episode', () => {
        const tupleSrc = extractFunction('parseCanonicalEpisodeTuple');
        const followSrc = extractFunction('isEmbyFollowableNextEpisode');

        const check = new Function(
            'extractEpisodeId',
            'sameEpisode',
            'sameEpisodeIdentity',
            `${tupleSrc}\n${followSrc}\nreturn isEmbyFollowableNextEpisode;`
        )(extractEpisodeId, sameEpisode, sameEpisodeIdentity);

        expect(check('Show S01E01', 'Show S01E02', 'S01E02')).toBe(true);
        expect(check('Show 1x01', 'Show S01E02', 'S01E02')).toBe(true);
        expect(check('Show S01E10', 'Show S02E01', 'S02E01')).toBe(true);
        expect(check('Show Episode 5', 'Show Episode 6', 'EP006')).toBe(true);

        // Must NOT auto-click on same, backward, skipped (+2), or mismatched ID kinds
        expect(check('Show S01E02', 'Show S01E02', 'S01E02')).toBe(false);
        expect(check('Show S01E03', 'Show S01E02', 'S01E02')).toBe(false);
        expect(check('Show S01E01', 'Show S01E03', 'S01E03')).toBe(false);
        expect(check('Show Episode 5', 'Show S01E06', 'S01E06')).toBe(false);
        expect(check(null, 'Show S01E02', 'S01E02')).toBe(false);
        // Episode-only progression still allows differing episode subtitles on Emby MediaSession
        expect(check('Pilot S01E01', 'Cat in the Bag S01E02', 'S01E02')).toBe(true);
    });

    it('executes isEmbyUpNextEvent, maybeAutoAdvanceEmbyUpNext, and handleEmbyNextEpisodeClick cleanly', () => {
        const diagSrc = extractFunction('getEmbyDetectionDiagnostics');
        const isSrc = extractFunction('isEmbyWebClient');
        const upNextEventSrc = extractFunction('isEmbyUpNextEvent');
        const findVisibleSrc = extractFunction('findVisibleEmbyNextEpisodeButton');
        const findBtnSrc = extractFunction('findEmbyNextEpisodeButton');
        const tupleSrc = extractFunction('parseCanonicalEpisodeTuple');
        const followSrc = extractFunction('isEmbyFollowableNextEpisode');
        const autoAdvanceSrc = extractFunction('maybeAutoAdvanceEmbyUpNext');
        const keySrc = extractFunction('getEmbyCurrentEpisodeKey');
        const cancelSrc = extractFunction('cancelEmbyAutoSkipTimer');
        const clickMatch = contentSource.match(/const handleEmbyNextEpisodeClick = \(event\) => \{[\s\S]*?\n    \};/);
        expect(clickMatch).not.toBeNull();

        let nowMs = 10_000;
        let btnClicks = 0;
        const quarantined = [];
        const logs = [];
        const btn = {
            disabled: false,
            closest: () => ({ classList: { contains: () => false } }),
            getBoundingClientRect: () => ({ width: 140, height: 36 }),
            click: () => { btnClicks++; }
        };
        const doc = {
            title: 'Emby',
            documentElement: {
                classList: { contains: (c) => c === 'accent-emby' },
                hasAttribute: (a) => a === 'data-appversion',
                getAttribute: (a) => (a === 'data-appversion' ? '4.10.3.0' : null)
            },
            querySelector: (sel) => {
                if (sel === 'meta[name="application-name"]') return null;
                if (sel === '.upNextContainer button.btnPlayNextFromUpNext') return btn;
                return null;
            }
        };

        const realNow = Date.now;
        Date.now = () => nowMs;
        try {
            const api = new Function(
                'document', 'window', 'extractEpisodeId', 'sameEpisode', 'sameEpisodeIdentity',
                'getMediaTitle', 'findVideo', 'ensureEpisodeTransitionCandidate', 'reportLog',
                'clearTimeout',
                `
                let _autoSyncEnabled = true;
                let _autoSkipEmbyEnabled = true;
                let hcmDesynced = false;
                let embyAutoNextClickedKey = null;
                let embyProgrammaticNextClickAt = 0;
                let embyAutoSkipTimer = null;
                let embyAutoSkipEpisodeKey = null;
                let embyAutoSkipPendingEpisodeKey = null;
                let embyAutoSkipLastStatus = 'idle';
                ${diagSrc}
                ${isSrc}
                ${upNextEventSrc}
                ${findVisibleSrc}
                ${findBtnSrc}
                ${tupleSrc}
                ${followSrc}
                ${autoAdvanceSrc}
                ${keySrc}
                ${cancelSrc}
                ${clickMatch[0]}
                return {
                    isEmbyUpNextEvent,
                    maybeAutoAdvanceEmbyUpNext,
                    handleEmbyNextEpisodeClick,
                    getState: () => ({
                        embyAutoNextClickedKey,
                        embyAutoSkipEpisodeKey,
                        embyAutoSkipLastStatus
                    }),
                    armTimer: (t) => { embyAutoSkipTimer = t; embyAutoSkipPendingEpisodeKey = 'S01E01'; embyAutoSkipLastStatus = 'pending'; }
                };
                `
            )(
                doc,
                { getComputedStyle: () => ({ display: 'inline-flex', visibility: 'visible', opacity: '1' }) },
                extractEpisodeId,
                sameEpisode,
                sameEpisodeIdentity,
                () => 'Show S01E01',
                () => ({ paused: false, ended: false }),
                (_video, reason, opts) => { quarantined.push({ reason, opts }); },
                (msg) => { logs.push(msg); },
                () => {}
            );

            // isEmbyUpNextEvent matches both button and container via composedPath or target
            expect(api.isEmbyUpNextEvent({ composedPath: () => [{ classList: { contains: (c) => c === 'btnPlayNextFromUpNext' } }] })).toBe(true);
            expect(api.isEmbyUpNextEvent({ composedPath: () => [{ classList: { contains: (c) => c === 'upNextContainer' } }] })).toBe(true);
            expect(api.isEmbyUpNextEvent({ composedPath: () => [{ classList: { contains: () => false } }] })).toBe(false);

            // maybeAutoAdvanceEmbyUpNext clicks strictly once per transaction and debounces synthetic click event
            expect(api.maybeAutoAdvanceEmbyUpNext('Show S01E02', 'S01E02', 'v2:tx-1')).toBe(true);
            expect(btnClicks).toBe(1);
            expect(quarantined).toHaveLength(1);
            expect(quarantined[0].reason).toBe('emby_auto_next');
            expect(api.maybeAutoAdvanceEmbyUpNext('Show S01E02', 'S01E02', 'v2:tx-1')).toBe(false);
            expect(btnClicks).toBe(1);

            // Synthetic click echoed within 1500ms must be ignored (no duplicate quarantine)
            api.handleEmbyNextEpisodeClick({
                composedPath: () => [{ classList: { contains: (c) => c === 'btnPlayNextFromUpNext' } }],
                target: {}
            });
            expect(quarantined).toHaveLength(1);

            // Manual Next click after 1500ms cancels pending auto-skip and quarantines transition
            nowMs += 2000;
            api.armTimer(42);
            api.handleEmbyNextEpisodeClick({
                composedPath: () => [{ classList: { contains: (c) => c === 'btnPlayNextFromUpNext' } }],
                target: {}
            });
            expect(quarantined).toHaveLength(2);
            expect(quarantined[1].reason).toBe('emby_next_episode');
            expect(api.getState().embyAutoSkipLastStatus).toBe('idle');

            // Keep Watching (.btnHideNext) cancels pending auto-skip and marks episode dismissed
            api.armTimer(43);
            api.handleEmbyNextEpisodeClick({
                composedPath: () => [{ classList: { contains: (c) => c === 'btnHideNext' } }],
                target: {}
            });
            expect(api.getState().embyAutoSkipEpisodeKey).toBe('S01E01');
            expect(api.getState().embyAutoSkipLastStatus).toBe('dismissed');
            expect(logs.some(line => line.includes('Keep Watching'))).toBe(true);
        } finally {
            Date.now = realNow;
        }
    });

    it('wires Emby Up-Next button click quarantine, gesture exclusion, lobby hooks, diagnostics, and cleanup', () => {
        expect(contentSource).toContain('.upNextContainer button.btnPlayNextFromUpNext');
        expect(contentSource).toContain('isEmbyUpNextEvent(event)');
        expect(contentSource).toContain("document.addEventListener('click', handleEmbyNextEpisodeClick, { capture: true, passive: true })");
        expect(contentSource).toContain("document.removeEventListener('click', handleEmbyNextEpisodeClick, true)");
        expect(contentSource).toContain("maybeAutoAdvanceEmbyUpNext(state.expectedTitle, state.expectedEpisodeId, `v2:${state.transactionId}`)");
        expect(contentSource).toContain("maybeAutoAdvanceEmbyUpNext(expectedTitle, null, `legacy:${expectedTitle}`)");
        expect(contentSource).toContain("if (emby.detected) return 'Emby';");
        expect(contentSource).toContain('getEmbyDetectionDiagnostics()');
        const popupSource = fs.readFileSync(path.join(extensionDir, 'popup.js'), 'utf8');
        expect(popupSource).toContain('appendEmbyDiagnosticRows');
        expect(popupSource).toContain('refreshDevEmbyDiagnostics');
        expect(popupSource).toContain('autoSkipEmbyNextEpisode');
        expect(contentSource).toContain('btnHideNext');
        expect(contentSource).toContain('cancelEmbyAutoSkipTimer');
        expect(contentSource).toContain('EMBY_AUTO_SKIP_DELAY_MS = 1000');

        // EXT-02: evaluateEmbyAutoSkip must run inside throttled checkVideo(), not raw MutationObserver
        const checkVideoSrc = extractFunction('checkVideo');
        expect(checkVideoSrc.indexOf('evaluateEmbyAutoSkip()')).toBeGreaterThan(-1);
        expect(checkVideoSrc.indexOf('evaluateEmbyAutoSkip()')).toBeLessThan(checkVideoSrc.indexOf('if (!video'));
        const observerMatch = contentSource.match(/const observer = new MutationObserver\([\s\S]*?\n    \}\);/);
        expect(observerMatch).not.toBeNull();
        expect(observerMatch[0]).not.toContain('evaluateEmbyAutoSkip');
    });

    it('auto-skips only after 1s visibility delay with all guards enforced', () => {
        const diagSrc = extractFunction('getEmbyDetectionDiagnostics');
        const isSrc = extractFunction('isEmbyWebClient');
        const findVisibleSrc = extractFunction('findVisibleEmbyNextEpisodeButton');
        const keySrc = extractFunction('getEmbyCurrentEpisodeKey');
        const cancelSrc = extractFunction('cancelEmbyAutoSkipTimer');
        const evalSrc = extractFunction('evaluateEmbyAutoSkip');

        const makeHarness = (overrides = {}) => {
            let timerFn = null;
            let timerDelay = null;
            let clicks = 0;
            let quarantined = 0;
            const status = {
                status: 'connected',
                roomId: 'ROOM-1',
                controlMode: 'everyone',
                amController: true,
                episodeLobby: null,
                ...(overrides.status || {})
            };
            const state = {
                destroyed: false,
                pageSuspended: false,
                _autoSyncEnabled: true,
                _autoSkipEmbyEnabled: true,
                hcmDesynced: false,
                guestGated: false,
                episodeSyncV2State: null,
                _pendingLobbyTitle: null,
                title: 'Show S01E01',
                video: { paused: false, ended: false },
                btnVisible: true,
                emby: true,
                ...overrides
            };
            const btn = {
                disabled: false,
                closest: () => ({ classList: { contains: () => false } }),
                getBoundingClientRect: () => ({ width: 120, height: 36 }),
                click: () => { clicks++; }
            };
            const doc = {
                title: state.emby ? 'Emby' : 'Netflix',
                documentElement: {
                    classList: { contains: (c) => state.emby && c === 'accent-emby' },
                    hasAttribute: () => state.emby,
                    getAttribute: () => (state.emby ? '4.10.3.0' : null)
                },
                querySelector: (sel) => {
                    if (sel === 'meta[name="application-name"]') return null;
                    if (sel === '.upNextContainer button.btnPlayNextFromUpNext') return state.btnVisible ? btn : null;
                    return null;
                }
            };
            const api = new Function(
                'document', 'window', 'chrome', 'setTimeout', 'clearTimeout',
                'extractEpisodeId', 'getMediaTitle', 'findVideo', 'hcmIsGuestGated',
                'ensureEpisodeTransitionCandidate', 'reportLog', 'runtimeMessage', 'state',
                `
                const EMBY_AUTO_SKIP_DELAY_MS = 1000;
                let destroyed = state.destroyed;
                let pageSuspended = state.pageSuspended;
                let _autoSyncEnabled = state._autoSyncEnabled;
                let _autoSkipEmbyEnabled = state._autoSkipEmbyEnabled;
                let hcmDesynced = state.hcmDesynced;
                let episodeSyncV2State = state.episodeSyncV2State;
                let _pendingLobbyTitle = state._pendingLobbyTitle;
                let embyAutoNextClickedKey = null;
                let embyProgrammaticNextClickAt = 0;
                let embyAutoSkipTimer = null;
                let embyAutoSkipEpisodeKey = null;
                let embyAutoSkipPendingEpisodeKey = null;
                let embyAutoSkipLastStatus = 'idle';
                ${diagSrc}
                ${isSrc}
                ${findVisibleSrc}
                ${keySrc}
                ${cancelSrc}
                ${evalSrc}
                return {
                    evaluateEmbyAutoSkip,
                    cancelEmbyAutoSkipTimer,
                    getStatus: () => embyAutoSkipLastStatus,
                    setDismissed: (key) => { embyAutoSkipEpisodeKey = key; cancelEmbyAutoSkipTimer('dismissed'); }
                };
                `
            )(
                doc,
                { getComputedStyle: () => ({ display: 'inline-flex', visibility: 'visible', opacity: '1' }) },
                { runtime: { lastError: null } },
                (fn, ms) => { timerFn = fn; timerDelay = ms; return 1; },
                () => { timerFn = null; },
                (t) => (t?.match(/S\d+E\d+/i)?.[0]?.toUpperCase() || null),
                () => state.title,
                () => state.video,
                () => state.guestGated,
                () => { quarantined++; },
                () => {},
                (_msg, cb) => cb(status),
                state
            );
            return { api, state, fire: () => timerFn && timerFn(), getDelay: () => timerDelay, getClicks: () => clicks, getQuarantined: () => quarantined };
        };

        // Default happy path: schedules 1000ms timer, clicks once after delay, does not re-click
        const ok = makeHarness();
        expect(ok.api.evaluateEmbyAutoSkip()).toBe(true);
        expect(ok.getDelay()).toBe(1000);
        expect(ok.api.getStatus()).toBe('pending');
        ok.fire();
        expect(ok.getClicks()).toBe(1);
        expect(ok.getQuarantined()).toBe(1);
        expect(ok.api.getStatus()).toBe('clicked');
        expect(ok.api.evaluateEmbyAutoSkip()).toBe(false);
        expect(ok.getClicks()).toBe(1);

        // Next episode gets a fresh latch
        ok.state.title = 'Show S01E02';
        expect(ok.api.evaluateEmbyAutoSkip()).toBe(true);

        // Disabled by default / non-Emby / paused / guest-gated / offline / host-only guest
        expect(makeHarness({ _autoSkipEmbyEnabled: false }).api.evaluateEmbyAutoSkip()).toBe(false);
        expect(makeHarness({ emby: false }).api.evaluateEmbyAutoSkip()).toBe(false);
        expect(makeHarness({ video: { paused: true, ended: false } }).api.evaluateEmbyAutoSkip()).toBe(false);
        expect(makeHarness({ guestGated: true }).api.evaluateEmbyAutoSkip()).toBe(false);

        const offline = makeHarness({ status: { status: 'idle', roomId: null } });
        expect(offline.api.evaluateEmbyAutoSkip()).toBe(true);
        offline.fire();
        expect(offline.getClicks()).toBe(0);
        expect(offline.api.getStatus()).toBe('idle');

        const hostOnlyGuest = makeHarness({ status: { controlMode: 'host-only', amController: false } });
        expect(hostOnlyGuest.api.evaluateEmbyAutoSkip()).toBe(true);
        hostOnlyGuest.fire();
        expect(hostOnlyGuest.getClicks()).toBe(0);

        // EXT-01: real episodeLobbyForUi() shapes have NO .active property and must still block auto-skip
        const legacyLobby = makeHarness({
            status: {
                episodeLobby: {
                    expectedTitle: 'Show S01E02',
                    initiatorPeerId: 'peer-2',
                    readyPeers: ['peer-2'],
                    createdAt: Date.now(),
                    deadlineAt: Date.now() + 30000
                }
            }
        });
        expect(legacyLobby.api.evaluateEmbyAutoSkip()).toBe(true);
        legacyLobby.fire();
        expect(legacyLobby.getClicks()).toBe(0);
        expect(legacyLobby.api.getStatus()).toBe('idle');

        const v2Lobby = makeHarness({
            status: {
                episodeLobby: {
                    expectedTitle: 'Show S01E02',
                    initiatorPeerId: 'peer-2',
                    readyPeers: ['peer-2'],
                    createdAt: Date.now(),
                    deadlineAt: Date.now() + 30000,
                    mode: 'v2',
                    phase: 'lobby',
                    transactionId: 'tx-9'
                }
            }
        });
        expect(v2Lobby.api.evaluateEmbyAutoSkip()).toBe(true);
        v2Lobby.fire();
        expect(v2Lobby.getClicks()).toBe(0);
        expect(v2Lobby.api.getStatus()).toBe('idle');

        // Keep Watching cancels auto-skip for the current episode
        const dismissed = makeHarness();
        expect(dismissed.api.evaluateEmbyAutoSkip()).toBe(true);
        dismissed.api.setDismissed('S01E01');
        dismissed.fire();
        expect(dismissed.getClicks()).toBe(0);
        expect(dismissed.api.evaluateEmbyAutoSkip()).toBe(false);
        expect(dismissed.api.getStatus()).toBe('dismissed');
    });
});
