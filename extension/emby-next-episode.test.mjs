import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
        const extractEpisodeId = (title) => {
            if (!title) return null;
            const se = title.match(/(?:S(?:eason|taffel)?\s*)(\d+)[^a-zA-Z0-9]*(?:E(?:pisode)?|Folge)\s*(\d+)/i);
            if (se) return `S${String(se[1]).padStart(2, '0')}E${String(se[2]).padStart(2, '0')}`;
            const ep = title.match(/(?:Episode|Folge|Ep\.?|#)\s*(\d+)/i);
            if (ep) return `EP${String(ep[1]).padStart(3, '0')}`;
            return null;
        };
        const sameEpisode = (a, b) => extractEpisodeId(a) === extractEpisodeId(b);
        const sameEpisodeIdentity = (a, b, id) => (id ? extractEpisodeId(a) === id : sameEpisode(a, b));

        const check = new Function(
            'extractEpisodeId',
            'sameEpisode',
            'sameEpisodeIdentity',
            `${tupleSrc}\n${followSrc}\nreturn isEmbyFollowableNextEpisode;`
        )(extractEpisodeId, sameEpisode, sameEpisodeIdentity);

        expect(check('Show S01E01', 'Show S01E02', 'S01E02')).toBe(true);
        expect(check('Show S01E10', 'Show S02E01', 'S02E01')).toBe(true);
        expect(check('Show Episode 5', 'Show Episode 6', 'EP006')).toBe(true);

        // Must NOT auto-click on same, backward, skipped (+2), or mismatched IDs
        expect(check('Show S01E02', 'Show S01E02', 'S01E02')).toBe(false);
        expect(check('Show S01E03', 'Show S01E02', 'S01E02')).toBe(false);
        expect(check('Show S01E01', 'Show S01E03', 'S01E03')).toBe(false);
        expect(check('Show Episode 5', 'Show S01E06', 'S01E06')).toBe(false);
        expect(check(null, 'Show S01E02', 'S01E02')).toBe(false);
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
