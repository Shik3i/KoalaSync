/**
 * KoalaSync Content Script
 * Injected into video tabs to control playback and detect events.
 */

(function() {
    // Injection Guard: Check if already injected AND context is valid
    try {
        if (window.koalaSyncInjected && chrome.runtime.id) {
            return;
        }
    } catch (_e) {
        // Context invalidated, proceed with re-injection
    }
    window.koalaSyncInjected = true;
    let destroyed = false;
    const lifecycleTimeouts = new Set();
    const seekPollTimers = new Set();
    const attachedVideos = new Set();
    let activeVideo = null;
    let videoKnownPlaying = false;

    function scheduleLifecycleTimeout(callback, delay) {
        const timer = setTimeout(() => {
            lifecycleTimeouts.delete(timer);
            if (!destroyed) callback();
        }, delay);
        lifecycleTimeouts.add(timer);
        return timer;
    }

    function runtimeMessage(message, callback) {
        if (destroyed) return Promise.resolve(undefined);
        try {
            if (!chrome.runtime?.id) {
                destroyContentScript();
                return Promise.resolve(undefined);
            }
            return chrome.runtime.sendMessage(message, callback) || Promise.resolve(undefined);
        } catch (_e) {
            destroyContentScript();
            return Promise.resolve(undefined);
        }
    }

    const isEmbeddedContentFrame = (() => {
        try { return window.top !== window; } catch (_e) { return true; }
    })();
    let mediaTargetRefreshTimeout = null;
    let mediaTargetRefreshBlockedUntil = 0;
    let lastMediaFrameVisible = window.innerWidth > 0 && window.innerHeight > 0;

    function requestMediaTargetRefresh(reason) {
        if (destroyed || mediaTargetRefreshTimeout || Date.now() < mediaTargetRefreshBlockedUntil) return;
        mediaTargetRefreshTimeout = scheduleLifecycleTimeout(() => {
            mediaTargetRefreshTimeout = null;
            mediaTargetRefreshBlockedUntil = Date.now() + 1500;
            runtimeMessage({ type: 'MEDIA_TARGET_REFRESH', reason }).catch(() => {});
        }, 750);
    }

    function handleMediaFrameResize() {
        if (destroyed || !isEmbeddedContentFrame) return;
        const visible = window.innerWidth > 0 && window.innerHeight > 0;
        if (visible === lastMediaFrameVisible) return;
        lastMediaFrameVisible = visible;
        runtimeMessage({ type: 'MEDIA_FRAME_VISIBILITY', visible }).catch(() => {});
    }

    if (isEmbeddedContentFrame) {
        window.addEventListener('resize', handleMediaFrameResize, { passive: true });
    }

    // --- SHARED_EVENTS_INJECT_START ---
    // This block is automatically updated by /scripts/build-extension.cjs
    const EVENTS = {
        PLAY: "play",
        PAUSE: "pause",
        SEEK: "seek",
        FORCE_SYNC_PREPARE: "force_sync_prepare",
        FORCE_SYNC_ACK: "force_sync_ack",
        FORCE_SYNC_EXECUTE: "force_sync_execute",
        PEER_STATUS: "peer_status",
        EPISODE_LOBBY: "episode_lobby",
        EPISODE_READY: "episode_ready"
    };
    const MAX_MEDIA_TIME = 86400;
    const EPISODE_SYNC_V2_STABILITY_MS = 1000;
    // --- SHARED_EVENTS_INJECT_END ---

    // Suppresses native event reporting after a programmatic action.
    // Each entry is a per-type timer (key = 'playing'|'paused'|'seek').
    // While a timer exists, matching native events are consumed and not relayed.
    // Timers self-clean after 300ms if the native event never fires.
    let _suppressTimers = {};
    const canonicalRestorePlaySuppressions = new Set();
    let canonicalMediaApplyGeneration = 0;
    let canonicalSupersedingLocalState = null;

    function _setSuppress(state, durationMs = 300) {
        if (_suppressTimers[state]) clearTimeout(_suppressTimers[state]);
        _suppressTimers[state] = setTimeout(() => {
            delete _suppressTimers[state];
        }, durationMs);
    }

    function _clearSuppress(state) {
        if (_suppressTimers[state]) {
            clearTimeout(_suppressTimers[state]);
            delete _suppressTimers[state];
        }
    }

    function holdCanonicalRestorePlaySuppression() {
        const hold = { timeout: null };
        hold.timeout = setTimeout(() => canonicalRestorePlaySuppressions.delete(hold), 5000);
        canonicalRestorePlaySuppressions.add(hold);
        return hold;
    }

    function releaseCanonicalRestorePlaySuppression(hold) {
        if (!canonicalRestorePlaySuppressions.delete(hold)) return;
        clearTimeout(hold.timeout);
    }

    function consumeCanonicalRestorePlaySuppression() {
        const hold = canonicalRestorePlaySuppressions.values().next().value;
        if (!hold) return false;
        releaseCanonicalRestorePlaySuppression(hold);
        return true;
    }

    // --- Seek Relay Filtering ---
    // Minimum seek delta (seconds) to report. Prevents HLS/DASH buffering micro-seeks
    // from being relayed to peers as user-initiated seeks. Kept at 1s max — real
    // user seeks of 1s+ must never be swallowed.
    const MIN_SEEK_DELTA = 1.0;
    const MAX_SEEK_PROJECTION_SEC = 2.0;
    // Remote seeks can be snapped to the nearest keyframe (GOP can span several
    // seconds on HLS/Emby/Jellyfin). A strict 1s window made the seek echo back
    // as a new local seek whenever the player landed on an earlier keyframe.
    const EXPECTED_SEEK_TOLERANCE_SEC = 5.0;
    let lastReportedSeekTime = null;  // last currentTime we relayed as a SEEK
    let lastPlaybackTime = null;      // last non-seeking currentTime observed during playback
    let lastPlaybackWallMs = null;    // wall-clock timestamp when lastPlaybackTime was observed
    let lastPlaybackPaused = true;
    let lastPlaybackRate = 1;
    let lastPlaybackStalled = false;  // waiting/buffering: playback clock is NOT advancing
    let pendingSeekBaseline = null;   // baseline captured when a seek starts
    let pendingSeekBaselineAt = 0;
    let seekDebounceTimer = null;     // debounce timer for rapid seek events
    let expectedSeekTime = null;      // strictly track programmatic seeks
    let expectedSeekTimeAt = 0;       // when expectedSeekTime was armed (TTL guard)

    function resetSeekTracking() {
        lastPlaybackTime = null;
        lastPlaybackWallMs = null;
        lastPlaybackPaused = true;
        lastPlaybackRate = 1;
        lastPlaybackStalled = false;
        pendingSeekBaseline = null;
        pendingSeekBaselineAt = 0;
    }

    function recordPlaybackSample(video, time = getSyncCurrentTime(video), now = Date.now()) {
        if (!video || time === null || !Number.isFinite(time)) return;
        lastPlaybackTime = time;
        lastPlaybackWallMs = now;
        lastPlaybackPaused = !!video.paused || !!video.ended;
        lastPlaybackStalled = false;
        const rate = Number(video.playbackRate);
        lastPlaybackRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    }

    function markPlaybackStalled(video, now = Date.now()) {
        if (!video) return;
        const time = getSyncCurrentTime(video);
        if (time !== null && Number.isFinite(time)) {
            lastPlaybackTime = time;
            lastPlaybackWallMs = now;
        }
        lastPlaybackPaused = !!video.paused || !!video.ended;
        lastPlaybackStalled = true;
    }

    function getSeekBaseline(now = Date.now()) {
        if (pendingSeekBaseline !== null) return pendingSeekBaseline;
        if (lastPlaybackTime !== null && lastPlaybackWallMs !== null) {
            // Never project across a stall/buffering pause: the wall clock keeps
            // running while the playhead does not, which would turn the next
            // 0.1s segment-gap nudge into a fake multi-second seek.
            const elapsedSec = (lastPlaybackPaused || lastPlaybackStalled)
                ? 0
                : Math.min(MAX_SEEK_PROJECTION_SEC, Math.max(0, (now - lastPlaybackWallMs) / 1000));
            return lastPlaybackTime + elapsedSec * lastPlaybackRate;
        }
        return lastReportedSeekTime;
    }

    const PAGE_API_PLAYER_BRIDGE = 1;
    const PAGE_API_ACTION_TIMEOUT_MS = 2000;
    const pendingPageApiActions = new Map();
    let pageApiActionSequence = 0;
    // Accurate Disney+ playhead pushed by the MAIN-world page-API bridge
    // (background.js installPageApiPlayerBridge). The isolated content world
    // can't read the page's media player directly.
    let disneyPageApiTime = null;
    function handlePageApiMessage(event) {
        if (destroyed || event.source !== window) return;
        const data = event.data;
        if (data && data.__koalaPlayerTime === 1 && data.provider === 'disney'
            && Number.isFinite(data.position) && Number.isFinite(data.duration) && data.duration > 0) {
            disneyPageApiTime = { position: data.position, duration: data.duration, at: Date.now() };
            return;
        }
        if (!data || data.__koalaPageApiPlayer !== PAGE_API_PLAYER_BRIDGE
            || data.kind !== 'result' || typeof data.requestId !== 'string') return;
        const pending = pendingPageApiActions.get(data.requestId);
        if (!pending || pending.action !== data.action) return;
        pendingPageApiActions.delete(data.requestId);
        clearTimeout(pending.timeout);
        if (data.ok !== true) {
            reportLog(`Page API ${pending.action} failed: ${data.reason || 'unknown_error'}`, 'warn');
        }
        pending.resolve(data.ok === true);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('message', handlePageApiMessage);
    }

    function hostMatchesUrl(host, url) {
        const normalized = String(url || '')
            .replace(/^https?:\/\//i, '')
            .split('/')[0]
            .toLowerCase();
        return normalized && (host === normalized || host.endsWith(`.${normalized}`));
    }

    function matchesPlayerUrls(urls) {
        const host = window.location.hostname.toLowerCase();
        return Array.isArray(urls) && urls.some(url => hostMatchesUrl(host, url));
    }

    function isDisneyPlusHost() {
        return matchesPlayerUrls(['disneyplus.com']);
    }

    function getDisneyPlusTimeline() {
        if (!isDisneyPlusHost()) return null;
        // Exact playhead/duration from the page media player, relayed by the
        // MAIN-world bridge. No Disney DOM scraping fallback.
        if (disneyPageApiTime && (Date.now() - disneyPageApiTime.at) < 2000 && disneyPageApiTime.duration > 0) {
            const cur = Math.max(0, Math.min(disneyPageApiTime.duration, disneyPageApiTime.position));
            return { start: 0, end: disneyPageApiTime.duration, duration: disneyPageApiTime.duration, current: cur, nativeScale: 1, nativeStart: 0 };
        }
        return null;
    }

    // Site-specific player exceptions live here. The default HTML5 path stays below.
    function getSiteQuirkAdapters() {
        return [{
            name: 'disneyplus-page-api',
            key: 'disneyPlus',
            urls: ['disneyplus.com'],
            matches() { return matchesPlayerUrls(this.urls); },
            getTimeline: getDisneyPlusTimeline,
            getDebug(video) {
                return {
                    name: this.name,
                    key: 'disneyPlus',
                    urls: this.urls,
                    timeline: getDisneyPlusTimeline(video)
                };
            }
        }];
    }

    function getActiveSiteQuirk() {
        return getSiteQuirkAdapters().find(adapter => adapter.matches()) || null;
    }

    function getSiteQuirkTimeline(video) {
        const adapter = getActiveSiteQuirk();
        return adapter ? adapter.getTimeline(video) : null;
    }

    function getSiteQuirkDebug(video) {
        const adapter = getActiveSiteQuirk();
        return adapter ? adapter.getDebug(video) : null;
    }

    function getSyncCurrentTime(video) {
        const siteTimeline = getSiteQuirkTimeline(video);
        if (siteTimeline) return siteTimeline.current;
        if (isDisneyPlusHost()) return null;
        const current = video.currentTime;
        return Number.isFinite(current) ? current : null;
    }

    function getSyncDuration(video) {
        const siteTimeline = getSiteQuirkTimeline(video);
        if (siteTimeline) return siteTimeline.duration;
        if (isDisneyPlusHost()) return 0;
        return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    }

    function toNativeSeekTime(video, targetTime) {
        if (!Number.isFinite(targetTime)) return targetTime;
        const siteTimeline = getSiteQuirkTimeline(video);
        if (!siteTimeline) return targetTime;
        const nativeTarget = siteTimeline.nativeStart + targetTime * siteTimeline.nativeScale;
        const max = Number.isFinite(siteTimeline.end) ? siteTimeline.end : nativeTarget;
        const min = Number.isFinite(siteTimeline.start) ? siteTimeline.start : 0;
        return Math.max(min, Math.min(max, nativeTarget));
    }

    function getPageApiPlayerProvider() {
        return typeof window.koalaFindPageApiSeekProvider === 'function'
            ? window.koalaFindPageApiSeekProvider(window.location.hostname)
            : null;
    }

    function pageApiActionRequired(action) {
        const provider = getPageApiPlayerProvider();
        return !!provider && Array.isArray(provider.actions) && provider.actions.includes(action);
    }

    function requestPageApiAction(action, time = null) {
        if (window.KOALA_PAGE_API_PLAYER_ENABLED !== true) {
            reportLog(`Page API ${action} unavailable; refusing unsafe native fallback`, 'warn');
            return Promise.resolve(false);
        }
        const requestId = `${Date.now()}:${++pageApiActionSequence}`;
        return new Promise(resolve => {
            const timeout = setTimeout(() => {
                pendingPageApiActions.delete(requestId);
                reportLog(`Page API ${action} timed out`, 'warn');
                resolve(false);
            }, PAGE_API_ACTION_TIMEOUT_MS);
            pendingPageApiActions.set(requestId, { action, resolve, timeout });
            try {
                window.postMessage({
                    __koalaPageApiPlayer: PAGE_API_PLAYER_BRIDGE,
                    kind: 'command',
                    requestId,
                    action,
                    time
                }, '*');
            } catch (_error) {
                clearTimeout(timeout);
                pendingPageApiActions.delete(requestId);
                resolve(false);
            }
        });
    }

    function seekVideo(video, targetTime) {
        // Netflix/Disney must never fall through to video.currentTime when their
        // page bridge is unavailable: Netflix treats that as player tampering.
        if (pageApiActionRequired(EVENTS.SEEK)) {
            expectedSeekTime = targetTime;
            expectedSeekTimeAt = Date.now();
            return requestPageApiAction(EVENTS.SEEK, targetTime);
        }
        expectedSeekTime = targetTime;
        expectedSeekTimeAt = Date.now();
        video.currentTime = toNativeSeekTime(video, targetTime);
        return true;
    }

    // --- Play/Pause Coalescing (leading + trailing) ---
    // Media players (HLS/DASH, ad insertion, ABR/quality switches, source swaps,
    // page teardown) fire bursts of native play/pause events within a few hundred
    // ms. Relaying each as a distinct command spams peers and the relay.
    //
    // Strategy: emit the FIRST event immediately (leading edge → a deliberate
    // single play/pause has zero added latency), then hold a short window. If
    // more play/pause events arrive during the window it's a burst — we suppress
    // the intermediate churn and, once it settles, emit the FINAL state on the
    // trailing edge.
    //
    // We deliberately do NOT dedup the trailing send against the leading one. A
    // remote play/pause may be applied mid-window (e.g. I pause, peer plays, I
    // pause again within 150ms): the settled state then equals my last *sent*
    // state yet is a genuine change versus the now-shared state — suppressing it
    // would desync. Re-sending an unchanged state is a harmless no-op on peers,
    // so re-sending is always the safe choice. Echo-suppression and seek-flush
    // still run synchronously on event arrival (see reportEvent) — only the
    // network emit is governed here.
    const PLAY_PAUSE_COALESCE_MS = 150;
    let playPauseCoalesceTimer = null;  // non-null = a coalescing window is open
    let pendingPlayPauseAction = null;  // last play/pause seen during the window, awaiting trailing flush
    let pendingPlayPauseVideo = null;   // source element for rejecting a stale trailing flush

    // --- Episode Auto-Sync State ---
    const EPISODE_TRANSITION_QUARANTINE_MS = 2000;
    const EPISODE_TRANSITION_CANDIDATE_MS = 30000;
    const EPISODE_TRANSITION_CANDIDATE_MAX_MS = 120000;
    const EPISODE_TRANSITION_POLL_MS = 250;
    const EPISODE_TRANSITION_END_WINDOW_SECONDS = 30;
    const EPISODE_SYNC_V2_KEYFRAME_TOLERANCE_SECONDS = 2.0;
    const EPISODE_UNMOUNT_GRACE_MS = 5000;
    let lastKnownMediaTitle = null;
    let episodeTransitionDebounce = null;
    let episodeTransitionCandidate = null;
    let episodeTransitionPollTimer = null;
    let episodeTransitionQuarantine = null;
    let episodeTransitionNoiseVideo = null;
    let episodeTransitionNoiseUntil = 0;
    let episodeMetadataPollTimer = null;
    let episodeUnmountGraceTimer = null;
    let legacyPausedByLobby = false;
    let legacyLobbyVideo = null;
    let embyAutoNextClickedKey = null;
    let embyProgrammaticNextClickAt = 0;
    const EMBY_AUTO_SKIP_DELAY_MS = 1000;
    let _autoSkipEmbyEnabled = false;
    let embyAutoSkipTimer = null;
    let embyAutoSkipEpisodeKey = null;
    let embyAutoSkipPendingEpisodeKey = null;
    let embyAutoSkipLastStatus = 'idle';

    // --- Emby-only Up-Next / "Next Episode" Support ---
    // Detected strictly via Emby Web Client DOM markers so it works on any
    // self-hosted domain/IP/port without affecting Jellyfin or other players.
    function getEmbyDetectionDiagnostics() {
        const empty = {
            detected: false,
            reason: 'no-document',
            jellyfinExcluded: false,
            appVersion: null,
            markers: {
                accentEmby: false,
                appLoaderScript: false,
                hasAppVersion: false,
                embyElement: false
            },
            upNextButtonFound: false,
            upNextButtonVisible: false,
            autoSyncEnabled: !!_autoSyncEnabled,
            autoSkipEnabled: !!_autoSkipEmbyEnabled,
            autoSkipStatus: embyAutoSkipLastStatus,
            lastAutoNextKey: embyAutoNextClickedKey || null
        };
        if (typeof document === 'undefined' || !document.documentElement) return empty;
        const appMeta = document.querySelector('meta[name="application-name"]');
        const metaContent = appMeta?.getAttribute?.('content') || '';
        const appVersion = document.documentElement.getAttribute?.('data-appversion') || null;
        const markers = {
            accentEmby: !!document.documentElement.classList?.contains?.('accent-emby'),
            appLoaderScript: !!document.querySelector('script[src*="apploader.js"]'),
            hasAppVersion: !!document.documentElement.hasAttribute?.('data-appversion'),
            embyElement: !!document.querySelector('.view-videoosd-videoosd, .btnPlayNextFromUpNext, [is="emby-scroller"], [is="emby-button"]')
        };
        const rawUpNextBtn = document.querySelector('.upNextContainer button.btnPlayNextFromUpNext');
        const upNextButtonFound = !!rawUpNextBtn;
        let reason = 'none';
        let detected = false;
        let jellyfinExcluded = false;
        if (appMeta && /jellyfin/i.test(metaContent)) {
            jellyfinExcluded = true;
            reason = 'rejected:jellyfin-meta';
        } else if (/\bjellyfin\b/i.test(document.title || '')) {
            jellyfinExcluded = true;
            reason = 'rejected:jellyfin-title';
        } else if (markers.accentEmby) {
            detected = true;
            reason = 'accent-emby';
        } else if (markers.appLoaderScript) {
            detected = true;
            reason = 'apploader.js';
        } else if (markers.hasAppVersion && markers.embyElement) {
            detected = true;
            reason = 'data-appversion+emby-dom';
        }
        const upNextButtonVisible = detected && !!findVisibleEmbyNextEpisodeButton();
        return {
            detected,
            reason,
            jellyfinExcluded,
            appVersion,
            markers,
            upNextButtonFound,
            upNextButtonVisible,
            autoSyncEnabled: !!_autoSyncEnabled,
            autoSkipEnabled: !!_autoSkipEmbyEnabled,
            autoSkipStatus: embyAutoSkipLastStatus,
            lastAutoNextKey: embyAutoNextClickedKey || null
        };
    }

    function isEmbyWebClient() {
        return getEmbyDetectionDiagnostics().detected;
    }

    function isEmbyUpNextEvent(event) {
        if (!event || !isEmbyWebClient()) return false;
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        const nodes = path.length > 0 ? path : (event.target ? [event.target] : []);
        for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            if (node.classList?.contains?.('btnPlayNextFromUpNext') || node.classList?.contains?.('upNextContainer')) {
                return true;
            }
        }
        return false;
    }

    function findVisibleEmbyNextEpisodeButton() {
        const btn = document.querySelector('.upNextContainer button.btnPlayNextFromUpNext');
        if (!btn || btn.disabled) return null;
        const container = btn.closest('.upNextContainer');
        if (container && container.classList.contains('hide')) return null;
        const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
            ? window.getComputedStyle(btn)
            : null;
        if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) {
            return null;
        }
        const rect = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
        if (rect && (rect.width <= 0 || rect.height <= 0)) return null;
        return btn;
    }

    function findEmbyNextEpisodeButton() {
        if (!isEmbyWebClient()) return null;
        return findVisibleEmbyNextEpisodeButton();
    }

    function parseCanonicalEpisodeTuple(episodeId) {
        if (typeof episodeId !== 'string') return null;
        const se = episodeId.match(/^S(\d+)E(\d+)$/i);
        if (se) return { kind: 'SE', season: Number(se[1]), episode: Number(se[2]) };
        const ep = episodeId.match(/^EP(\d+)$/i);
        if (ep) return { kind: 'EP', season: null, episode: Number(ep[1]) };
        return null;
    }

    function isEmbyFollowableNextEpisode(localTitle, expectedTitle, expectedEpisodeId = null) {
        if (!expectedTitle) return false;
        if (localTitle && (sameEpisode(localTitle, expectedTitle) || sameEpisodeIdentity(localTitle, expectedTitle, expectedEpisodeId))) {
            return false;
        }
        const localTuple = parseCanonicalEpisodeTuple(extractEpisodeId(localTitle));
        const targetTuple = parseCanonicalEpisodeTuple(
            (typeof expectedEpisodeId === 'string' && expectedEpisodeId) || extractEpisodeId(expectedTitle)
        );
        if (!localTuple || !targetTuple || localTuple.kind !== targetTuple.kind) return false;
        if (targetTuple.kind === 'EP') {
            return targetTuple.episode === localTuple.episode + 1;
        }
        return (targetTuple.season === localTuple.season && targetTuple.episode === localTuple.episode + 1)
            || (targetTuple.season === localTuple.season + 1 && targetTuple.episode === 1);
    }

    function maybeAutoAdvanceEmbyUpNext(expectedTitle, expectedEpisodeId = null, transactionKey = expectedTitle) {
        if (!isEmbyWebClient() || !_autoSyncEnabled || hcmDesynced || !transactionKey) return false;
        if (embyAutoNextClickedKey === transactionKey) return false;
        if (!isEmbyFollowableNextEpisode(getMediaTitle(), expectedTitle, expectedEpisodeId)) return false;
        const nextBtn = findEmbyNextEpisodeButton();
        if (!nextBtn) return false;
        const video = findVideo();
        embyAutoNextClickedKey = transactionKey;
        embyProgrammaticNextClickAt = Date.now();
        if (video) {
            ensureEpisodeTransitionCandidate(video, 'emby_auto_next', {
                nearBoundary: true,
                transitionLike: true,
                quarantineEvents: true
            });
        }
        reportLog(`Emby: Auto-clicking Next Episode button for "${expectedTitle}"`, 'info');
        nextBtn.click();
        return true;
    }

    function getEmbyCurrentEpisodeKey() {
        const title = getMediaTitle();
        if (!title) return null;
        return extractEpisodeId(title) || title;
    }

    function cancelEmbyAutoSkipTimer(nextStatus = null) {
        if (embyAutoSkipTimer) {
            clearTimeout(embyAutoSkipTimer);
            embyAutoSkipTimer = null;
        }
        embyAutoSkipPendingEpisodeKey = null;
        if (nextStatus) embyAutoSkipLastStatus = nextStatus;
    }

    function evaluateEmbyAutoSkip() {
        if (destroyed || pageSuspended || !_autoSyncEnabled || !_autoSkipEmbyEnabled || !isEmbyWebClient()) {
            cancelEmbyAutoSkipTimer('idle');
            return false;
        }
        if (hcmDesynced || hcmIsGuestGated() || episodeSyncV2State || _pendingLobbyTitle) {
            cancelEmbyAutoSkipTimer('idle');
            return false;
        }
        const episodeKey = getEmbyCurrentEpisodeKey();
        if (!episodeKey || embyAutoSkipEpisodeKey === episodeKey) {
            cancelEmbyAutoSkipTimer();
            return false;
        }
        const video = findVideo();
        if (!video || video.paused || video.ended) {
            cancelEmbyAutoSkipTimer('idle');
            return false;
        }
        if (!findVisibleEmbyNextEpisodeButton()) {
            cancelEmbyAutoSkipTimer('idle');
            return false;
        }
        if (embyAutoSkipTimer && embyAutoSkipPendingEpisodeKey === episodeKey) {
            return true;
        }
        cancelEmbyAutoSkipTimer();
        embyAutoSkipPendingEpisodeKey = episodeKey;
        embyAutoSkipLastStatus = 'pending';
        embyAutoSkipTimer = setTimeout(() => {
            embyAutoSkipTimer = null;
            embyAutoSkipPendingEpisodeKey = null;
            if (destroyed || pageSuspended || !_autoSyncEnabled || !_autoSkipEmbyEnabled || !isEmbyWebClient()) {
                embyAutoSkipLastStatus = 'idle';
                return;
            }
            if (hcmDesynced || hcmIsGuestGated() || episodeSyncV2State || _pendingLobbyTitle) {
                embyAutoSkipLastStatus = 'idle';
                return;
            }
            if (getEmbyCurrentEpisodeKey() !== episodeKey || embyAutoSkipEpisodeKey === episodeKey) {
                return;
            }
            const currentVideo = findVideo();
            if (!currentVideo || currentVideo.paused || currentVideo.ended || !findVisibleEmbyNextEpisodeButton()) {
                embyAutoSkipLastStatus = 'idle';
                return;
            }
            runtimeMessage({ type: 'GET_STATUS' }, (res) => {
                if (destroyed || pageSuspended || chrome.runtime.lastError || !_autoSyncEnabled || !_autoSkipEmbyEnabled) {
                    embyAutoSkipLastStatus = 'idle';
                    return;
                }
                if (!res || res.status !== 'connected' || !res.roomId || res.episodeLobby) {
                    embyAutoSkipLastStatus = 'idle';
                    return;
                }
                if (res.controlMode === 'host-only' && !res.amController) {
                    embyAutoSkipLastStatus = 'idle';
                    return;
                }
                if (hcmDesynced || hcmIsGuestGated() || episodeSyncV2State || _pendingLobbyTitle) {
                    embyAutoSkipLastStatus = 'idle';
                    return;
                }
                if (getEmbyCurrentEpisodeKey() !== episodeKey || embyAutoSkipEpisodeKey === episodeKey) {
                    return;
                }
                const liveVideo = findVideo();
                const liveBtn = findVisibleEmbyNextEpisodeButton();
                if (!liveVideo || liveVideo.paused || liveVideo.ended || !liveBtn) {
                    embyAutoSkipLastStatus = 'idle';
                    return;
                }
                embyAutoSkipEpisodeKey = episodeKey;
                embyAutoSkipLastStatus = 'clicked';
                embyProgrammaticNextClickAt = Date.now();
                ensureEpisodeTransitionCandidate(liveVideo, 'emby_auto_skip', {
                    nearBoundary: true,
                    transitionLike: true,
                    quarantineEvents: true
                });
                reportLog(`Emby: Auto-clicking Next Episode after ${EMBY_AUTO_SKIP_DELAY_MS}ms delay`, 'info');
                liveBtn.click();
            });
        }, EMBY_AUTO_SKIP_DELAY_MS);
        return true;
    }

    const handleEmbyNextEpisodeClick = (event) => {
        if (!isEmbyWebClient() || !_autoSyncEnabled) return;
        const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
        const target = event?.target;
        const clickedHide = path.some(node => node?.classList?.contains?.('btnHideNext'))
            || !!target?.closest?.('button.btnHideNext');
        if (clickedHide) {
            embyAutoSkipEpisodeKey = getEmbyCurrentEpisodeKey() || '__current__';
            cancelEmbyAutoSkipTimer('dismissed');
            reportLog('Emby: Keep Watching clicked — auto-skip cancelled for this episode', 'info');
            return;
        }
        const clickedNext = path.some(node => node?.classList?.contains?.('btnPlayNextFromUpNext'))
            || !!target?.closest?.('button.btnPlayNextFromUpNext');
        if (!clickedNext) return;
        if (Date.now() - embyProgrammaticNextClickAt < 1500) return;
        embyAutoSkipEpisodeKey = getEmbyCurrentEpisodeKey() || embyAutoSkipEpisodeKey;
        cancelEmbyAutoSkipTimer('idle');
        const video = findVideo();
        if (video) {
            ensureEpisodeTransitionCandidate(video, 'emby_next_episode', {
                nearBoundary: true,
                transitionLike: true,
                quarantineEvents: true
            });
        }
        reportLog('Emby: Next Episode button clicked — quarantining transition events', 'info');
    };
    document.addEventListener('click', handleEmbyNextEpisodeClick, { capture: true, passive: true });
    let _pendingLobbyTitle = null; // Title we're waiting to match (from remote lobby)
    let lobbyPollTimer = null;
    let episodeSyncV2State = null;
    let episodeSyncV2PollTimer = null;
    let episodeSyncV2Generation = 0;
    let _autoSyncEnabled = true; // Cached setting, updated via storage.onChanged
    let _audioSettings = null;
    let _audioProcessingAllowed = true;

    // Cache the autoSyncNextEpisode / autoSkipEmbyNextEpisode settings (local-only; never read from sync)
    chrome.storage.local.get(['autoSyncNextEpisode', 'autoSkipEmbyNextEpisode', 'audioSettings'], (data) => {
        if (destroyed) return;
        _autoSyncEnabled = data.autoSyncNextEpisode !== false;
        _autoSkipEmbyEnabled = data.autoSkipEmbyNextEpisode === true;
        _audioSettings = mergeAudioSettings(data.audioSettings);
        const video = findVideo();
        if (video && _audioProcessingAllowed) applyAudioSettings(video, _audioSettings);
    });
    function handleStorageChanged(changes, area) {
        if (destroyed) return;
        if (area === 'local' && changes.autoSyncNextEpisode) {
            _autoSyncEnabled = changes.autoSyncNextEpisode.newValue !== false;
            if (!_autoSyncEnabled) {
                cancelEmbyAutoSkipTimer('idle');
                clearEpisodeTransitionCandidate({ commitCurrentTitle: true });
                flushEpisodeTransitionQuarantine();
            }
        }
        if (area === 'local' && changes.autoSkipEmbyNextEpisode) {
            _autoSkipEmbyEnabled = changes.autoSkipEmbyNextEpisode.newValue === true;
            if (!_autoSkipEmbyEnabled) {
                cancelEmbyAutoSkipTimer('idle');
            } else {
                evaluateEmbyAutoSkip();
            }
        }
        if (area === 'local' && changes.audioSettings) {
            _audioSettings = mergeAudioSettings(changes.audioSettings.newValue);
            const video = findVideo();
            if (video && _audioProcessingAllowed) applyAudioSettings(video, _audioSettings);
        }
    }
    chrome.storage.onChanged.addListener(handleStorageChanged);

    // --- Host Control Mode (guest-side) ---
    // When a room is in 'host-only' mode and we're a guest, a deliberate local
    // pause/seek must not drive the room (background/server already drop it). Here
    // we handle the *local* UX: snap back to the host's position, or — if the user
    // really wants to — let them go solo (desync) with a resync escape hatch.
    let hcmControlMode = 'everyone';   // mirror of room control mode
    let hcmAmController = false;        // are we allowed to drive (owner or co-host)?
    let hcmHostPeerId = null;          // last known host peerId (room/host identity)
    let hcmDesynced = false;           // user chose to go solo
    let hcmSnapBackCooldownUntil = 0;  // suppress re-trigger right after a snap-back
    let hcmDeferredSnapPending = false; // a buffer-aware snap-back is waiting for readiness
    let hcmLastUserGestureAt = 0;      // for deliberate-vs-involuntary classification
    let hcmBufferingUntil = 0;         // set on 'waiting' — buffering grace window
    let hcmDialogTimer = null;         // 8s auto-stay timer — cleared on dialog replace (H-4)
    let hcmBadgeDomReadyHandler = null;
    // Localized strings for the in-page dialog/badge (content has no i18n loader;
    // background resolves them via GET_HCM_STRINGS on init). English fallbacks here.
    const hcmStrings = {
        title:  'KoalaSync · Host controls this room',
        body:   'Only the host can control playback in this room. Keep watching together, or watch on your own?',
        stay:   'Stay in sync',
        solo:   'Watch on my own',
        badge:  'Watching on your own',
        resync: 'Resync'
    };
    const HCM_USER_GESTURE_MS = 1000;
    const HCM_BUFFERING_GRACE_MS = 1500;
    const HCM_SNAP_BACK_COOLDOWN_MS = 1000;
    const HCM_BUFFER_WAIT_MS = 8000;   // cap on waiting for a buffering player before snapping anyway

    // Track genuine user input so we can tell a deliberate pause/seek from a
    // player-/browser-initiated one. Capturing + passive so we never interfere.
    // Ignore KoalaSync's own UI (chat overlay, HCM dialog/badge) so typing in
    // chat or clicking our UI never cancels an active episode lobby.
    function isKoalaOwnUiEvent(event) {
        if (!event) return false;
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        const nodes = path.length > 0 ? path : (event.target ? [event.target] : []);
        for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            const id = node.id;
            if (id === 'koalasync-chat-overlay-host' || id === 'koalasync-toast-overlay-host' || id === 'koalasync-hcm-dialog' || id === 'koalasync-hcm-badge') {
                return true;
            }
        }
        return false;
    }
    const _hcmGesture = (event) => {
        if (isKoalaOwnUiEvent(event) || isEmbyUpNextEvent(event)) return;
        hcmLastUserGestureAt = Date.now();
    };
    document.addEventListener('keydown', _hcmGesture, { capture: true, passive: true });
    document.addEventListener('pointerdown', _hcmGesture, { capture: true, passive: true });

    function hcmIsGuestGated() {
        return hcmControlMode === 'host-only' && !hcmAmController;
    }

    // EC-9 intent classifier: only a *clearly deliberate* guest action triggers the
    // dialog/snap-back. Anything that smells involuntary (buffering, seeking, tab
    // refocus, no recent gesture) is treated as involuntary. Bias intentional —
    // in host-only the guest never broadcasts anyway, so this only tunes UX.
    function hcmClassifyIntent() {
        const video = findVideo();
        if (!video) return 'involuntary';
        if (hcmIsLive(video)) return 'live';                   // EC-15: degrade, don't gate
        if (video.readyState < 3) return 'involuntary';        // buffering / not enough data
        if (video.seeking) return 'involuntary';
        if (Date.now() < hcmBufferingUntil) return 'involuntary';
        if (Date.now() < visibilityGraceUntil) return 'involuntary';
        if (Date.now() - hcmLastUserGestureAt > HCM_USER_GESTURE_MS) return 'involuntary';
        return 'deliberate';
    }

    // Live detection (EC-15 + DVR). Pure live reports duration Infinity/NaN. Live-DVR
    // (Twitch/YouTube-live with rewind) reports a *finite, sliding* duration — its
    // seekable window doesn't start at 0, which we use as the DVR signal.
    function hcmIsLive(video) {
        // Don't trust duration before metadata has loaded (readyState >= 1) —
        // otherwise pre-loaded videos report NaN and get misclassified as live,
        // which suppresses the desync dialog (L-2).
        if (video.readyState < 1) return false;
        if (!isDisneyPlusHost() && !Number.isFinite(video.duration)) return true;
        try {
            const s = video.seekable;
            if (s && s.length > 0 && s.start(0) > 1) return true; // sliding DVR window
        } catch (_e) { /* seekable may throw if empty */ }
        return false;
    }

    // Snap the local player back to the host's current position/state.
    function hcmSnapBackToHost(target) {
        if (hcmDesynced) return; // user opted out — never yank them back automatically
        hcmSnapBackCooldownUntil = Date.now() + HCM_SNAP_BACK_COOLDOWN_MS;
        const video = findVideo();
        if (!video) return;
        if (target && Number.isFinite(target.targetTime)) {
            tryMediaAction(EVENTS.SEEK, { targetTime: target.targetTime });
        }
        // Adopt the host's play/pause state — but ONLY if we actually know it.
        // Defaulting to PLAY when the state is unknown would auto-resume a paused
        // video against the host's real state (H-1).
        if (target && target.playbackState === 'paused') {
            tryMediaAction(EVENTS.PAUSE);
        } else if (target && target.playbackState === 'playing') {
            tryMediaAction(EVENTS.PLAY);
        }
        reportLog('Host-only: snapped back to host position', 'info');
    }

    // Resync to the host's current position, retrying briefly if the host's state
    // isn't known yet (e.g. they just paused and no heartbeat has propagated) —
    // otherwise the request is a silent no-op and the user thinks they're synced
    // when they aren't. Shared by the dialog's "Stay in sync" and the Resync badge.
    function hcmRequestHostSyncWithRetry() {
        let attempts = 0;
        const tryOnce = () => {
            runtimeMessage({ type: 'REQUEST_HOST_SYNC' }, (res) => {
                if (chrome.runtime.lastError || !res || !res.target) {
                    if (++attempts < 5) scheduleLifecycleTimeout(tryOnce, 250);
                    else reportLog('Host-only: resync requested but host state unavailable', 'warn');
                    return;
                }
                hcmSnapBackToHost(res.target);
            });
        };
        tryOnce();
    }

    // Buffer-aware snap-back (#3). An involuntary pause/seek often coincides with the
    // player buffering — and a player can't actually play while it's stalled. Snapping
    // immediately just fights the buffer (seek → re-buffer → another pause → …), which
    // looks like stutter. Instead: if the player isn't ready, wait until it can play
    // (readyState>=3, not seeking), then snap ONCE to the host's *current* position
    // (re-queried, since the captured target may be stale by the time buffering ends).
    // Player-agnostic on purpose — we can't enumerate every site, so this must be safe
    // regardless of whether a given player fires 'pause' or only 'waiting'.
    function hcmDeferredSnapBack() {
        if (hcmDeferredSnapPending) return; // already waiting — don't stack polls
        hcmDeferredSnapPending = true;
        const deadline = Date.now() + HCM_BUFFER_WAIT_MS;
        const poll = () => {
            // Abort if the reason to snap is gone: user went solo, we're no longer a
            // gated guest, or the video vanished.
            if (hcmDesynced || !hcmIsGuestGated()) { hcmDeferredSnapPending = false; return; }
            const video = findVideo();
            const ready = video && video.readyState >= 3 && !video.seeking;
            if (ready || Date.now() >= deadline) {
                hcmDeferredSnapPending = false;
                hcmRequestHostSyncWithRetry(); // fresh host position + snap once
                return;
            }
            scheduleLifecycleTimeout(poll, 300);
        };
        poll();
    }

    // Entry point: background told us our local action was blocked in host-only.
    function hcmHandleBlocked(action, target) {
        // HOST_BLOCKED is only ever sent to a gated guest (background verifies
        // host-only + !host before sending), so it's authoritative. Adopt the
        // role/mode from it in case our CONTROL_MODE broadcast hasn't landed yet
        // (join race, EC-5) — otherwise we'd miss the dialog/snap-back.
        hcmControlMode = 'host-only';
        hcmAmController = false;
        if (hcmDesynced) return; // already solo, nothing to do

        const intent = hcmClassifyIntent();
        if (intent === 'live') return;          // EC-15: leave the guest alone on live
        if (intent === 'involuntary') {
            // EC-4 loop guard: only the silent auto snap-back is suppressed by the
            // cooldown — the deliberate dialog path below must still go through,
            // otherwise a second deliberate pause inside the cooldown window leaves
            // the user stuck paused with no UI (M-3).
            if (Date.now() < hcmSnapBackCooldownUntil || hcmDeferredSnapPending) return;
            // Buffering/ads/throttle — silently re-sync, no dialog spam.
            const video = findVideo();
            if (video && video.readyState >= 3 && !video.seeking) {
                // Ready now → snap immediately. Use the captured target if it's
                // usable, otherwise re-query+retry (host state may not be known yet)
                // so we never leave the guest silently stuck (consistent with the
                // deferred and "Stay in sync" paths).
                if (target && Number.isFinite(target.targetTime)) hcmSnapBackToHost(target);
                else hcmRequestHostSyncWithRetry();
            } else {
                hcmDeferredSnapBack();             // buffering → wait for ready, then snap once (#3)
            }
            return;
        }
        // Deliberate: offer the choice (Teleparty-style), default = snap back.
        hcmShowDesyncDialog(action, target);
    }

    // --- In-page UI (dialog + persistent desync badge) ---
    // Built with the DOM API (CSSOM .style is CSP-safe; inline style="" in innerHTML
    // is stripped by strict style-src on Netflix/YouTube/Disney+). Hosted in a
    // Shadow DOM so the page's CSS can't restyle or hide our controls.
    let hcmDialogHost = null;  // shadow host element for the dialog
    let hcmBadgeHost = null;   // shadow host element for the persistent badge
    let hcmBadgePending = false;  // retry flag for early-injection badge creation (L-4)

    function hcmEl(tag, css, text) {
        const el = document.createElement(tag);
        if (css) el.style.cssText = css;        // CSSOM assignment — not gated by CSP
        if (text != null) el.textContent = text;
        return el;
    }

    let hcmDialogKeyHandler = null;

    function hcmRemoveDialog() {
        // Cancel any pending auto-stay timer so a replaced dialog's stale closure
        // can't later remove its successor / snap to an outdated target (H-4).
        if (hcmDialogTimer) { clearTimeout(hcmDialogTimer); hcmDialogTimer = null; }
        if (hcmDialogKeyHandler) {
            document.removeEventListener('keydown', hcmDialogKeyHandler, true);
            hcmDialogKeyHandler = null;
        }
        if (hcmDialogHost) { hcmDialogHost.remove(); hcmDialogHost = null; }
    }

    function hcmShowDesyncDialog(action, target) {
        if (!document.body) { hcmSnapBackToHost(target); return; }
        hcmRemoveDialog();
        const host = hcmEl('div', 'all:initial');
        const root = host.attachShadow({ mode: 'open' });

        const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        const wrap = hcmEl('div', `position:fixed;z-index:2147483647;left:50%;bottom:32px;transform:translateX(-50%) translateY(${reduceMotion ? '0' : '10px'});opacity:${reduceMotion ? '1' : '0'};transition:opacity 180ms cubic-bezier(0.22,1,0.36,1),transform 180ms cubic-bezier(0.22,1,0.36,1);background:#212a17;color:#f4f2ea;font:14px/1.4 system-ui,sans-serif;padding:16px 18px;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.45);max-width:360px;border:1px solid #2f3625`);
        wrap.setAttribute('role', 'dialog');
        const title = hcmEl('div', 'font-weight:600;margin-bottom:6px', hcmStrings.title);
        title.id = 'koalasync-hcm-dialog-title';
        wrap.setAttribute('aria-labelledby', title.id);
        const body = hcmEl('div', 'margin-bottom:12px;color:#bcb7a9', hcmStrings.body);
        const btnRow = hcmEl('div', 'display:flex;gap:8px;justify-content:flex-end');
        const soloBtn = hcmEl('button', 'background:#2f3625;color:#f4f2ea;border:0;padding:8px 12px;border-radius:8px;cursor:pointer;transition:background-color 140ms ease,transform 90ms ease', hcmStrings.solo);
        soloBtn.type = 'button';
        const stayBtn = hcmEl('button', 'background:#56ae6c;color:#0a1a0d;border:0;padding:8px 12px;border-radius:8px;cursor:pointer;font-weight:600;transition:background-color 140ms ease,transform 90ms ease', hcmStrings.stay);
        stayBtn.type = 'button';
        btnRow.append(soloBtn, stayBtn);
        wrap.append(title, body, btnRow);
        root.appendChild(wrap);
        document.body.appendChild(host);
        hcmDialogHost = host;
        if (!reduceMotion) {
            requestAnimationFrame(() => {
                wrap.style.opacity = '1';
                wrap.style.transform = 'translateX(-50%) translateY(0)';
            });
        }

        let settled = false;
        // Re-query the host's current position on click instead of using the
        // potentially stale target captured at HOST_BLOCKED time (M-1).
        const stay = () => {
            if (settled) return; settled = true; hcmRemoveDialog();
            hcmRequestHostSyncWithRetry();
        };
        const solo = () => { if (settled) return; settled = true; hcmRemoveDialog(); hcmEnterDesync(); };
        stayBtn.addEventListener('click', stay);
        soloBtn.addEventListener('click', solo);
        hcmDialogKeyHandler = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            stay();
        };
        document.addEventListener('keydown', hcmDialogKeyHandler, true);
        // EC-18: if the user ignores the prompt, default to staying in sync.
        hcmDialogTimer = setTimeout(() => { if (!settled) stay(); }, 8000);
    }

    function hcmEnterDesync() {
        hcmDesynced = true;
        reportLog('Host-only: you chose to watch on your own (desynced)', 'warn');
        // Notify background so it can relay our desynced state to the host via
        // heartbeats — the host's UI then knows we're not following commands
        // instead of appearing silently un-ACK'd.
        runtimeMessage({ type: 'HCM_DESYNC_STATE', desynced: true }).catch(() => {});
        hcmShowBadge();
    }

    function hcmExitDesync() {
        const wasDesynced = hcmDesynced;
        hcmDesynced = false;
        hcmRemoveBadge();
        if (wasDesynced) {
            runtimeMessage({ type: 'HCM_DESYNC_STATE', desynced: false }).catch(() => {});
        }
        // Resync to the host's current position (retries if host state not yet known).
        hcmRequestHostSyncWithRetry();
        reportLog('Host-only: resynced with the host', 'info');
    }

    function hcmShowBadge() {
        if (hcmBadgeHost) return;
        if (!document.body) {
            // Body not ready yet (very early injection). Defer until DOMReady,
            // otherwise the desynced user silently never sees the badge (L-4).
            if (!hcmBadgePending) {
                hcmBadgePending = true;
                const retry = () => {
                    hcmBadgeDomReadyHandler = null;
                    hcmBadgePending = false;
                    if (hcmDesynced && !hcmBadgeHost) hcmShowBadge();
                };
                if (document.readyState === 'loading') {
                    hcmBadgeDomReadyHandler = retry;
                    document.addEventListener('DOMContentLoaded', retry, { once: true });
                } else {
                    scheduleLifecycleTimeout(retry, 50);
                }
            }
            return;
        }
        const host = hcmEl('div', 'all:initial');
        const root = host.attachShadow({ mode: 'open' });
        const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        const b = hcmEl('button', `position:fixed;z-index:2147483646;right:16px;bottom:16px;background:#a84f22;color:#fff;border:0;font:13px/1.3 system-ui,sans-serif;padding:8px 12px;border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.4);cursor:pointer;display:flex;align-items:center;gap:8px;opacity:${reduceMotion ? '1' : '0'};transform:translateY(${reduceMotion ? '0' : '8px'});transition:opacity 180ms cubic-bezier(0.22,1,0.36,1),transform 180ms cubic-bezier(0.22,1,0.36,1)`);
        b.type = 'button';
        b.setAttribute('aria-label', `${hcmStrings.badge} - ${hcmStrings.resync}`);
        b.append(hcmEl('span', null, '● ' + hcmStrings.badge), hcmEl('span', 'text-decoration:underline', hcmStrings.resync));
        b.addEventListener('click', hcmExitDesync);
        root.appendChild(b);
        document.body.appendChild(host);
        hcmBadgeHost = host;
        if (!reduceMotion) {
            requestAnimationFrame(() => {
                b.style.opacity = '1';
                b.style.transform = 'translateY(0)';
            });
        }
    }

    function hcmRemoveBadge() {
        if (hcmBadgeHost) { hcmBadgeHost.remove(); hcmBadgeHost = null; }
    }

    function hcmReset() {
        const wasDesynced = hcmDesynced;
        hcmDesynced = false;
        hcmDeferredSnapPending = false;
        hcmSnapBackCooldownUntil = 0; // don't let a stale cooldown swallow the next snap-back
        hcmBufferingUntil = 0;
        hcmRemoveDialog();
        hcmRemoveBadge();
        // If we were desynced, notify background so it stops reporting us as
        // desynced in heartbeats (otherwise the host's UI keeps showing the
        // stale Solo badge until the next state change).
        if (wasDesynced) {
            runtimeMessage({ type: 'HCM_DESYNC_STATE', desynced: false }).catch(() => {});
        }
    }

    function reportLog(message, level = 'info') {
        runtimeMessage({ type: 'LOG', message, level }).catch(() => {});
    }

    // --- Helper: find the best video element on the page ---
    // Ranks candidates by a fixed order of signals rather than a weighted sum,
    // so a disqualifying trait (no source, not rendered) can never be outvoted
    // by sheer size. See pickBestVideo for the order and the reasoning.
    function findVideo(root = document, depth = 0) {
        return pickBestVideo(collectVideoCandidates(root, depth));
    }

    function collectVideoCandidates(root = document, depth = 0, out = []) {
        for (const video of root.querySelectorAll('video')) out.push(video);

        // Scan likely media hosts even when light-DOM videos exist; many players
        // expose a tiny preview/ad video outside Shadow DOM and the real player inside.
        const potentialHosts = root.querySelectorAll('[id*="player" i], [class*="player" i], [id*="video" i], [class*="video" i], [id*="media" i], [class*="media" i], [id*="stream" i], [class*="stream" i], ytd-player, netflix-player, emby-player, jellyfin-player, video-player');
        for (const el of potentialHosts) {
            if (el.shadowRoot) collectVideoCandidates(el.shadowRoot, depth, out);
        }

        // Same-origin player frames (jkanime.net and similar) keep the real
        // <video> inside a first-party iframe, so the top document has none.
        // Cross-origin frames throw on contentDocument (or return null) and are
        // unreachable from here, so they are skipped.
        if (depth < 3) {
            for (const frame of root.querySelectorAll('iframe, frame')) {
                let frameDoc = null;
                try { frameDoc = frame.contentDocument; } catch (_e) { frameDoc = null; }
                if (!frameDoc || typeof frameDoc.querySelectorAll !== 'function') continue;
                collectVideoCandidates(frameDoc, depth + 1, out);
            }
        }

        return out;
    }

    function getElementRenderBox(element) {
        try {
            if (typeof element.getBoundingClientRect === 'function') {
                const rect = element.getBoundingClientRect();
                return {
                    width: Math.max(0, Number(rect.width) || 0),
                    height: Math.max(0, Number(rect.height) || 0),
                    top: Number(rect.top) || 0,
                    right: Number(rect.right) || 0,
                    bottom: Number(rect.bottom) || 0,
                    left: Number(rect.left) || 0
                };
            }
        } catch (_e) { /* detached element */ }
        const width = Math.max(0, Number(element.offsetWidth) || 0);
        const height = Math.max(0, Number(element.offsetHeight) || 0);
        return { width, height, top: 0, right: width, bottom: height, left: 0 };
    }

    function elementStylesAllowRendering(element) {
        let current = element;
        while (current) {
            try {
                const view = current.ownerDocument?.defaultView;
                const style = view?.getComputedStyle?.(current);
                if (style && (style.display === 'none'
                    || style.visibility === 'hidden'
                    || Number(style.opacity) === 0)) {
                    return false;
                }
                // `display: contents` deliberately gives the wrapper no box, so
                // Chromium reports the wrapper itself as not visible even while
                // its children are fully rendered. Crunchyroll's player layout
                // uses exactly that shape. The explicit CSS checks above still
                // reject genuinely hidden ancestors; skip only this boxless
                // wrapper case when walking up from the video.
                if (style?.display !== 'contents'
                    && typeof current.checkVisibility === 'function'
                    && !current.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
                    return false;
                }
            } catch (_e) { /* use geometry when style inspection is unavailable */ }
            const parent = current.parentElement;
            if (parent) {
                current = parent;
                continue;
            }
            try { current = current.getRootNode?.().host || null; } catch (_e) { current = null; }
        }
        return true;
    }

    function isElementRendered(element) {
        if (!element || !elementStylesAllowRendering(element)) return false;
        const rect = getElementRenderBox(element);
        if (rect.width <= 0 || rect.height <= 0) return false;
        const view = element.ownerDocument?.defaultView;
        const viewportWidth = Number(view?.innerWidth);
        const viewportHeight = Number(view?.innerHeight);
        const scrollX = Number(view?.scrollX) || 0;
        const scrollY = Number(view?.scrollY) || 0;
        const scrollWidth = Number(element.ownerDocument?.documentElement?.scrollWidth);
        const scrollHeight = Number(element.ownerDocument?.documentElement?.scrollHeight);
        if (Number.isFinite(viewportWidth) && Number.isFinite(viewportHeight)
            && viewportWidth > 0 && viewportHeight > 0) {
            const layoutWidth = Number.isFinite(scrollWidth) && scrollWidth > 0
                ? Math.max(viewportWidth, scrollWidth)
                : viewportWidth;
            const layoutHeight = Number.isFinite(scrollHeight) && scrollHeight > 0
                ? Math.max(viewportHeight, scrollHeight)
                : viewportHeight;
            return rect.bottom + scrollY > 0
                && rect.right + scrollX > 0
                && rect.top + scrollY < layoutHeight
                && rect.left + scrollX < layoutWidth;
        }
        return true;
    }

    // Rendered size in CSS pixels. Intrinsic resolution (videoWidth) is
    // deliberately not used here: hidden preloads keep their intrinsic size.
    function getRenderedVideoArea(video) {
        if (!isVideoRendered(video)) return 0;
        const rect = getElementRenderBox(video);
        return rect.width * rect.height;
    }

    // Coarse size steps, so two players of roughly the same size tie and the
    // playback signal decides between them instead of a few stray pixels.
    function getVideoSizeBucket(video) {
        return Math.round(Math.sqrt(getRenderedVideoArea(video)) / 40);
    }

    function isVideoRendered(video) {
        if (!isElementRendered(video)) return false;
        // Same-origin videos may be discovered recursively from the top frame.
        // Their own box can remain non-zero while an ancestor iframe is hidden.
        let view = video.ownerDocument?.defaultView;
        const seen = new Set();
        while (view?.frameElement && !seen.has(view.frameElement)) {
            const frame = view.frameElement;
            seen.add(frame);
            if (!isElementRendered(frame)) return false;
            view = frame.ownerDocument?.defaultView;
        }
        return true;
    }

    function hasPlayableVideoSource(video) {
        if (video.currentSrc || video.src || video.srcObject) return true;
        // <source> children count before the browser has committed to one.
        return typeof video.querySelector === 'function' && !!video.querySelector('source[src]');
    }

    // Marketing hero pattern: silent, endlessly looping, no controls. Often the
    // largest video on the page and never the one two people sit down to watch.
    function isBackgroundVideo(video) {
        return !!video.loop && !!video.muted && !video.controls;
    }

    function isVideoPlaying(video) {
        return video.paused === false && video.ended !== true;
    }

    function isShortUncontrolledVideo(video) {
        return !video.controls
            && video.duration
            && isFinite(video.duration)
            && video.duration > 0
            && video.duration < 300;
    }

    // Highest priority first. Every signal is a plain number and they are
    // compared one after another, so an earlier signal is never traded off
    // against a later one. Mute state is intentionally absent: it is a viewer
    // preference, not evidence about which element is the real player.
    const VIDEO_RANKING_SIGNALS = [
        video => (hasPlayableVideoSource(video) ? 1 : 0),
        video => (isVideoRendered(video) ? 1 : 0),
        video => (isBackgroundVideo(video) ? 0 : 1),
        video => (isShortUncontrolledVideo(video) ? 0 : 1),
        video => (isVideoPlaying(video) ? 1 : 0),
        video => (video.controls ? 1 : 0),
        video => Number.isInteger(video.readyState) ? video.readyState : 0,
        video => (video.duration && isFinite(video.duration) ? video.duration : 0),
        video => getVideoSizeBucket(video)
    ];

    function compareVideoRanks(a, b) {
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
        }
        return 0;
    }

    // Ranking, not filtering: even an all-bad candidate set still yields the
    // least bad element, so this never returns null where a video exists.
    function pickBestVideo(candidates) {
        let best = null;
        let bestRank = null;
        for (const video of candidates) {
            if (!video || video.tagName !== 'VIDEO' || !isVideoRendered(video)) continue;
            const rank = VIDEO_RANKING_SIGNALS.map(signal => signal(video));
            if (!best || compareVideoRanks(rank, bestRank) > 0) {
                best = video;
                bestRank = rank;
            }
        }
        return best;
    }

    // Every document we can touch from here: this one plus same-origin frames.
    function collectSameOriginDocuments(doc = document, depth = 0, out = []) {
        out.push(doc);
        if (depth >= 3 || typeof doc.querySelectorAll !== 'function') return out;
        for (const frame of doc.querySelectorAll('iframe, frame')) {
            let frameDoc = null;
            try { frameDoc = frame.contentDocument; } catch (_e) { frameDoc = null; }
            if (!frameDoc || typeof frameDoc.querySelectorAll !== 'function') continue;
            collectSameOriginDocuments(frameDoc, depth + 1, out);
        }
        return out;
    }

    // --- Audio Processing Module ---
    const AUDIO_PRESETS = {
        recommended: { threshold: -24, ratio: 8, attack: 0.010, release: 0.300, knee: 15 },
        dynamicRange: { threshold: -18, ratio: 4, attack: 0.020, release: 0.200, knee: 10 },
        vocalEnhancement: { threshold: -12, ratio: 3, attack: 0.015, release: 0.150, knee: 5 },
        smooth: { threshold: -30, ratio: 1.5, attack: 0.030, release: 0.250, knee: 20 },
        custom: { threshold: -24, ratio: 12, attack: 0.003, release: 0.250, knee: 30 }
    };
    const DEFAULT_AUDIO_SETTINGS = {
        enabled: false,
        boostDb: 0,
        compressor: {
            enabled: false,
            preset: 'recommended',
            customParams: { ...AUDIO_PRESETS.custom }
        }
    };
    let audioCtx = null;
    let audioChains = new WeakMap();
    let currentAudioVideo = null;

    function normalizeBoostDb(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return DEFAULT_AUDIO_SETTINGS.boostDb;
        return Math.min(20, Math.max(0, Math.round(parsed * 2) / 2));
    }

    function mergeAudioSettings(settings = {}) {
        const safeSettings = settings && typeof settings === 'object' ? settings : {};
        return {
            ...DEFAULT_AUDIO_SETTINGS,
            ...safeSettings,
            boostDb: normalizeBoostDb(safeSettings.boostDb),
            compressor: {
                ...DEFAULT_AUDIO_SETTINGS.compressor,
                ...(safeSettings.compressor || {}),
                customParams: {
                    ...DEFAULT_AUDIO_SETTINGS.compressor.customParams,
                    ...(safeSettings.compressor?.customParams || {})
                }
            }
        };
    }

    function initAudioContext() {
        if (!audioCtx) {
            try {
                const AudioContextClass = window.AudioContext || window.webkitAudioContext;
                if (!AudioContextClass) return null;
                audioCtx = new AudioContextClass({ latencyHint: 'interactive' });
            } catch (e) {
                reportLog(`Audio Processing unavailable: ${e.message}`, 'warn');
                return null;
            }
        }
        if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => { reportLog('AudioContext resume failed - browser may need page interaction first', 'warn'); });
        }
        return audioCtx;
    }

    function closeAudioContext() {
        const closingContext = audioCtx;
        const retainedRoute = window.__koalaSyncAudioRoute;
        // createMediaElementSource() can only ever be called once per media
        // element. Closing the context while a route is bound would leave that
        // element permanently silent on the next setup (bfcache restore, brief
        // !video unmount, re-injected content script). Suspend instead and keep
        // the route so the same element can resume.
        if (closingContext && retainedRoute && retainedRoute.audioCtx === closingContext && retainedRoute.video) {
            if (closingContext.state === 'running') closingContext.suspend().catch(() => {});
            return;
        }
        if (audioCtx) {
            audioCtx.close().catch(() => {});
            audioCtx = null;
        }
        if (window.__koalaSyncAudioRoute?.audioCtx === closingContext) {
            delete window.__koalaSyncAudioRoute;
        }
        audioChains = new WeakMap();
        currentAudioVideo = null;
    }

    function setupAudioChain(videoEl) {
        if (audioChains.has(videoEl)) return audioChains.get(videoEl);
        // createMediaElementSource() can only ever be called once per element,
        // so a re-injected content script must adopt the route the previous
        // instance built. Rebuilding it would throw and leave the video silent
        // for the rest of the page's life.
        const retainedRoute = window.__koalaSyncAudioRoute;
        if (retainedRoute?.video === videoEl && retainedRoute.audioCtx && retainedRoute.chain) {
            audioCtx = retainedRoute.audioCtx;
            if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
            audioChains.set(videoEl, retainedRoute.chain);
            currentAudioVideo = videoEl;
            return retainedRoute.chain;
        }
        const ctx = initAudioContext();
        if (!ctx) return null;

        try {
            const src = ctx.createMediaElementSource(videoEl);
            const compressor = ctx.createDynamicsCompressor();
            const dryGain = ctx.createGain();
            const compGain = ctx.createGain();
            const outputGain = ctx.createGain();
            const limiter = ctx.createDynamicsCompressor();

            src.connect(dryGain);
            dryGain.connect(outputGain);
            src.connect(compressor);
            compressor.connect(compGain);
            compGain.connect(outputGain);
            outputGain.connect(limiter);
            limiter.connect(ctx.destination);

            dryGain.gain.value = 1;
            compGain.gain.value = 0;
            outputGain.gain.value = 1;
            limiter.threshold.value = 0;
            limiter.knee.value = 0;
            limiter.ratio.value = 20;
            limiter.attack.value = 0;
            limiter.release.value = 0.1;

            const chain = { compressor, dryGain, compGain, outputGain, limiter, active: false, signature: '' };
            audioChains.set(videoEl, chain);
            currentAudioVideo = videoEl;
            window.__koalaSyncAudioRoute = { video: videoEl, audioCtx: ctx, chain };
            return chain;
        } catch (e) {
            reportLog(`Audio Processing setup failed: ${e.message}`, 'warn');
            return null;
        }
    }

    function rampGain(node, value, t) {
        const current = node.gain.value;
        node.gain.cancelScheduledValues(t);
        node.gain.setValueAtTime(current, t);
        node.gain.linearRampToValueAtTime(value, t + 0.04);
    }

    function applyAudioBypass(videoEl) {
        const chain = audioChains.get(videoEl);
        if (!chain || !chain.active) return;
        const t = chain.dryGain.context.currentTime;
        rampGain(chain.dryGain, 1, t);
        rampGain(chain.compGain, 0, t);
        rampGain(chain.outputGain, 1, t);
        chain.limiter.threshold.setValueAtTime(0, t);
        chain.active = false;
        chain.signature = '';
        reportLog('Audio processing disabled', 'info');
    }

    function bypassCurrentAudioProcessing() {
        if (currentAudioVideo) applyAudioBypass(currentAudioVideo);
    }

    function applyAudioSettings(videoEl, settings) {
        const mergedSettings = mergeAudioSettings(settings);
        const compressorEnabled = mergedSettings.compressor?.enabled === true;
        const boostDb = normalizeBoostDb(mergedSettings.boostDb);
        if (!mergedSettings.enabled || (!compressorEnabled && boostDb === 0)) {
            applyAudioBypass(videoEl);
            return;
        }

        const chain = setupAudioChain(videoEl);
        if (!chain) return;

        if (compressorEnabled) {
            const cSettings = mergedSettings.compressor;
            const params = cSettings.preset === 'custom'
                ? cSettings.customParams
                : AUDIO_PRESETS[cSettings.preset] || AUDIO_PRESETS.recommended;

            chain.compressor.threshold.value = params.threshold ?? -24;
            chain.compressor.knee.value = params.knee ?? 15;
            chain.compressor.ratio.value = params.ratio ?? 8;
            chain.compressor.attack.value = params.attack ?? 0.010;
            chain.compressor.release.value = params.release ?? 0.300;
        }

        const t = chain.dryGain.context.currentTime;
        rampGain(chain.dryGain, compressorEnabled ? 0 : 1, t);
        rampGain(chain.compGain, compressorEnabled ? 1 : 0, t);
        rampGain(chain.outputGain, Math.pow(10, boostDb / 20), t);
        chain.limiter.threshold.setValueAtTime(boostDb > 0 ? -1 : 0, t);

        const signature = `${compressorEnabled ? 'compressor' : 'dry'}:${boostDb}`;
        if (chain.signature !== signature) {
            const boostLabel = boostDb > 0 ? ` + ${boostDb} dB boost` : '';
            reportLog(`Audio processing enabled (${compressorEnabled ? 'compressor' : 'boost only'}${boostLabel})`, 'info');
        }
        chain.signature = signature;
        chain.active = true;
    }

    // --- Episode Auto-Sync: Detection ---
    function getMediaTitle() {
        const meta = navigator.mediaSession && navigator.mediaSession.metadata;
        const primary = meta && typeof meta.title === 'string' && meta.title.trim() ? meta.title : null;
        if (primary && extractEpisodeId(primary)) return primary;
        // Fallback sources for SPA players (e.g. Emby, Jellyfin, Crunchyroll)
        // that put the SxxEyy / episode number in album, artist, or document.title.
        const fallbacks = [
            meta && meta.album,
            meta && meta.artist,
            typeof document !== 'undefined' ? document.title : null
        ];
        for (const candidate of fallbacks) {
            if (typeof candidate === 'string' && candidate.trim() && extractEpisodeId(candidate)) {
                return candidate.trim();
            }
        }
        return primary;
    }

    // Extract a canonical episode identifier from a title string.
    // Handles: S01E01, S1E1, S01 - E01, Season 1 Episode 1, "Folge 5", "Episode 5", "Ep. 5", "#5"
    // Returns null if no episode pattern found.
    // --- SHARED_EPISODE_UTILS_INJECT_START ---
    // This block is automatically replaced by /scripts/build-extension.cjs
    const EPISODE_WIRE_TITLE_LENGTH = 100;

    function toEpisodeWireTitle(title) {
        if (typeof title !== 'string' || title.length === 0) return null;
        return title.substring(0, EPISODE_WIRE_TITLE_LENGTH);
    }

    function extractEpisodeId(title) {
        if (!title || typeof title !== 'string') return null;
        const se = title.match(/S(?:eason\s*)?(\d+)[^a-zA-Z0-9]*E(?:pisode\s*)?(\d+)/i);
        if (se) return `S${String(se[1]).padStart(2, '0')}E${String(se[2]).padStart(2, '0')}`;
        const ep = title.match(/(?:Episode|Folge|Ep\.?|#)\s*(\d+)/i);
        if (ep) return `EP${String(ep[1]).padStart(3, '0')}`;
        return null;
    }

    function sameEpisode(titleA, titleB) {
        if (!titleA && !titleB) return true;
        if (!titleA || !titleB) return false;
        const idA = extractEpisodeId(titleA);
        const idB = extractEpisodeId(titleB);
        if (idA && idB) return idA === idB;
        if (idA || idB) return false;
        return titleA === titleB;
    }

    function episodeContext(title) {
        if (!title || typeof title !== 'string') return '';
        return title
            .replace(/S(?:eason\s*)?\d+[^a-zA-Z0-9]*E(?:pisode\s*)?\d+/ig, ' ')
            .replace(/(?:Episode|Folge|Ep\.?)\s*\d+|#\s*\d+/ig, ' ')
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, ' ')
            .trim();
    }

    // Transactional episode sync is deliberately stricter than ordinary playback
    // filtering: if both peers expose contextual text (episode/show name), require
    // it to agree so two unrelated S01E06 videos cannot cross-sync. Privacy-reduced
    // S/E-only titles still fall back to the canonical episode ID.
    function sameEpisodeStrict(titleA, titleB) {
        const wireTitleA = toEpisodeWireTitle(titleA);
        const wireTitleB = toEpisodeWireTitle(titleB);
        if (!sameEpisode(wireTitleA, wireTitleB)) return false;
        const contextA = episodeContext(wireTitleA);
        const contextB = episodeContext(wireTitleB);
        if (!contextA || !contextB || contextA === contextB) return true;
        const [shorter, longer] = contextA.length <= contextB.length
            ? [contextA, contextB]
            : [contextB, contextA];
        return shorter.length >= 4 && ` ${longer} `.includes(` ${shorter} `);
    }

    function sameEpisodeIdentity(localTitle, expectedTitle, expectedEpisodeId = null) {
        const normalizedExpectedId = typeof expectedEpisodeId === 'string'
            ? expectedEpisodeId.trim().toUpperCase().substring(0, 16)
            : null;
        if (normalizedExpectedId && extractEpisodeId(localTitle) !== normalizedExpectedId) return false;
        return sameEpisodeStrict(localTitle, expectedTitle);
    }
    // --- SHARED_EPISODE_UTILS_INJECT_END ---

    // Returns true only when we are CERTAIN the episodes differ.
    // Permissive: only blocks if BOTH titles have parseable IDs AND they differ.
    // Films, music, unparseable titles always pass through.
    function isDifferentEpisode(titleA, titleB) {
        if (!titleA || !titleB) return false; // Unknown → allow
        const idA = extractEpisodeId(titleA);
        const idB = extractEpisodeId(titleB);
        if (!idA || !idB) return false; // At least one unparseable → allow
        return idA !== idB;             // Both parseable → only block if different
    }
    function getEpisodeSource(video) {
        return video ? (video.currentSrc || video.src || null) : null;
    }

    function isNearEpisodeBoundary(video, current = getSyncCurrentTime(video)) {
        if (!video || current === null) return false;
        if (video.ended) return true;
        const duration = getSyncDuration(video);
        const boundaryWindow = Math.min(
            EPISODE_TRANSITION_END_WINDOW_SECONDS,
            Math.max(3, duration * 0.05)
        );
        return duration > 0 && current >= Math.max(0, duration - boundaryWindow);
    }

    function isAutomaticTerminalEvent(video, current = getSyncCurrentTime(video)) {
        if (!video || current === null) return false;
        if (video.ended) return true;
        const duration = getSyncDuration(video);
        return duration > 0
            && duration - current <= 1.5
            && hcmClassifyIntent() !== 'deliberate';
    }

    function clearEpisodeTransitionPoll() {
        if (!episodeTransitionPollTimer) return;
        clearTimeout(episodeTransitionPollTimer);
        episodeTransitionPollTimer = null;
    }

    function clearEpisodeTransitionCandidate({ commitCurrentTitle = false } = {}) {
        clearEpisodeTransitionPoll();
        episodeTransitionCandidate = null;
        if (commitCurrentTitle) {
            const title = getMediaTitle();
            if (title) lastKnownMediaTitle = title;
        }
    }

    function scheduleEpisodeTransitionPoll() {
        if (destroyed || pageSuspended || episodeTransitionPollTimer || !episodeTransitionCandidate) return;
        episodeTransitionPollTimer = setTimeout(() => {
            episodeTransitionPollTimer = null;
            if (destroyed || pageSuspended || !episodeTransitionCandidate) return;
            if (Date.now() >= episodeTransitionCandidate.deadlineAt) {
                const candidateVideo = episodeTransitionCandidate.video;
                const totalAge = Date.now() - episodeTransitionCandidate.startedAt;
                const stillLoading = candidateVideo
                    && candidateVideo.isConnected !== false
                    && (candidateVideo.readyState < 1
                        || candidateVideo.networkState === 2 /* NETWORK_LOADING */);
                // Do not silently drop transcoding/slow-start episode switches.
                if (stillLoading && totalAge < EPISODE_TRANSITION_CANDIDATE_MAX_MS) {
                    episodeTransitionCandidate.deadlineAt = Date.now() + EPISODE_TRANSITION_CANDIDATE_MS;
                    scheduleEpisodeTransitionPoll();
                    return;
                }
                clearEpisodeTransitionCandidate({ commitCurrentTitle: true });
                flushEpisodeTransitionQuarantine();
                return;
            }
            checkEpisodeTransition('poll');
            scheduleEpisodeTransitionPoll();
        }, EPISODE_TRANSITION_POLL_MS);
    }

    function ensureEpisodeTransitionCandidate(video, reason, {
        baselineSource = lastVideoSrc,
        nearBoundary = false,
        transitionLike = false,
        quarantineEvents = false
    } = {}) {
        if (!_autoSyncEnabled || !video || !lastKnownMediaTitle) return null;
        const source = getEpisodeSource(video);
        if (!episodeTransitionCandidate || episodeTransitionCandidate.video !== video) {
            clearEpisodeTransitionCandidate();
            episodeTransitionCandidate = {
                video,
                baselineTitle: lastKnownMediaTitle,
                baselineSource: baselineSource === undefined ? source : baselineSource,
                startedAt: Date.now(),
                deadlineAt: Date.now() + EPISODE_TRANSITION_CANDIDATE_MS,
                nearBoundary: nearBoundary === true,
                transitionLike: transitionLike === true,
                quarantineEvents: quarantineEvents === true || transitionLike === true,
                reason
            };
        } else {
            episodeTransitionCandidate.nearBoundary ||= nearBoundary === true;
            episodeTransitionCandidate.transitionLike ||= transitionLike === true;
            episodeTransitionCandidate.quarantineEvents ||= quarantineEvents === true || transitionLike === true;
            episodeTransitionCandidate.reason = reason || episodeTransitionCandidate.reason;
        }
        scheduleEpisodeTransitionPoll();
        return episodeTransitionCandidate;
    }

    function discardEpisodeTransitionQuarantine() {
        const quarantine = episodeTransitionQuarantine;
        episodeTransitionQuarantine = null;
        if (quarantine?.timer) clearTimeout(quarantine.timer);
    }

    function checkEpisodeTransition(reason = 'signal') {
        const currentTitle = getMediaTitle();
        const video = findVideo();
        if (!video) return false;

        const current = getSyncCurrentTime(video);
        const source = getEpisodeSource(video);
        if (!lastKnownMediaTitle) {
            if (currentTitle) lastKnownMediaTitle = currentTitle;
            return false;
        }

        const candidate = episodeTransitionCandidate;
        const baselineTitle = candidate?.video === video
            ? candidate.baselineTitle
            : lastKnownMediaTitle;
        const baselineSource = candidate?.video === video
            ? candidate.baselineSource
            : lastVideoSrc;
        const titleChanged = !!currentTitle && !sameEpisode(currentTitle, baselineTitle);
        const sourceChanged = baselineSource !== undefined
            && !!baselineSource
            && !!source
            && source !== baselineSource;
        const nearBoundary = isNearEpisodeBoundary(video, current);
        const nearNewStart = current !== null && current < 5;
        const transitionSignal = titleChanged
            || sourceChanged
            || reason === 'source_changed'
            || reason === 'loadstart'
            || reason === 'emptied'
            || reason === 'loadeddata'
            || reason === 'player_changed'
            || candidate?.nearBoundary;

        if (transitionSignal) {
            const nextCandidate = ensureEpisodeTransitionCandidate(video, reason, {
                baselineSource,
                nearBoundary,
                transitionLike: titleChanged
                    || (sourceChanged && (nearNewStart || candidate?.nearBoundary === true)),
                quarantineEvents: titleChanged
                    || sourceChanged
                    || reason === 'player_changed'
                    || candidate?.nearBoundary === true
            });
            if (nextCandidate && nearNewStart
                && (sourceChanged || reason === 'loadeddata')
                && nextCandidate.nearBoundary) {
                nextCandidate.transitionLike = true;
            }
        }

        // Commit the title baseline only after the replacement is actually usable.
        // Allow resume points >= 5s when the canonical episode ID clearly changed
        // (common on Emby/Jellyfin/SPA players resuming or skipping intros).
        const currentEpisodeId = extractEpisodeId(currentTitle);
        const baselineEpisodeId = extractEpisodeId(baselineTitle);
        const distinctNewEpisodeId = currentEpisodeId !== null
            && baselineEpisodeId !== null
            && currentEpisodeId !== baselineEpisodeId;
        if (titleChanged
            && currentEpisodeId !== null
            && ((current !== null && current < 5) || distinctNewEpisodeId)
            && video.readyState >= 1) {
            lastKnownMediaTitle = currentTitle;
            clearEpisodeTransitionCandidate();
            discardEpisodeTransitionQuarantine();
            episodeTransitionNoiseVideo = video;
            episodeTransitionNoiseUntil = Date.now() + EPISODE_TRANSITION_QUARANTINE_MS;
            cancelPlayPauseCoalesce();
            if (seekDebounceTimer) {
                clearTimeout(seekDebounceTimer);
                seekDebounceTimer = null;
            }
            onEpisodeTransition(currentTitle);
            return true;
        }

        // Harmless metadata reformatting for the same canonical episode may update
        // the baseline. A genuinely different episode stays pending until ready.
        if (currentTitle && sameEpisode(currentTitle, baselineTitle)) {
            lastKnownMediaTitle = currentTitle;
        }
        return false;
    }

    function onEpisodeTransition(newTitle) {
        // Debounce: prevent duplicate fires from multiple signals
        if (episodeTransitionDebounce) return;
        episodeTransitionDebounce = setTimeout(() => {
            episodeTransitionDebounce = null;
        }, 2000);

        reportLog(`Episode transition detected: "${newTitle}"`, 'info');

        // EC-12: a new episode dissolves any solo/desync state — the guest rejoins
        // the room for the fresh content rather than staying stuck on the old one.
        if (hcmDesynced) hcmReset();

        // Do NOT pause here. We notify background.js first.
        // Background checks the setting; if enabled it creates a lobby
        // and sends back PAUSE_FOR_LOBBY so we only freeze if the feature is on.
        runtimeMessage({
            type: 'EPISODE_CHANGED',
            payload: { newTitle }
        }).catch(() => {});
    }
    function checkAndReportLobbyReady(expectedTitle) {

        const video = findVideo();

        const currentTitle = getMediaTitle();

        const current = video ? getSyncCurrentTime(video) : null;
        if (video && currentTitle && sameEpisode(currentTitle, expectedTitle)
            && current !== null && video.readyState >= 1) {
            if (current >= 5) {
                Promise.resolve(tryMediaAction(EVENTS.SEEK, { targetTime: 0 })).catch(() => {});
            }
            // Match! Pause at start and report ready.
            if (!video.paused) {
                Promise.resolve(tryMediaAction(EVENTS.PAUSE)).catch(() => {});
            }
            stopLobbyPoll();
            runtimeMessage({
                type: 'EPISODE_READY_LOCAL',
                payload: { title: currentTitle }
            }).catch(() => {});
            reportLog(`Episode lobby: Ready for "${currentTitle}"`, 'success');
            return true;
        }
        return false;
    }

    function startLobbyPoll(expectedTitle) {
        stopLobbyPoll();
        _pendingLobbyTitle = expectedTitle;

        // NOTE: Do NOT pause here. Three callers reach this function:
        // 1. PAUSE_FOR_LOBBY (initiator): already paused by that handler before calling us.
        // 2. EPISODE_LOBBY (non-initiator): peer may still be on the PREVIOUS episode — pausing
        //    would freeze them mid-episode. The pause happens inside checkAndReportLobbyReady()
        //    only once their title actually matches.
        // 3. CONTENT_BOOT recovery: same reasoning as (2).

        // Check immediately
        if (checkAndReportLobbyReady(expectedTitle)) return;
        maybeAutoAdvanceEmbyUpNext(expectedTitle, null, `legacy:${expectedTitle}`);

        // Poll every 2 seconds — no log spam, internal only
        lobbyPollTimer = setInterval(() => {
            if (checkAndReportLobbyReady(expectedTitle)) return;
            maybeAutoAdvanceEmbyUpNext(expectedTitle, null, `legacy:${expectedTitle}`);
        }, 2000);
    }


    function stopLobbyPoll() {
        _pendingLobbyTitle = null;
        if (embyAutoNextClickedKey?.startsWith('legacy:')) {
            embyAutoNextClickedKey = null;
        }
        if (lobbyPollTimer) {
            clearInterval(lobbyPollTimer);
            lobbyPollTimer = null;
        }
    }

    function isEpisodeSyncV2Current(state) {
        return !destroyed
            && episodeSyncV2State === state
            && state.generation === episodeSyncV2Generation;
    }

    function stopEpisodeSyncV2Poll() {
        if (episodeSyncV2PollTimer) {
            clearInterval(episodeSyncV2PollTimer);
            episodeSyncV2PollTimer = null;
        }
    }

    async function reportEpisodeSyncV2Local(state, phase, reason = null) {
        if (!isEpisodeSyncV2Current(state) || state.reportInFlight) return false;
        state.reportInFlight = true;
        try {
            const response = await runtimeMessage({
                type: 'EPISODE_SYNC_V2_LOCAL',
                transactionId: state.transactionId,
                phase,
                reason,
                payload: { title: getMediaTitle() }
            });
            if (!isEpisodeSyncV2Current(state)) return false;
            if (response?.status === 'sent') {
                if (phase === 'loaded') state.loadedReported = true;
                if (phase === 'prepared') state.preparedReported = true;
                return true;
            }
            return false;
        } finally {
            if (isEpisodeSyncV2Current(state)) state.reportInFlight = false;
        }
    }

    function retryEpisodeSyncV2Report(state, phase, reason = null) {
        if (!isEpisodeSyncV2Current(state) || state.reportRetryScheduled) return;
        if (Number.isFinite(state.deadlineAt) && Date.now() >= state.deadlineAt) return;
        state.reportRetryScheduled = true;
        scheduleLifecycleTimeout(async () => {
            if (!isEpisodeSyncV2Current(state)) return;
            state.reportRetryScheduled = false;
            const sent = await reportEpisodeSyncV2Local(state, phase, reason);
            if (!sent) retryEpisodeSyncV2Report(state, phase, reason);
        }, 750);
    }

    async function clearEpisodeSyncV2Content({ resume = false, manualAction = false } = {}) {
        const state = episodeSyncV2State;
        if (!state) return;
        episodeSyncV2Generation++;
        episodeSyncV2State = null;
        stopEpisodeSyncV2Poll();
        state.manualAction = state.manualAction || manualAction;
        const video = state.video;
        const mayResume = resume
            && state.pausedByTransaction
            && state.wasPlayingBeforePrepare
            && !state.manualAction
            && video
            && video === findVideo()
            && video.isConnected !== false
            && sameEpisodeIdentity(getMediaTitle(), state.expectedTitle, state.expectedEpisodeId)
            && video.paused;
        if (mayResume) {
            const resumed = await tryMediaAction(EVENTS.PLAY);
            if (!resumed) reportLog('Episode Sync v2: could not restore pre-transaction playback', 'warn');
        }
    }

    function checkEpisodeSyncV2Loaded(state) {
        if (!isEpisodeSyncV2Current(state) || state.phase !== 'lobby' || state.loadedReported) return;
        const video = findVideo();
        const title = getMediaTitle();
        const matches = video
            && title
            && sameEpisodeIdentity(title, state.expectedTitle, state.expectedEpisodeId)
            && video.readyState >= 3
            && getSyncCurrentTime(video) !== null;
        if (!matches) {
            state.loadCandidateVideo = null;
            state.loadCandidateAt = 0;
            maybeAutoAdvanceEmbyUpNext(state.expectedTitle, state.expectedEpisodeId, `v2:${state.transactionId}`);
            return;
        }
        if (state.loadCandidateVideo !== video) {
            state.loadCandidateVideo = video;
            state.loadCandidateAt = Date.now();
            return;
        }
        if (Date.now() - state.loadCandidateAt < 500) return;
        reportEpisodeSyncV2Local(state, 'loaded').then(sent => {
            if (!sent) return;
            reportLog(`Episode Sync v2: loaded "${title}"`, 'success');
            // Pause locally once loaded in the lobby so the first peer waits for
            // everyone else instead of continuing solo while the lobby is open.
            if (isEpisodeSyncV2Current(state) && state.phase === 'lobby' && !video.paused && !state.pausedByTransaction) {
                state.video = video;
                state.wasPlayingBeforePrepare = true;
                state.programmaticPausePending = true;
                Promise.resolve(tryMediaAction(EVENTS.PAUSE)).then(paused => {
                    if (!isEpisodeSyncV2Current(state)) return;
                    if (paused) {
                        state.pausedByTransaction = true;
                    } else {
                        state.programmaticPausePending = false;
                    }
                }).catch(() => {
                    if (isEpisodeSyncV2Current(state)) state.programmaticPausePending = false;
                });
            }
        }).catch(() => {});
    }

    function startEpisodeSyncV2Lobby(transaction) {
        if (!transaction?.transactionId || !transaction.expectedTitle) return;
        // Any held source-swap media events predate the relay-owned transaction.
        // They are transition noise, not a newer intent that may cancel the lobby.
        discardEpisodeTransitionQuarantine();
        cancelPlayPauseCoalesce();
        if (seekDebounceTimer) {
            clearTimeout(seekDebounceTimer);
            seekDebounceTimer = null;
        }
        if (episodeSyncV2State?.transactionId === transaction.transactionId) {
            episodeSyncV2State.phase = 'lobby';
            episodeSyncV2State.expectedEpisodeId = typeof transaction.expectedEpisodeId === 'string'
                ? transaction.expectedEpisodeId
                : episodeSyncV2State.expectedEpisodeId;
            episodeSyncV2State.deadlineAt = Number.isFinite(transaction.deadlineAt)
                ? transaction.deadlineAt
                : episodeSyncV2State.deadlineAt;
            return;
        }
        clearEpisodeSyncV2Content({ resume: true }).catch(() => {});
        episodeSyncV2Generation++;
        episodeSyncV2State = {
            transactionId: transaction.transactionId,
            expectedTitle: transaction.expectedTitle,
            expectedEpisodeId: typeof transaction.expectedEpisodeId === 'string'
                ? transaction.expectedEpisodeId
                : null,
            phase: 'lobby',
            generation: episodeSyncV2Generation,
            loadedReported: false,
            preparedReported: false,
            reportInFlight: false,
            reportRetryScheduled: false,
            deadlineAt: Number.isFinite(transaction.deadlineAt) ? transaction.deadlineAt : null,
            loadCandidateVideo: null,
            loadCandidateAt: 0,
            video: null,
            wasPlayingBeforePrepare: false,
            pausedByTransaction: false,
            manualAction: false,
            programmaticPausePending: false,
            programmaticSeekPending: false,
            prepareStarted: false,
            executePromise: null,
            executeResult: null
        };
        stopEpisodeSyncV2Poll();
        checkEpisodeSyncV2Loaded(episodeSyncV2State);
        episodeSyncV2PollTimer = setInterval(() => {
            if (episodeSyncV2State) checkEpisodeSyncV2Loaded(episodeSyncV2State);
        }, 500);
    }

    function waitForEpisodeSyncV2Stable(state, video, targetTime = 0, timeoutMs = 12000) {
        return new Promise(resolve => {
            const startedAt = Date.now();
            let stableSince = 0;
            const timer = setInterval(() => {
                const current = getSyncCurrentTime(video);
                const ready = isEpisodeSyncV2Current(state)
                    && state.phase === 'prepare'
                    && video === findVideo()
                    && video.isConnected !== false
                    && sameEpisodeIdentity(getMediaTitle(), state.expectedTitle, state.expectedEpisodeId)
                    && video.paused
                    && !video.seeking
                    && video.readyState >= 3
                    && current !== null
                    && Math.abs(current - targetTime) < EPISODE_SYNC_V2_KEYFRAME_TOLERANCE_SECONDS;
                if (ready) {
                    if (!stableSince) stableSince = Date.now();
                    if (Date.now() - stableSince >= EPISODE_SYNC_V2_STABILITY_MS) {
                        clearInterval(timer);
                        seekPollTimers.delete(timer);
                        resolve(true);
                    }
                } else {
                    stableSince = 0;
                }
                if (!isEpisodeSyncV2Current(state) || Date.now() - startedAt >= timeoutMs) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(false);
                }
            }, 100);
            seekPollTimers.add(timer);
        });
    }

    async function prepareEpisodeSyncV2(transaction) {
        if (!transaction?.transactionId || !transaction.expectedTitle) return;
        if (!episodeSyncV2State || episodeSyncV2State.transactionId !== transaction.transactionId) {
            startEpisodeSyncV2Lobby({ ...transaction, phase: 'lobby' });
        }
        const state = episodeSyncV2State;
        if (!state || state.transactionId !== transaction.transactionId) return;
        if (typeof transaction.expectedEpisodeId === 'string') {
            state.expectedEpisodeId = transaction.expectedEpisodeId;
        }
        state.deadlineAt = Number.isFinite(transaction.deadlineAt) ? transaction.deadlineAt : state.deadlineAt;
        if (state.prepareStarted) return;
        stopEpisodeSyncV2Poll();
        state.phase = 'prepare';
        state.prepareStarted = true;
        const video = findVideo();
        const currentTitle = getMediaTitle();
        if (!video || !currentTitle
            || !sameEpisodeIdentity(currentTitle, state.expectedTitle, state.expectedEpisodeId)) {
            if (!await reportEpisodeSyncV2Local(state, 'failed', 'episode_mismatch')) {
                retryEpisodeSyncV2Report(state, 'failed', 'episode_mismatch');
            }
            return;
        }
        state.video = video;
        state.wasPlayingBeforePrepare = !video.paused;
        if (!video.paused) {
            state.programmaticPausePending = true;
            const paused = await tryMediaAction(EVENTS.PAUSE);
            if (!isEpisodeSyncV2Current(state)) return;
            state.pausedByTransaction = paused === true;
            if (!paused) {
                state.programmaticPausePending = false;
                if (!await reportEpisodeSyncV2Local(state, 'failed', 'pause_failed')) {
                    retryEpisodeSyncV2Report(state, 'failed', 'pause_failed');
                }
                return;
            }
        }
        const current = getSyncCurrentTime(video);
        if (current === null || Math.abs(current) >= 0.25) {
            state.programmaticSeekPending = true;
            const sought = await tryMediaAction(EVENTS.SEEK, { targetTime: 0 });
            if (!isEpisodeSyncV2Current(state)) return;
            if (!sought) {
                state.programmaticSeekPending = false;
                if (!await reportEpisodeSyncV2Local(state, 'failed', 'seek_failed')) {
                    retryEpisodeSyncV2Report(state, 'failed', 'seek_failed');
                }
                return;
            }
        }
        const stable = await waitForEpisodeSyncV2Stable(state, video, 0);
        if (isEpisodeSyncV2Current(state)) state.programmaticSeekPending = false;
        if (!isEpisodeSyncV2Current(state)) return;
        if (!stable) {
            if (!await reportEpisodeSyncV2Local(state, 'failed', 'stability_timeout')) {
                retryEpisodeSyncV2Report(state, 'failed', 'stability_timeout');
            }
            return;
        }
        if (await reportEpisodeSyncV2Local(state, 'prepared')) {
            reportLog(`Episode Sync v2: prepared "${currentTitle}"`, 'success');
        } else {
            retryEpisodeSyncV2Report(state, 'prepared');
        }
    }

    function failEpisodeSyncV2ForManualAction(action) {
        const state = episodeSyncV2State;
        if (!state || state.phase !== 'prepare') return;
        state.manualAction = true;
        reportEpisodeSyncV2Local(state, 'failed', `user_${action}`).catch(() => {});
        clearEpisodeSyncV2Content({ manualAction: true }).catch(() => {});
    }

    function executeEpisodeSyncV2(transaction) {
        const state = episodeSyncV2State;
        if (!state || state.transactionId !== transaction.transactionId) {
            return Promise.resolve({ status: 'failed_execute', reason: 'stale_transaction' });
        }
        if (state.executeResult) return Promise.resolve(state.executeResult);
        if (state.executePromise) return state.executePromise;

        const video = state.video || findVideo();
        const current = video ? getSyncCurrentTime(video) : null;
        const canExecute = video
            && state.phase === 'prepare'
            && video === findVideo()
            && video.isConnected !== false
            && sameEpisodeIdentity(getMediaTitle(), state.expectedTitle, state.expectedEpisodeId)
            && video.paused
            && !video.seeking
            && video.readyState >= 3
            && current !== null
            && Math.abs(current) < EPISODE_SYNC_V2_KEYFRAME_TOLERANCE_SECONDS;
        if (!canExecute) {
            state.executeResult = { status: 'failed_execute', reason: 'prepared_state_changed' };
            return Promise.resolve(state.executeResult);
        }

        state.executePromise = Promise.resolve(tryMediaAction(EVENTS.PLAY)).then(applied => {
            if (!isEpisodeSyncV2Current(state)) {
                return { status: 'failed_execute', reason: 'stale_transaction' };
            }
            if (!applied) {
                reportLog('Episode Sync v2 execute could not start playback', 'warn');
                state.executeResult = { status: 'failed_execute', reason: 'play_failed' };
                return state.executeResult;
            }
            scheduleProactiveHeartbeat();
            state.executeResult = { status: 'executed' };
            return state.executeResult;
        }).catch(error => {
            reportLog(`Episode Sync v2 execute failed: ${error.message}`, 'warn');
            if (isEpisodeSyncV2Current(state)) {
                state.executeResult = { status: 'failed_execute', reason: 'play_failed' };
                return state.executeResult;
            }
            return { status: 'failed_execute', reason: 'stale_transaction' };
        }).finally(() => {
            if (isEpisodeSyncV2Current(state)) state.executePromise = null;
        });
        return state.executePromise;
    }

    /**
     * Returns the registered site-specific player control adapters.
     */
    function getPlayerActionFixes() {
        return [
            {
                name: 'youtube-player-buttons',
                urls: ['youtube.com'],
                playPauseButtonSelector: '.ytp-play-button'
            },
            {
                name: 'twitch-player-buttons',
                urls: ['twitch.tv'],
                playPauseButtonSelector: '[data-a-target="player-play-pause-button"]'
            },
            // Apple TV+ re-pauses video.play() within milliseconds (its MediaKit
            // controller rejects playback it did not initiate, see issue #51), so
            // drive the player's own controls instead of the native HTML5 API.
            {
                name: 'appletv-player-buttons',
                urls: ['tv.apple.com'],
                playButtonSelector: '.playback-play__play',
                pauseButtonSelector: '.playback-play__pause'
            }
        ];
    }

    /**
     * Resolves the player-action adapter matching the current page hostname.
     */
    function getActivePlayerActionFix() {
        return getPlayerActionFixes().find(fix => matchesPlayerUrls(fix.urls)) || null;
    }

    // --- Apple TV+ post-play watchdog (issue #51) ---
    // The Apple player may silently re-pause a programmatic start (its MediaKit
    // controller rejects playback it did not initiate). That rejection emits a
    // `pause` event that must not be relayed, and the command must not be ACKed
    // unless playback actually stuck. The watchdog observes the element for a
    // bounded window after a dispatched play and resolves true only if the
    // player is still playing at window end — or a user pause is observed
    // after playback started, which still confirms the start.
    const APPLE_PLAY_WATCHDOG_WINDOW_MS = 1000;
    let applePlayWatchdog = null; // { video, cmdId, startedAt, sawPlayEvent, timer, settle, resolve }

    /**
     * Generates a short local correlation ID for command trace logs.
     */
    function newCorrelationId() {
        return Math.random().toString(36).slice(2, 8);
    }

    /**
     * Normalizes an untrusted peer/log token into a bounded single-line string.
     */
    function sanitizeLogToken(value, fallback = '-') {
        if (value === undefined || value === null || value === '') return fallback;
        const clean = String(value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
        return clean || fallback;
    }

    /**
     * Verifies that a DOM button element is attached, enabled, and rendered.
     */
    function isButtonOperable(button) {
        if (!button) return false;
        if (typeof button.getClientRects === 'function' && button.getClientRects().length === 0) return false;
        if (button.disabled) return false;
        if (typeof button.getAttribute === 'function' && button.getAttribute('aria-disabled') === 'true') return false;
        try {
            if (typeof window !== 'undefined' && window.getComputedStyle) {
                const style = window.getComputedStyle(button);
                if (style.display === 'none' || style.visibility === 'hidden') return false;
            }
        } catch (_e) { /* element detached mid-check */ }
        return true;
    }

    /**
     * Starts a bounded post-play observation window for Apple TV+ play actions.
     */
    function startApplePlayWatchdog(video, cmdId) {
        cancelApplePlayWatchdog('superseded_by_dispatch');
        let settled = false;
        const watchdog = { video, cmdId, startedAt: Date.now(), sawPlayEvent: false, timer: null, settle: null, resolve: null };
        watchdog.settle = applied => {
            if (settled) return;
            settled = true;
            if (watchdog.timer !== null) {
                clearTimeout(watchdog.timer);
                lifecycleTimeouts.delete(watchdog.timer);
                watchdog.timer = null;
            }
            watchdog.resolve(applied);
            if (applePlayWatchdog === watchdog) applePlayWatchdog = null;
        };
        watchdog.timer = scheduleLifecycleTimeout(() => {
            if (settled) return;
            watchdog.timer = null;
            const stillPlaying = video.isConnected !== false && !video.paused;
            watchdog.settle(stillPlaying);
            const outcome = stillPlaying ? 'confirmed' : (watchdog.sawPlayEvent ? 'ended_after_play' : 'no_playback');
            reportLog(`[Cmd ${cmdId}] [ApplePlay] watchdog window closed: ${outcome}`, stillPlaying ? 'info' : 'warn');
        }, APPLE_PLAY_WATCHDOG_WINDOW_MS);
        applePlayWatchdog = watchdog;
        return new Promise(resolve => { watchdog.resolve = resolve; });
    }

    /**
     * Cancels an active Apple TV+ play watchdog and settles its promise to false.
     */
    function cancelApplePlayWatchdog(reason) {
        const watchdog = applePlayWatchdog;
        if (!watchdog) return;
        watchdog.settle(false);
        reportLog(`[Cmd ${watchdog.cmdId}] [ApplePlay] watchdog stopped (${reason})`, 'info');
    }

    /**
     * Records that actual media playback (`playing`) began during the watchdog window.
     */
    function noteApplePlayEvent(video) {
        const watchdog = applePlayWatchdog;
        if (watchdog && watchdog.video === video) watchdog.sawPlayEvent = true;
    }

    /**
     * Gates `play` event relay for the full Apple TV+ watchdog window while
     * preserving relay of newer user-gesture events.
     */
    function consumeApplePlayEcho(video) {
        const watchdog = applePlayWatchdog;
        if (!watchdog || watchdog.video !== video) return false;
        _clearSuppress('playing');
        if (hcmLastUserGestureAt > watchdog.startedAt) {
            cancelApplePlayWatchdog('user_play_during_window');
            return false;
        }
        return true;
    }

    /**
     * Classifies a `pause` event during the Apple TV+ play watchdog window.
     * Returns true when the pause is an automatic pre-playback rejection artifact
     * that must be suppressed.
     */
    function consumeApplePlayRejection(video) {
        const watchdog = applePlayWatchdog;
        if (!watchdog || watchdog.video !== video) return false;
        if (hcmLastUserGestureAt > watchdog.startedAt) {
            // Real user input after the dispatch: this pause is the user's —
            // relay it. The play counts as applied only if playback had started.
            watchdog.settle(watchdog.sawPlayEvent);
            reportLog(`[Cmd ${watchdog.cmdId}] [ApplePlay] user pause during watchdog window - relaying`, 'info');
            return false;
        }
        if (watchdog.sawPlayEvent) {
            // Playback had started; a stop without user input is still a real
            // state change for the room. Keep the watchdog open until window
            // end so CMD_ACK depends on the actual settled player state.
            reportLog(`[Cmd ${watchdog.cmdId}] [ApplePlay] stop after confirmed playback - relaying`, 'info');
            return false;
        }
        // Pause before any playback inside the window: the rejection artifact.
        // The watchdog keeps running — a delayed start may still arrive.
        reportLog(`[Cmd ${watchdog.cmdId}] [ApplePlay] auto-pause artifact suppressed (no playback observed yet)`, 'info');
        return true;
    }

    /**
     * Applies a play/pause/seek command through a site-specific player adapter.
     * Returns false when unhandled/failed, true on synchronous completion, or a
     * Promise<boolean> when post-play watchdog confirmation is required.
     */
    function tryPlayerActionFix(fix, action, video, data, meta) {
        if (!fix) return false;
        const cmdId = (meta && meta.cmdId) || newCorrelationId();

        // Toggle players (YouTube, Twitch) expose one play/pause button; players
        // with separate buttons (Apple TV+) expose both and keep native seeking.
        const toggleSelector = fix.playPauseButtonSelector || null;
        if (action === EVENTS.SEEK) {
            if (!toggleSelector) return false;
            const seekButton = document.querySelector(toggleSelector);
            if (!seekButton) return false;
            seekVideo(video, data.targetTime, data.delta);
            return true;
        }

        const selector = toggleSelector
            || (action === EVENTS.PLAY ? fix.playButtonSelector : null)
            || (action === EVENTS.PAUSE ? fix.pauseButtonSelector : null);
        if (!selector) return false;
        const button = document.querySelector(selector);
        if (!button) {
            if (!toggleSelector) {
                reportLog(`[Cmd ${cmdId}] [ApplePlay] ${action} control not found (${selector}) - player UI may have changed`, 'warn');
            }
            return false;
        }

        const isCurrentlyPlaying = !video.paused;
        const stateChanged = (action === EVENTS.PLAY && !isCurrentlyPlaying) || (action === EVENTS.PAUSE && isCurrentlyPlaying);
        if (!stateChanged) return true;

        // A detached or hidden control still matches the selector but its click
        // is a no-op — detect that instead of dispatching an ineffective action.
        if (!toggleSelector && !isButtonOperable(button)) {
            reportLog(`[Cmd ${cmdId}] [ApplePlay] ${action} control present but not operable (${selector})`, 'warn');
            return false;
        }

        _setSuppress(action === EVENTS.PLAY ? 'playing' : 'paused');
        if (action === EVENTS.PLAY) videoKnownPlaying = true;
        else if (action === EVENTS.PAUSE) videoKnownPlaying = false;
        button.click();
        // A dispatched play on a separate-button player only counts as applied
        // once the watchdog confirms playback actually stuck (issue #51).
        if (!toggleSelector && action === EVENTS.PLAY) {
            return startApplePlayWatchdog(video, cmdId);
        }
        return true;
    }

    /**
     * Executes a media action via page API bridge, site control adapter, or
     * native HTML5 fallback.
     */
    function tryMediaAction(action, data, meta) {
        const video = findVideo();
        if (!video) return false;
        if (action !== EVENTS.PLAY) {
            cancelApplePlayWatchdog('superseded_by_action');
        }

        if (action === EVENTS.SEEK) {
            const target = data ? (data.targetTime !== undefined ? data.targetTime : data.currentTime) : undefined;
            if (!Number.isFinite(target)) {
                reportLog(`Media Action Error: Invalid seek payload - ${JSON.stringify(data)}`, 'error');
                return false;
            }
            data = { ...data, targetTime: target };
        }

        if (action === EVENTS.PLAY) videoKnownPlaying = true;
        else if (action === EVENTS.PAUSE) videoKnownPlaying = false;

        try {
            if (pageApiActionRequired(action)) {
                const suppression = action === EVENTS.PLAY ? 'playing'
                    : (action === EVENTS.PAUSE ? 'paused' : 'seek');
                // The page-API bridge can take longer than the 300ms native
                // suppress window (controller round-trip, ad/player state).
                // Keep suppression armed until the event arrives or the bridge
                // timeout elapses so the remote action cannot echo back.
                _setSuppress(suppression, PAGE_API_ACTION_TIMEOUT_MS + 500);
                const targetTime = action === EVENTS.SEEK ? data.targetTime : null;
                // Page-API seeks bypass seekVideo(); track the expected target
                // here too so handleSeeking/handleSeeked recognise the echo and
                // keyframe-snapped landings instead of relaying them back.
                if (action === EVENTS.SEEK) {
                    expectedSeekTime = targetTime;
                    expectedSeekTimeAt = Date.now();
                }
                return requestPageApiAction(action, targetTime).then(applied => {
                    if (!applied) {
                        _clearSuppress(suppression);
                        if (action === EVENTS.SEEK
                            && expectedSeekTime === targetTime) expectedSeekTime = null;
                    }
                    return applied;
                });
            }

            const actionFix = getActivePlayerActionFix();
            const fixResult = tryPlayerActionFix(actionFix, action, video, data, meta);
            if (fixResult) {
                return fixResult;
            }

            // Fallback for native HTML5
            if (action === EVENTS.PLAY) {
                // On separate-button platforms the native play API is rejected by
                // the player's own controller (issue #51) — a controlled no-op
                // with a diagnostic beats an action that silently reverts.
                if (actionFix && !actionFix.playPauseButtonSelector && actionFix.playButtonSelector) {
                    const cmdId = (meta && meta.cmdId) || '-';
                    reportLog(`[Cmd ${cmdId}] [ApplePlay] native video.play() fallback skipped - known unreliable on this platform`, 'warn');
                    return false;
                }
                _setSuppress('playing');
                const playResult = video.play();
                if (playResult && typeof playResult.then === 'function') {
                    return playResult.then(() => true).catch((e) => {
                        reportLog(`Playback prevented: ${e.message}`, 'warn');
                        _clearSuppress('playing');
                        videoKnownPlaying = false;
                        return false;
                    });
                }
                return true;
            } else if (action === EVENTS.PAUSE) {
                _setSuppress('paused');
                video.pause();
                return true;
            } else if (action === EVENTS.SEEK) {
                return seekVideo(video, data.targetTime, data.delta);
            }
            return false;
        } catch (e) {
            reportLog(`Media Action Error: ${e.message}`, 'error');
            return false;
        }
    }

    /**
     * Applies a server-relayed media command and emits CMD_ACK only once the
     * action is confirmed applied.
     */
    function applyServerMediaAction(action, payload, message) {
        const cmdId = newCorrelationId();
        const video = findVideo();
        const currentTime = video ? getSyncCurrentTime(video) : null;
        const timeLabel = currentTime !== null ? `${currentTime}s` : '?s';
        const localState = video ? `${video.paused ? 'paused' : 'playing'}@${timeLabel}` : 'no-video';
        const senderLabel = sanitizeLogToken(message && message.commandSenderId, 'local');
        const timestampLabel = Number.isFinite(message && message.actionTimestamp) ? message.actionTimestamp : '-';
        // Incoming-command trace: correlates the command with the button action,
        // the watchdog outcome and the ACK below (no URL or media title).
        reportLog(`[Cmd ${cmdId}] ${action} from ${senderLabel} (t=${timestampLabel}) local=${localState}`, 'info');
        // A newer command supersedes any pending play confirmation.
        cancelApplePlayWatchdog('superseded_by_command');
        const meta = { cmdId };
        return Promise.resolve(tryMediaAction(action, payload, meta)).then(applied => {
            if (!applied) {
                reportLog(`[Cmd ${cmdId}] Remote ${action} was not applied`, 'warn');
                return false;
            }
            runtimeMessage({
                type: 'CMD_ACK',
                actionTimestamp: message.actionTimestamp,
                commandSenderId: message.commandSenderId
            }).catch(() => {});
            scheduleProactiveHeartbeat();
            return true;
        }).catch(error => {
            reportLog(`[Cmd ${cmdId}] Remote ${action} failed: ${error.message}`, 'warn');
            return false;
        });
    }

    function beginCanonicalMediaApply() {
        canonicalMediaApplyGeneration++;
        canonicalSupersedingLocalState = null;
        return canonicalMediaApplyGeneration;
    }

    function cancelCanonicalMediaApply(action = null, video = null, preserveLocalState = false, data = null) {
        canonicalMediaApplyGeneration++;
        const storesPlaybackIntent = action === EVENTS.PLAY
            || action === EVENTS.PAUSE
            || action === EVENTS.SEEK
            || action === EVENTS.FORCE_SYNC_PREPARE
            || action === EVENTS.FORCE_SYNC_EXECUTE;
        if (storesPlaybackIntent) {
            const payloadTime = Number.isFinite(data?.targetTime)
                ? data.targetTime
                : (Number.isFinite(data?.currentTime) ? data.currentTime : null);
            const videoTime = video ? getSyncCurrentTime(video) : null;
            canonicalSupersedingLocalState = {
                playbackState: action === EVENTS.PLAY || action === EVENTS.FORCE_SYNC_EXECUTE
                    ? 'playing'
                    : (action === EVENTS.PAUSE || action === EVENTS.FORCE_SYNC_PREPARE
                        ? 'paused'
                        : (video ? (video.paused ? 'paused' : 'playing') : canonicalSupersedingLocalState?.playbackState)),
                currentTime: payloadTime ?? videoTime
            };
        } else if (!preserveLocalState) {
            canonicalSupersedingLocalState = null;
        }
        return canonicalMediaApplyGeneration;
    }

    function isCanonicalMediaApplyCurrent(generation) {
        return !destroyed && generation === canonicalMediaApplyGeneration;
    }

    async function restoreSupersedingLocalState(video) {
        const restorationGeneration = canonicalMediaApplyGeneration;
        const state = canonicalSupersedingLocalState;
        if (!state || !video || destroyed || video.isConnected === false) return;

        if (state.playbackState === 'paused' && !video.paused) {
            await tryMediaAction(EVENTS.PAUSE);
        }
        if (Number.isFinite(state.currentTime)) {
            const currentTime = getSyncCurrentTime(video);
            if (currentTime === null || Math.abs(currentTime - state.currentTime) >= MIN_SEEK_DELTA) {
                await tryMediaAction(EVENTS.SEEK, { targetTime: state.currentTime });
            }
        }
        if (state.playbackState === 'playing' && video.paused) {
            _setSuppress('playing');
            const playSuppression = holdCanonicalRestorePlaySuppression();
            try {
                const restored = await tryMediaAction(EVENTS.PLAY);
                if (!restored) throw new Error('player rejected play');
            } catch (error) {
                _clearSuppress('playing');
                reportLog(`Could not restore locally superseding playback: ${error.message}`, 'warn');
            } finally {
                releaseCanonicalRestorePlaySuppression(playSuppression);
            }
        }
        // A delayed play() can settle after an even newer command already ran.
        // Re-assert that newest intent so the old promise cannot win last.
        if (!destroyed && restorationGeneration !== canonicalMediaApplyGeneration) {
            await restoreSupersedingLocalState(video);
        }
    }

    function pollCanonicalMediaState(mediaState, startedAt, applyGeneration, timeoutMs = 2500) {
        return new Promise((resolve) => {
            const interval = 100;
            const finishAt = Date.now() + timeoutMs;
            const timer = setInterval(() => {
                if (!isCanonicalMediaApplyCurrent(applyGeneration)) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(null);
                    return;
                }
                const video = findVideo();
                const currentTime = video ? getSyncCurrentTime(video) : null;
                const projectedTime = mediaState.currentTime
                    + (mediaState.playbackState === 'playing'
                        ? Math.max(0, Date.now() - startedAt) / 1000
                        : 0);
                const playbackMatches = video
                    && (mediaState.playbackState === 'playing' ? !video.paused : video.paused);
                const drift = currentTime === null ? null : projectedTime - currentTime;
                if (playbackMatches && drift !== null && Math.abs(drift) < MIN_SEEK_DELTA) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve({ currentTime, drift });
                } else if (Date.now() >= finishAt) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(null);
                }
            }, interval);
            seekPollTimers.add(timer);
        });
    }

    async function applyCanonicalMediaState(mediaState, applyGeneration) {
        if (!mediaState || typeof mediaState !== 'object'
            || !Number.isSafeInteger(mediaState.revision) || mediaState.revision < 1
            || (mediaState.playbackState !== 'playing' && mediaState.playbackState !== 'paused')
            || typeof mediaState.currentTime !== 'number'
            || !Number.isFinite(mediaState.currentTime)
            || mediaState.currentTime < 0
            || mediaState.currentTime > MAX_MEDIA_TIME
            || (mediaState.mediaTitle !== undefined
                && mediaState.mediaTitle !== null
                && typeof mediaState.mediaTitle !== 'string')) {
            return { status: 'invalid' };
        }
        if (!isCanonicalMediaApplyCurrent(applyGeneration)) return { status: 'superseded' };
        if (hcmDesynced) return { status: 'ignored_desynced' };
        const localMediaTitle = getMediaTitle();
        if (_autoSyncEnabled && isDifferentEpisode(mediaState.mediaTitle, localMediaTitle)) {
            reportLog(`Canonical media state ignored: sender="${mediaState.mediaTitle || '?'}" vs mine="${localMediaTitle || '?'}"`, 'warn');
            return { status: 'ignored_episode_mismatch' };
        }

        const video = findVideo();
        if (!video) return { status: 'no_video' };

        // Remote canonical recovery supersedes a queued local play/pause burst.
        cancelPlayPauseCoalesce();

        const currentTime = getSyncCurrentTime(video);
        const drift = currentTime === null ? null : mediaState.currentTime - currentTime;
        const shouldSeek = drift === null || Math.abs(drift) >= MIN_SEEK_DELTA;
        const startedAt = Date.now();
        const superseded = async () => {
            await restoreSupersedingLocalState(video);
            return { status: 'superseded', revision: mediaState.revision };
        };

        try {
            // Paused recovery pauses before seeking; playing recovery seeks before
            // starting. Both paths reuse the same site/page-API abstractions and
            // native-event suppression as ordinary remote commands.
            if (mediaState.playbackState === 'paused' && !video.paused) {
                const pauseApplied = await tryMediaAction(EVENTS.PAUSE);
                if (!isCanonicalMediaApplyCurrent(applyGeneration)) return superseded();
                if (!pauseApplied) {
                    return { status: 'apply_failed', reason: 'pause_action_failed' };
                }
            }
            if (!isCanonicalMediaApplyCurrent(applyGeneration)) return superseded();
            if (shouldSeek) {
                _setSuppress('seek');
                const seekApplied = await tryMediaAction(EVENTS.SEEK, { targetTime: mediaState.currentTime });
                if (!isCanonicalMediaApplyCurrent(applyGeneration)) return superseded();
                if (!seekApplied) {
                    return { status: 'apply_failed', reason: 'seek_action_failed' };
                }
            }
            if (!isCanonicalMediaApplyCurrent(applyGeneration)) return superseded();
            if (mediaState.playbackState === 'playing' && video.paused) {
                const playApplied = await tryMediaAction(EVENTS.PLAY);
                if (!isCanonicalMediaApplyCurrent(applyGeneration)) return superseded();
                if (!playApplied) {
                    return { status: 'apply_failed', reason: 'play_action_failed' };
                }
            }
            const verified = await pollCanonicalMediaState(mediaState, startedAt, applyGeneration);
            if (!isCanonicalMediaApplyCurrent(applyGeneration)) return superseded();
            if (!verified) {
                reportLog(`Canonical media state r${mediaState.revision} could not be verified`, 'warn');
                return { status: 'apply_failed', reason: 'verification_timeout' };
            }
            scheduleProactiveHeartbeat();
            return {
                status: 'applied',
                revision: mediaState.revision,
                drift: verified.drift,
                sought: shouldSeek
            };
        } catch (error) {
            reportLog(`Canonical media state apply failed: ${error.message}`, 'warn');
            return { status: 'apply_failed' };
        }
    }

    // --- Helper: Wait until video is ready for playback (buffered & seeked) ---
    function pollSeekReady(targetTime, timeoutMs = 8000) {
        return new Promise((resolve) => {
            const interval = 150;
            let elapsed = 0;
            const timer = setInterval(() => {
                if (destroyed) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(false);
                    return;
                }
                const video = findVideo(); // Re-query DOM on every iteration
                if (!video) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(false);
                    return;
                }

                elapsed += interval;
                const current = getSyncCurrentTime(video);
                const timeDiff = current !== null ? Math.abs(current - targetTime) : Infinity;
                const ready = video.readyState >= 3 && timeDiff < 2.0;
                if (ready) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(true);
                } else if (elapsed >= timeoutMs) {
                    clearInterval(timer);
                    seekPollTimers.delete(timer);
                    resolve(false);
                }
            }, interval);
            seekPollTimers.add(timer);
        });
    }

    // Listen for commands from background.js
    function handleRuntimeMessage(message, sender, sendResponse) {
        if (!message) return;
        if (message.type === 'TARGET_DEACTIVATE') {
            destroyContentScript({ preserveAudioRoute: true });
            sendResponse({ ok: true });
            return true;
        }
        if (destroyed) return;
        if (message.action === 'get_current_time') {
            const video = findVideo();
            sendResponse({ currentTime: video ? getSyncCurrentTime(video) : null });
            return true;
        }

        if (message.action === 'APPLY_AUDIO_SETTINGS') {
            _audioProcessingAllowed = true;
            _audioSettings = mergeAudioSettings(message.settings);
            const video = findVideo();
            if (video) applyAudioSettings(video, _audioSettings);
            sendResponse({ ok: true });
            return true;
        }

        if (message.action === 'RESET_AUDIO_PROCESSING') {
            _audioProcessingAllowed = false;
            bypassCurrentAudioProcessing();
            sendResponse({ ok: true });
            return true;
        }

        // Host Control Mode: room mode/role changed.
        if (message.type === 'CONTROL_MODE') {
            const wasGated = hcmIsGuestGated();
            const prevHostPeerId = hcmHostPeerId;
            hcmControlMode = message.controlMode || 'everyone';
            hcmAmController = !!message.amController;
            hcmHostPeerId = message.hostPeerId || null;
            // Reset guest-side state when leaving the gated state, OR when the
            // host identity changes (room switch, host-leave fallback, missed
            // teardown broadcast) — clears stale desync so a rejoin starts clean (H-3).
            const hostChanged = prevHostPeerId !== null && hcmHostPeerId !== prevHostPeerId;
            if ((wasGated && !hcmIsGuestGated()) || hostChanged) hcmReset();
            sendResponse({ ok: true });
            return true;
        }

        // Host Control Mode: background blocked our local action — handle UX locally.
        if (message.type === 'HOST_BLOCKED') {
            hcmHandleBlocked(message.action, message.target || null);
            sendResponse({ ok: true });
            return true;
        }

        // Background asks for an immediate state push (e.g. the first peer just
        // joined while we were solo) so the newcomer syncs without waiting.
        if (message.type === 'REQUEST_HEARTBEAT') {
            sendHeartbeat();
            sendResponse({ ok: true });
            return true;
        }

        if (message.type === 'CANCEL_CANONICAL_MEDIA_STATE') {
            const preserveLocalState = message.reason === `local ${EVENTS.PLAY}`
                || message.reason === `local ${EVENTS.PAUSE}`
                || message.reason === `local ${EVENTS.SEEK}`;
            cancelCanonicalMediaApply(
                message.action,
                findVideo(),
                preserveLocalState,
                message.payload
            );
            sendResponse({ status: 'cancelled' });
            return true;
        }

        if (message.type === 'APPLY_CANONICAL_MEDIA_STATE') {
            const applyGeneration = beginCanonicalMediaApply();
            applyCanonicalMediaState(message.mediaState, applyGeneration).then(sendResponse).catch(error => {
                reportLog(`Canonical media state apply failed: ${error.message}`, 'warn');
                sendResponse({ status: 'apply_failed', reason: 'unexpected_error' });
            });
            return true;
        }

        if (message.type === 'SERVER_COMMAND') {
            const { action, payload } = message;
            // Host Control Mode: while watching on our own (desynced), don't apply
            // host commands. Only ACK FORCE_SYNC_PREPARE — that's the one the host's
            // force-sync flow actually waits on. Skipping CMD_ACKs for PLAY/PAUSE/SEEK
            // is intentional so the host's UI honestly reflects that we didn't apply
            // the command (M-2); sending them would make the host think we're synced.
            if (hcmDesynced) {
                const soloIgnored = [EVENTS.PLAY, EVENTS.PAUSE, EVENTS.SEEK, EVENTS.FORCE_SYNC_PREPARE, EVENTS.FORCE_SYNC_EXECUTE];
                if (soloIgnored.includes(action)) {
                    if (action === EVENTS.FORCE_SYNC_PREPARE) {
                        runtimeMessage({ type: 'FORCE_SYNC_ACK' }).catch(() => {});
                    }
                    return;
                }
            }

            // Guard: Don't execute sync commands if peers are on different episodes.
            // Only active when autoSyncNextEpisode setting is enabled (default: on).
            // Only blocks when BOTH sides have parseable S01E01-style IDs that differ.
            // Films and unparseable titles always pass through.
            const syncActions = [EVENTS.PLAY, EVENTS.PAUSE, EVENTS.SEEK,
                                 EVENTS.FORCE_SYNC_PREPARE, EVENTS.FORCE_SYNC_EXECUTE];
            if (_autoSyncEnabled && syncActions.includes(action)) {
                const senderTitle = payload?.mediaTitle;
                const myTitle = getMediaTitle();
                if (isDifferentEpisode(senderTitle, myTitle)) {
                    reportLog(`Episode mismatch: sender="${senderTitle || '?'}" vs mine="${myTitle || '?'}" — skipping ${action}. Disable "Auto-Sync next Episode" in settings if this causes issues.`, 'warn');
                    if (action !== EVENTS.FORCE_SYNC_PREPARE && action !== EVENTS.FORCE_SYNC_EXECUTE) {
                        runtimeMessage({ type: 'CMD_ACK', actionTimestamp: message.actionTimestamp, commandSenderId: message.commandSenderId }).catch(() => {});
                    }
                    return;
                }
            }

            if (syncActions.includes(action)) {
                cancelCanonicalMediaApply(action, findVideo(), false, payload);
            }
            
            if (action === EVENTS.PLAY) {
                cancelPlayPauseCoalesce();
                applyServerMediaAction(EVENTS.PLAY, payload, message)
                    .then(applied => sendResponse({ status: applied ? 'ok' : 'error' }));
                return true;
            } else if (action === EVENTS.PAUSE) {
                cancelPlayPauseCoalesce();
                applyServerMediaAction(EVENTS.PAUSE, payload, message)
                    .then(applied => sendResponse({ status: applied ? 'ok' : 'error' }));
                return true;
            } else if (action === EVENTS.SEEK) {
                cancelPlayPauseCoalesce();
                // Receiver-side micro-seek guard: a legacy peer (<3.7.1) relays
                // its Emby/HLS 0.1-0.3s segment-gap nudges as real SEEKs. Applying
                // those makes the room stutter/skip. A remote SEEK whose target
                // is already within the relay threshold of our own playhead is a
                // no-op for sync — ACK it but do not touch the player.
                const seekVideoEl = findVideo();
                const localNow = seekVideoEl ? getSyncCurrentTime(seekVideoEl) : null;
                const remoteTarget = Number.isFinite(payload?.targetTime)
                    ? payload.targetTime
                    : (Number.isFinite(payload?.currentTime) ? payload.currentTime : null);
                if (remoteTarget !== null && localNow !== null
                    && Math.abs(remoteTarget - localNow) < MIN_SEEK_DELTA) {
                    reportLog(`[Seek] Ignored remote SEEK within ${MIN_SEEK_DELTA}s of local position (target=${remoteTarget.toFixed(2)}s, local=${localNow.toFixed(2)}s) — likely micro-seek from a legacy peer`, 'warn');
                    runtimeMessage({
                        type: 'CMD_ACK',
                        actionTimestamp: message.actionTimestamp,
                        commandSenderId: message.commandSenderId
                    }).catch(() => {});
                    scheduleProactiveHeartbeat();
                    sendResponse({ status: 'ok' });
                    return true;
                }
                applyServerMediaAction(EVENTS.SEEK, payload, message)
                    .then(applied => sendResponse({ status: applied ? 'ok' : 'error' }));
                return true;
            } else if (action === EVENTS.FORCE_SYNC_PREPARE) {
                if (!payload || payload.targetTime === undefined) return;
                const video = findVideo();
                if (video) {
                    if (!Number.isFinite(payload.targetTime)) {
                        reportLog(`Media Action Error: Invalid force sync payload - ${JSON.stringify(payload)}`, 'error');
                        return;
                    }
                    Promise.resolve(tryMediaAction(EVENTS.PAUSE))
                        .then(paused => paused ? tryMediaAction(EVENTS.SEEK, payload) : false)
                        .then(seeked => seeked ? pollSeekReady(payload.targetTime) : false)
                        .then((ready) => {
                            runtimeMessage({ type: 'FORCE_SYNC_ACK' }).catch(() => {});
                            if (ready) {
                                scheduleProactiveHeartbeat();
                            } else {
                                reportLog('Force Sync: player action failed or timed out, proceeding anyway', 'warn');
                            }
                        }).catch(() => {});
                }
            } else if (action === EVENTS.FORCE_SYNC_EXECUTE) {
                stopLobbyPoll();
                applyServerMediaAction(EVENTS.PLAY, payload, message);
            }
        }

        if (message.type === 'EPISODE_SYNC_V2') {
            const transaction = message.transaction;
            if (!transaction?.transactionId || !transaction.phase) {
                sendResponse({ status: 'invalid_transaction' });
                return true;
            }
            if (transaction.phase === 'lobby') {
                reportLog(`Episode Sync v2 lobby: waiting for "${transaction.expectedTitle}"`, 'info');
                startEpisodeSyncV2Lobby(transaction);
            } else if (transaction.phase === 'prepare') {
                prepareEpisodeSyncV2(transaction).catch(error => {
                    reportLog(`Episode Sync v2 prepare failed: ${error.message}`, 'warn');
                });
            } else if (transaction.phase === 'execute') {
                const state = episodeSyncV2State;
                const video = state?.video || findVideo();
                const current = video ? getSyncCurrentTime(video) : null;
                const canExecute = state
                    && state.transactionId === transaction.transactionId
                    && state.phase === 'prepare'
                    && video === findVideo()
                    && video.isConnected !== false
                    && sameEpisodeIdentity(getMediaTitle(), state.expectedTitle, state.expectedEpisodeId)
                    && video.paused
                    && !video.seeking
                    && video.readyState >= 3
                    && current !== null
                    && Math.abs(current) < EPISODE_SYNC_V2_KEYFRAME_TOLERANCE_SECONDS;
                if (!canExecute) {
                    sendResponse({ status: 'failed_execute', reason: 'prepared_state_changed' });
                    return true;
                }
                executeEpisodeSyncV2(transaction).then(sendResponse).catch(() => {
                    sendResponse({ status: 'failed_execute', reason: 'unexpected_error' });
                });
                return true;
            } else if (transaction.phase === 'complete') {
                if (episodeSyncV2State?.transactionId === transaction.transactionId) {
                    clearEpisodeSyncV2Content({ resume: false }).catch(() => {});
                }
            } else if (transaction.phase === 'cancel') {
                if (episodeSyncV2State?.transactionId === transaction.transactionId) {
                    const settlePaused = transaction.settlePlaybackState === 'paused';
                    // A superseding room command follows this cancellation on
                    // the same ordered socket. Do not race it with restoration
                    // of the pre-transaction play state.
                    clearEpisodeSyncV2Content({
                        resume: !settlePaused && transaction.reason !== 'superseded'
                    }).then(async () => {
                        if (!settlePaused) return;
                        const video = findVideo();
                        if (!video || video.isConnected === false) return;
                        const paused = video.paused || await tryMediaAction(EVENTS.PAUSE);
                        const targetTime = Number.isFinite(transaction.targetTime)
                            ? transaction.targetTime
                            : 0;
                        if (paused) await tryMediaAction(EVENTS.SEEK, { targetTime });
                        scheduleProactiveHeartbeat();
                    }).catch(() => {});
                }
            }
            sendResponse({ status: 'ok' });
            return true;
        }

        // Episode Auto-Sync: Legacy lobby notification from background
        if (message.type === 'EPISODE_LOBBY') {
            // Host Control Mode: a desynced guest is watching on their own and must
            // not join the lobby flow. Otherwise they'd pause on title match, report
            // ready, but then ignore the host's FORCE_SYNC_* (hcmDesynced skip in
            // SERVER_COMMAND) and end up frozen in pause. They also can't be counted
            // toward lobby completion (background filters them out).
            if (hcmDesynced) {
                sendResponse({ status: 'ignored_desynced' });
                return true;
            }
            const expectedTitle = message.expectedTitle;
            if (expectedTitle) {
                reportLog(`Episode lobby received: waiting for "${expectedTitle}"`, 'info');
                startLobbyPoll(expectedTitle);
            }
            sendResponse({ status: 'ok' });
            return true;
        }

        // Episode Auto-Sync: Lobby cancelled by background
        if (message.type === 'EPISODE_LOBBY_CANCEL') {
            stopLobbyPoll();
            if (legacyPausedByLobby && legacyLobbyVideo && legacyLobbyVideo === findVideo() && legacyLobbyVideo.paused) {
                Promise.resolve(tryMediaAction(EVENTS.PLAY)).catch(() => {});
            }
            legacyPausedByLobby = false;
            legacyLobbyVideo = null;
            sendResponse({ status: 'ok' });
            return true;
        }

        // Episode Auto-Sync: Background confirmed lobby created, pause the video
        if (message.type === 'PAUSE_FOR_LOBBY') {
            const video = findVideo();
            if (video && !video.paused) {
                legacyPausedByLobby = true;
                legacyLobbyVideo = video;
                Promise.resolve(tryMediaAction(EVENTS.PAUSE)).then(paused => {
                    if (!paused) {
                        legacyPausedByLobby = false;
                        legacyLobbyVideo = null;
                    }
                }).catch(() => {
                    legacyPausedByLobby = false;
                    legacyLobbyVideo = null;
                });
            }
            // Start lobby poll now that we know the feature is enabled
            if (message.expectedTitle) {
                startLobbyPoll(message.expectedTitle);
            }
            sendResponse({ status: 'ok' });
            return true;
        }

        if (message.type === 'GET_VIDEO_STATE') {
            const video = findVideo();

            const emby = getEmbyDetectionDiagnostics();
            const platform = (() => {
                if (emby.detected) return 'Emby';
                const h = window.location.hostname.toLowerCase();
                if (h === 'youtube.com' || h.endsWith('.youtube.com')) return 'YouTube';
                if (h === 'youtube.googleapis.com'
                    && (new URLSearchParams(window.location.search).get('origin') === 'https://drive.google.com'
                        || new URLSearchParams(window.location.search).get('post_message_origin') === 'https://drive.google.com')) return 'Google Drive';
                if (h === 'twitch.tv' || h.endsWith('.twitch.tv')) return 'Twitch';
                if (h === 'netflix.com' || h.endsWith('.netflix.com')) return 'Netflix';
                if (h === 'primevideo.com' || h.endsWith('.primevideo.com') || /(^|\.)amazon\.(com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2,})$/.test(h)) return 'Prime Video';
                if (h === 'disneyplus.com' || h.endsWith('.disneyplus.com')) return 'Disney+';
                if (h === 'tv.apple.com' || h.endsWith('.tv.apple.com')) return 'Apple TV+';
                if (h === 'hulu.com' || h.endsWith('.hulu.com')) return 'Hulu';
                if (h === 'hbomax.com' || h.endsWith('.hbomax.com') || h === 'max.com' || h.endsWith('.max.com')) return 'Max/HBO';
                if (h === 'vimeo.com' || h.endsWith('.vimeo.com')) return 'Vimeo';
                if (h === 'dailymotion.com' || h.endsWith('.dailymotion.com')) return 'Dailymotion';
                return 'Generic';
            })();

            const networkStates = ['NETWORK_EMPTY', 'NETWORK_IDLE', 'NETWORK_LOADING', 'NETWORK_NO_SOURCE'];
            const readyStates = ['HAVE_NOTHING', 'HAVE_METADATA', 'HAVE_CURRENT_DATA', 'HAVE_FUTURE_DATA', 'HAVE_ENOUGH_DATA'];

            // The exact set findVideo ranked, so the report explains the pick
            // instead of describing a different population.
            const reachableVideos = collectVideoCandidates();
            const videoCount = reachableVideos.length;
            const inIframe = !!video && video.ownerDocument !== document;
            const inShadowDom = (() => {
                let el = video;
                while (el) {
                    if (el.toString() === '[object ShadowRoot]') return true;
                    el = el.parentNode;
                }
                // Also check if any potential host has shadow root (even if no video found)
                if (!video) {
                    const hosts = document.querySelectorAll('[id*="player" i], [class*="player" i], [id*="video" i], [class*="video" i]');
                    for (const host of hosts) {
                        if (host.shadowRoot) return true;
                    }
                }
                return false;
            })();

            // Build multi-video summary for debug reports
            const allVideos = [];
            const allVideoEls = reachableVideos;
            for (let i = 0; i < allVideoEls.length; i++) {
                const v = allVideoEls[i];
                allVideos.push({
                    index: i,
                    width: v.videoWidth || v.offsetWidth || 0,
                    height: v.videoHeight || v.offsetHeight || 0,
                    muted: v.muted,
                    paused: v.paused,
                    duration: (v.duration && isFinite(v.duration)) ? Math.round(v.duration) : 0,
                    readyState: v.readyState,
                    src: (v.currentSrc || v.src || '').substring(0, 80),
                    selected: v === video
                });
            }

            if (video) {
                const dataAttributes = {};
                if (video.attributes) {
                    for (const attr of video.attributes) {
                        if (attr.name.startsWith('data-')) {
                            dataAttributes[attr.name] = attr.value;
                        }
                    }
                }

                const metadata = (navigator.mediaSession && navigator.mediaSession.metadata) ? {
                    title: navigator.mediaSession.metadata.title,
                    artist: navigator.mediaSession.metadata.artist,
                    album: navigator.mediaSession.metadata.album,
                    artwork: Array.from(navigator.mediaSession.metadata.artwork || []).map(a => a.src)
                } : null;

                const errorInfo = video.error ? {
                    code: video.error.code,
                    message: video.error.message
                } : null;

                sendResponse({
                    found: true,
                    paused: video.paused,
                    currentTime: getSyncCurrentTime(video),
                    duration: getSyncDuration(video),
                    nativeCurrentTime: video.currentTime,
                    nativeDuration: Number.isFinite(video.duration) ? video.duration : 0,
                    readyState: video.readyState,
                    readyStateLabel: readyStates[video.readyState] || 'UNKNOWN',
                    networkState: video.networkState,
                    networkStateLabel: networkStates[video.networkState] || 'UNKNOWN',
                    muted: video.muted,
                    volume: video.volume,
                    playbackRate: video.playbackRate,
                    videoWidth: video.videoWidth,
                    videoHeight: video.videoHeight,
                    seeking: video.seeking,
                    ended: video.ended,
                    error: errorInfo,
                    buffered: video.buffered && video.buffered.length > 0
                        ? Array.from({ length: video.buffered.length }, (_, i) =>
                            `${video.buffered.start(i).toFixed(1)}-${video.buffered.end(i).toFixed(1)}s`).join(', ')
                        : 'none',
                    loop: video.loop,
                    url: window.location.href,
                    pageTitle: document.title,
                    id: video.id || 'none',
                    className: video.className || 'none',
                    src: video.src || 'none',
                    currentSrc: video.currentSrc || 'none',
                    dataAttributes,
                    metadata,
                    videoCount,
                    inShadowDom,
                    inIframe,
                    platform,
                    emby,
                    siteQuirk: getSiteQuirkDebug(video),
                    allVideos
                });
            } else {
                sendResponse({
                    found: false,
                    videoCount,
                    inShadowDom,
                    inIframe,
                    platform,
                    emby,
                    allVideos,
                    url: window.location.href,
                    pageTitle: document.title,
                    metadata: (navigator.mediaSession && navigator.mediaSession.metadata) ? {
                        title: navigator.mediaSession.metadata.title,
                        artist: navigator.mediaSession.metadata.artist,
                        album: navigator.mediaSession.metadata.album
                    } : null
                });
            }
        }
    }
    chrome.runtime.onMessage.addListener(handleRuntimeMessage);

    // Detect native events
    // Build the relay payload from the *current* media state and send it to
    // background.js. Re-reads the video each call so deferred (coalesced) emits
    // carry an up-to-date position. Safe with no/invalid video — it no-ops.
    function sendContentEvent(action, expectedVideo = null) {
        if (destroyed) return;
        const video = findVideo();
        if (!video || (expectedVideo && (video !== expectedVideo || activeVideo !== expectedVideo))) return;

        const current = getSyncCurrentTime(video);
        if (current === null) return;

        if (action === EVENTS.PLAY) videoKnownPlaying = true;
        else if (action === EVENTS.PAUSE) videoKnownPlaying = false;

        const mediaTitle = (navigator.mediaSession && navigator.mediaSession.metadata) ? navigator.mediaSession.metadata.title : null;

        const nearBoundary = isNearEpisodeBoundary(video, current);
        const episodeTransitionLikely = episodeTransitionCandidate?.video === video
            && (episodeTransitionCandidate.transitionLike || episodeTransitionCandidate.nearBoundary);
        const episodeSyncIntent = episodeSyncV2State?.phase === 'lobby'
            && episodeSyncV2State.loadedReported
            && !nearBoundary
            && !episodeTransitionLikely
            && hcmClassifyIntent() === 'deliberate'
            ? 'manual'
            : undefined;
        runtimeMessage({
            type: 'CONTENT_EVENT',
            action,
            payload: {
                currentTime: current,
                targetTime: current,
                mediaTitle: mediaTitle,
                timestamp: Date.now(),
                episodeSyncIntent
            }
        }).catch(() => {});

        // Trigger proactive heartbeat to push stabilized state
        scheduleProactiveHeartbeat();
    }

    function cancelPlayPauseCoalesce() {
        if (playPauseCoalesceTimer) clearTimeout(playPauseCoalesceTimer);
        playPauseCoalesceTimer = null;
        pendingPlayPauseAction = null;
        pendingPlayPauseVideo = null;
    }

    function v2LoadingEventIsChurn(video) {
        const state = episodeSyncV2State;
        if (!state || state.phase !== 'lobby') return false;
        // Before this player has stably reported the expected episode, native
        // media events are part of loading by definition — never let an Up-Next
        // click gesture cancel loading prematurely.
        if (!state.loadedReported) return true;
        if (video !== findVideo() || video.readyState < 3 || video.seeking) return true;
        return hcmClassifyIntent() !== 'deliberate';
    }

    function queueEpisodeTransitionEvent(action, video) {
        let quarantine = episodeTransitionQuarantine;
        if (!quarantine || quarantine.video !== video) {
            discardEpisodeTransitionQuarantine();
            quarantine = {
                video,
                sawPlayback: false,
                seekPending: false,
                timer: null
            };
            episodeTransitionQuarantine = quarantine;
            quarantine.timer = setTimeout(flushEpisodeTransitionQuarantine, EPISODE_TRANSITION_QUARANTINE_MS);
        }
        if (action === EVENTS.PLAY || action === EVENTS.PAUSE) quarantine.sawPlayback = true;
        if (action === EVENTS.SEEK) quarantine.seekPending = true;
    }

    function flushEpisodeTransitionQuarantine() {
        const quarantine = episodeTransitionQuarantine;
        if (!quarantine) return;
        episodeTransitionQuarantine = null;
        if (quarantine.timer) clearTimeout(quarantine.timer);

        const video = quarantine.video;
        if (destroyed || pageSuspended || !video || video !== activeVideo || video !== findVideo()
            || video.isConnected === false) return;

        // Give a late MediaSession update one final synchronous chance to turn
        // this candidate into a confirmed episode transition.
        if (checkEpisodeTransition('quarantine_timeout')) return;
        if (v2LoadingEventIsChurn(video)) return;
        if (episodeTransitionNoiseVideo === video && Date.now() < episodeTransitionNoiseUntil) return;
        if (episodeTransitionCandidate?.video === video
            && episodeTransitionCandidate.transitionLike) return;
        if (episodeTransitionCandidate?.video === video) {
            clearEpisodeTransitionCandidate({ commitCurrentTitle: true });
        }

        // No transition materialized within the bounded window: preserve the
        // user's final settled intent with fresh time/title rather than replaying
        // the stale first edge that opened the quarantine.
        if (quarantine.seekPending) sendContentEvent(EVENTS.SEEK, video);
        if (quarantine.sawPlayback) {
            sendContentEvent(video.paused ? EVENTS.PAUSE : EVENTS.PLAY, video);
        }
    }

    function shouldQuarantineEpisodeEvent(action, video, current) {
        if (!_autoSyncEnabled) return 'relay';
        if (v2LoadingEventIsChurn(video)) return 'quarantine';
        if (episodeTransitionNoiseVideo === video && Date.now() < episodeTransitionNoiseUntil) {
            return 'quarantine';
        }

        const title = getMediaTitle();
        const source = getEpisodeSource(video);
        const candidate = episodeTransitionCandidate?.video === video
            ? episodeTransitionCandidate
            : null;
        const baselineTitle = candidate?.baselineTitle || lastKnownMediaTitle;
        const baselineSource = candidate?.baselineSource !== undefined
            ? candidate.baselineSource
            : lastVideoSrc;
        const titleChanged = !!baselineTitle && !!title && !sameEpisode(title, baselineTitle);
        const sourceChanged = baselineSource !== undefined
            && !!baselineSource
            && !!source
            && source !== baselineSource;
        const nearBoundary = isNearEpisodeBoundary(video, current);
        const automaticTerminal = isAutomaticTerminalEvent(video, current);
        const deliberateWithoutSwap = hcmClassifyIntent() === 'deliberate'
            && !titleChanged
            && !sourceChanged
            && !candidate?.transitionLike;

        // A fresh pointer/keyboard gesture without an active title/source swap
        // or transition-like candidate (even near an episode boundary) is
        // explicit user intent and relays immediately. During a real swap (e.g.
        // clicking Emby's "Next Episode" button), quarantine instead so a stale
        // pause/play cannot strand the other peer on the old episode.
        if (deliberateWithoutSwap) return 'relay';

        if (!candidate?.quarantineEvents && !titleChanged && !sourceChanged && !nearBoundary) return 'relay';
        const pending = ensureEpisodeTransitionCandidate(video, `media_${action}`, {
            baselineSource,
            nearBoundary,
            transitionLike: automaticTerminal
                || titleChanged
                || (sourceChanged && (current < 5 || candidate?.nearBoundary === true)),
            quarantineEvents: true
        });
        if (pending && sourceChanged && current < 5 && pending.nearBoundary) {
            pending.transitionLike = true;
        }
        return checkEpisodeTransition(`media_${action}`) ? 'discard' : 'quarantine';
    }

    // Trailing-edge flush of a coalesced play/pause burst: emit the final settled
    // state. No-ops only when no burst followed the leading edge. We do NOT skip
    // when the state matches the leading send — a remote command may have changed
    // the shared state mid-window, so re-sending is the safe (idempotent) choice.
    function flushPlayPause() {
        playPauseCoalesceTimer = null;
        const finalAction = pendingPlayPauseAction;
        const sourceVideo = pendingPlayPauseVideo;
        pendingPlayPauseAction = null;
        pendingPlayPauseVideo = null;
        // No burst follow-up (only the leading edge fired), or invalid state.
        if (finalAction !== EVENTS.PLAY && finalAction !== EVENTS.PAUSE) return;
        sendContentEvent(finalAction, sourceVideo);
    }

    function reportEvent(action) {
        if (destroyed) return;
        if (seekDebounceTimer && (action === EVENTS.PLAY || action === EVENTS.PAUSE)) {
            clearTimeout(seekDebounceTimer);
            seekDebounceTimer = null;
            const v = findVideo();
            if (v) {
                const syncTime = getSyncCurrentTime(v);
                if (syncTime === null) return;
                lastReportedSeekTime = syncTime;
                pendingSeekBaseline = null;
                pendingSeekBaselineAt = 0;
                recordPlaybackSample(v, syncTime);
                reportLog(`[Seek] Debounce flushed immediately due to ${action.toUpperCase()}`, 'info');
                reportEvent(EVENTS.SEEK);
            }
        }

        const video = findVideo();
        if (!video) return;

        const current = getSyncCurrentTime(video);
        if (current === null) return;

        if (action === EVENTS.PLAY) videoKnownPlaying = true;
        else if (action === EVENTS.PAUSE) videoKnownPlaying = false;

        const eventState = action === EVENTS.PLAY ? 'playing' : (action === EVENTS.PAUSE ? 'paused' : (action === EVENTS.SEEK ? 'seek' : null));

        // Check Episode Sync v2 programmatic pause latch BEFORE _suppressTimers
        // so the short-lived suppress timer never swallows the event and leaves
        // programmaticPausePending stuck armed for a later real user pause.
        if ((episodeSyncV2State?.phase === 'prepare' || episodeSyncV2State?.phase === 'lobby')
            && action === EVENTS.PAUSE
            && episodeSyncV2State.programmaticPausePending
            && video === episodeSyncV2State.video
            && video.paused) {
            episodeSyncV2State.programmaticPausePending = false;
            if (_suppressTimers[eventState]) _clearSuppress(eventState);
            return;
        }
        // Echo-suppression for remotely-applied commands. MUST stay synchronous
        // on event arrival: the suppress timer is short-lived (300ms) and would
        // expire if deferred, leaking an echo back to peers.
        if (_suppressTimers[eventState]) {
            _clearSuppress(eventState);
            return;
        }
        if (action === EVENTS.PLAY && consumeCanonicalRestorePlaySuppression()) return;

        // An unsuppressed native action during PREPARE is a newer user intent.
        // Fail the automation before relaying that action; the relay broadcasts
        // CANCEL first and then applies this manual PLAY/PAUSE/SEEK normally.
        failEpisodeSyncV2ForManualAction(action);

        if (action === EVENTS.PLAY || action === EVENTS.PAUSE) {
            cancelCanonicalMediaApply(action, video);
        }

        // Suppress only SEEK during visibility grace period (tab re-focus ghost jump).
        // Play/Pause pass through — user may want to immediately pause after tabbing back.
        if (Date.now() < visibilityGraceUntil && action === EVENTS.SEEK) return;

        const transitionDisposition = shouldQuarantineEpisodeEvent(action, video, current);
        if (transitionDisposition === 'discard') return;
        if (transitionDisposition === 'quarantine') {
            queueEpisodeTransitionEvent(action, video);
            return;
        }

        // Coalesce play/pause bursts (source swaps, ABR, ads, teardown). The
        // synchronous gates above have already run; only the network emit is
        // governed here. Leading edge sends the first event instantly; further
        // events within the window are collapsed to the final state by the
        // trailing flush. A pending burst is REPLACED, never dropped — the last
        // event in the window always wins.
        if (action === EVENTS.PLAY || action === EVENTS.PAUSE) {
            if (playPauseCoalesceTimer === null) {
                // Window closed → fresh action. Emit now (zero added latency).
                sendContentEvent(action, video);
                pendingPlayPauseAction = null;
                pendingPlayPauseVideo = null;
            } else {
                // Window open → part of a burst. Defer to the trailing flush.
                pendingPlayPauseAction = action;
                pendingPlayPauseVideo = video;
                clearTimeout(playPauseCoalesceTimer);
            }
            playPauseCoalesceTimer = setTimeout(flushPlayPause, PLAY_PAUSE_COALESCE_MS);
            return;
        }

        // SEEK (and any non play/pause action): emit immediately.
        sendContentEvent(action);
    }

    // --- Tab Visibility Handling ---
    // Browsers (especially Firefox) aggressively throttle background tabs.
    // When the user returns to a video tab, the video element may have lost
    // time-sync and fires spurious seek events as it recovers (jumping back).
    // We suppress only SEEK for a short grace period after tab re-focus.
    // Play/Pause are NOT suppressed — the user may legitimately want to
    // pause immediately after switching back.
    let pageVisible = !document.hidden;
    let pageSuspended = false;
    let visibilityGraceUntil = 0;
    const VISIBILITY_GRACE_MS = 300;

    function handleVisibilityChange() {
        if (destroyed) return;
        try {
            if (!chrome.runtime?.id) {
                destroyContentScript();
                return;
            }
        } catch (_e) {
            destroyContentScript();
            return;
        }
        if (document.hidden) {
            pageVisible = false;
        } else if (!pageVisible) {
            pageVisible = true;
            visibilityGraceUntil = Date.now() + VISIBILITY_GRACE_MS;
            reportLog(`Tab re-focused — suppressing seeks for ${VISIBILITY_GRACE_MS / 1000}s to prevent ghost relay`, 'warn');
        }
    }

    // Reset on page hide/show (bfcache, tab discard)
    function handlePageHide() {
        if (destroyed) return;
        pageSuspended = true;
        pageVisible = false;
        closeAudioContext();
        if (keepAlivePort) { try { keepAlivePort.disconnect(); } catch (_e) { /* ignore */ } keepAlivePort = null; }
        if (lobbyPollTimer) { clearInterval(lobbyPollTimer); lobbyPollTimer = null; }
        stopEpisodeSyncV2Poll();
        if (heartbeatTimeout) { clearTimeout(heartbeatTimeout); heartbeatTimeout = null; }
        if (proactiveHeartbeatTimeout) { clearTimeout(proactiveHeartbeatTimeout); proactiveHeartbeatTimeout = null; }
        // Drop any pending coalesced play/pause: we are tearing down and will
        // disconnect — peers learn we are gone via PEER_STATUS 'left'. This also
        // intentionally suppresses the teardown play/pause burst at the source.
        cancelPendingVideoEvents();
        observer.disconnect();
        observedDocs = new WeakSet();
    }
    function handlePageShow(event) {
        if (destroyed) return;
        // event.persisted is true ONLY when restored from bfcache, not on initial load
        if (!event.persisted) return;
        pageSuspended = false;
        pageVisible = !document.hidden;
        if (pageVisible) visibilityGraceUntil = Date.now() + VISIBILITY_GRACE_MS;
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden', 'aria-hidden']
        });
        observeSameOriginFrames();
        setupListeners();
        if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        connectKeepAlivePort();
        schedulePeriodicHeartbeat();
        scheduleProactiveHeartbeat();
        if (episodeSyncV2State?.phase === 'lobby') {
            checkEpisodeSyncV2Loaded(episodeSyncV2State);
            episodeSyncV2PollTimer = setInterval(() => {
                if (episodeSyncV2State) checkEpisodeSyncV2Loaded(episodeSyncV2State);
            }, 500);
        }
        reportLog(`Page restored from cache — suppressing seeks for ${VISIBILITY_GRACE_MS / 1000}s`, 'warn');
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    function isCurrentVideoEvent(event) {
        const source = event?.currentTarget;
        return !!source && source === activeVideo && source === findVideo();
    }

    const handlePlay = event => {
        if (!isCurrentVideoEvent(event)) return;
        if (!event.currentTarget.seeking) recordPlaybackSample(event.currentTarget);
        if (consumeApplePlayEcho(event.currentTarget)) {
            videoKnownPlaying = true;
            return;
        }
        reportEvent(EVENTS.PLAY);
    };
    const handlePlaying = event => {
        if (!isCurrentVideoEvent(event)) return;
        const video = event.currentTarget;
        if (!video.seeking) recordPlaybackSample(video);
        noteApplePlayEvent(video);
        if (!videoKnownPlaying
            && !video.paused
            && !video.ended
            && !applePlayWatchdog
            && !episodeSyncV2State
            && !hcmDesynced
            && !hcmIsGuestGated()
            && getSyncCurrentTime(video) !== null) {
            reportEvent(EVENTS.PLAY);
        }
    };
    const handlePause = event => {
        if (!isCurrentVideoEvent(event)) return;
        if (!event.currentTarget.seeking) recordPlaybackSample(event.currentTarget);
        videoKnownPlaying = false;
        if (consumeApplePlayRejection(event.currentTarget)) return;
        reportEvent(EVENTS.PAUSE);
    };
    const handleTimeUpdate = event => {
        if (!isCurrentVideoEvent(event)) return;
        const video = event.currentTarget;
        if (video.seeking) return;
        if (pendingSeekBaseline !== null) {
            if (!seekDebounceTimer && Date.now() - pendingSeekBaselineAt > 2000) {
                pendingSeekBaseline = null;
                pendingSeekBaselineAt = 0;
            } else {
                return;
            }
        }
        recordPlaybackSample(video);
    };
    // Host Control Mode: a 'waiting' (buffering) event opens a grace window so the
    // pause it may trigger isn't misread as a deliberate guest action (EC-1).
    const handleWaiting = event => {
        if (isCurrentVideoEvent(event)) {
            hcmBufferingUntil = Date.now() + HCM_BUFFERING_GRACE_MS;
            markPlaybackStalled(event.currentTarget);
        }
    };

    // Seek filtering: ignore HLS/DASH buffering micro-seeks.
    // Only relay if delta >= MIN_SEEK_DELTA AND not already debouncing.
    const handleSeeked = event => {
        if (!isCurrentVideoEvent(event)) return;
        const video = event.currentTarget;
        const current = getSyncCurrentTime(video);
        if (current === null) return;

        // Step 0: Programmatic SEEK @ 0 issued by Episode Sync v2 prepare phase
        if (episodeSyncV2State?.phase === 'prepare'
            && episodeSyncV2State.programmaticSeekPending
            && video === episodeSyncV2State.video
            && Math.abs(current) < EPISODE_SYNC_V2_KEYFRAME_TOLERANCE_SECONDS) {
            episodeSyncV2State.programmaticSeekPending = false;
            expectedSeekTime = null;
            lastReportedSeekTime = current;
            pendingSeekBaseline = null;
            pendingSeekBaselineAt = 0;
            recordPlaybackSample(video, current);
            return;
        }

        // Step 1: Check expectedSeekTime (programmatic seek from remote peer)
        if (expectedSeekTime !== null && Date.now() - expectedSeekTimeAt > 15000) {
            expectedSeekTime = null;
        }
        if (expectedSeekTime !== null) {
            if (Math.abs(current - expectedSeekTime) < EXPECTED_SEEK_TOLERANCE_SEC) {
                // Video arrived at (or keyframe-snapped near) the expected time.
                // Safely clear and ignore instead of echoing the settled time.
                expectedSeekTime = null;
                lastReportedSeekTime = current;
                pendingSeekBaseline = null;
                pendingSeekBaselineAt = 0;
                recordPlaybackSample(video, current);
                return;
            } else {
                // User manually scrubbed to a DIFFERENT time while we were buffering
                expectedSeekTime = null;
            }
        }

        // Step 2: Suppress during visibility grace period (tab re-focus ghost events)
        if (Date.now() < visibilityGraceUntil) {
            pendingSeekBaseline = null;
            pendingSeekBaselineAt = 0;
            recordPlaybackSample(video, current);
            return;
        }

        // Step 2b: Hidden tabs cannot receive a deliberate user seek. Absorb
        // player housekeeping/segment-recovery seeks into the baseline.
        if (typeof document !== 'undefined' && document.hidden) {
            if (seekDebounceTimer) {
                clearTimeout(seekDebounceTimer);
                seekDebounceTimer = null;
            }
            pendingSeekBaseline = null;
            pendingSeekBaselineAt = 0;
            lastReportedSeekTime = current;
            recordPlaybackSample(video, current);
            return;
        }

        const now = Date.now();
        const baseline = getSeekBaseline(now);
        const delta = baseline !== null ? Math.abs(current - baseline) : null;
        const deltaStr = delta !== null ? `Δ${delta.toFixed(2)}s` : 'Δ?';

        // Step 3: Delta check — skip micro-seeks (HLS/DASH segment gaps, buffering, etc.)
        if (baseline !== null && delta < MIN_SEEK_DELTA) {
            if (seekDebounceTimer) {
                clearTimeout(seekDebounceTimer);
                seekDebounceTimer = null;
            }
            pendingSeekBaseline = null;
            pendingSeekBaselineAt = 0;
            recordPlaybackSample(video, current, now);
            reportLog(`[Seek] Filtered (${deltaStr} < ${MIN_SEEK_DELTA}s threshold) @ ${current.toFixed(2)}s — not relayed`, 'warn');
            return;
        }

        // `seeking` normally captured the local state synchronously. Keep this
        // as a fallback for players that emit only `seeked`, without replacing
        // the earlier paused/playing state after an async stale action resolves.
        if (!canonicalSupersedingLocalState) {
            cancelCanonicalMediaApply(EVENTS.SEEK, video);
        }

        // Step 4: Debounce rapid consecutive seeks (e.g. scrubbing)
        // — wait 300ms for the user to settle before relaying
        if (seekDebounceTimer) clearTimeout(seekDebounceTimer);
        seekDebounceTimer = setTimeout(() => {
            seekDebounceTimer = null;
            if (activeVideo !== video || findVideo() !== video) return;
            const v = video;
            const settled = getSyncCurrentTime(v);
            if (settled === null) {
                pendingSeekBaseline = null;
                pendingSeekBaselineAt = 0;
                return;
            }
            const finalDelta = baseline !== null ? Math.abs(settled - baseline) : null;
            const finalDeltaStr = finalDelta !== null ? `Δ${finalDelta.toFixed(2)}s` : 'Δ?';
            lastReportedSeekTime = settled;
            pendingSeekBaseline = null;
            pendingSeekBaselineAt = 0;
            recordPlaybackSample(v, settled);
            // The player may have snapped back to where playback started (e.g.
            // a failed/rejected seek). Do not relay a settled position that never
            // left the filtered micro-seek threshold.
            if (finalDelta !== null && finalDelta < MIN_SEEK_DELTA) {
                reportLog(`[Seek] Filtered on settle (${finalDeltaStr} < ${MIN_SEEK_DELTA}s threshold) @ ${settled.toFixed(2)}s — not relayed`, 'warn');
                return;
            }
            reportLog(`[Seek] Relayed @ ${settled.toFixed(2)}s (${finalDeltaStr})`, 'info');
            // A relayed seek while a play watchdog is pending means the player
            // state moved on — the pending play can no longer be confirmed.
            cancelApplePlayWatchdog('seek_during_window');
            reportEvent(EVENTS.SEEK);
        }, 300);
    };

    const handleSeeking = event => {
        if (!isCurrentVideoEvent(event)) return;
        const video = event.currentTarget;
        const current = getSyncCurrentTime(video);
        if (current === null) return;
        if (episodeSyncV2State?.phase === 'prepare'
            && episodeSyncV2State.programmaticSeekPending
            && video === episodeSyncV2State.video
            && Math.abs(current) < EPISODE_SYNC_V2_KEYFRAME_TOLERANCE_SECONDS) return;
        if (expectedSeekTime !== null && Date.now() - expectedSeekTimeAt > 15000) {
            expectedSeekTime = null;
        }
        if (expectedSeekTime !== null && Math.abs(current - expectedSeekTime) < EXPECTED_SEEK_TOLERANCE_SEC) return;
        if (Date.now() < visibilityGraceUntil) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        const now = Date.now();
        if (pendingSeekBaseline === null) {
            const b = getSeekBaseline(now);
            if (b !== null) {
                pendingSeekBaseline = b;
                pendingSeekBaselineAt = now;
            }
        }
        const delta = pendingSeekBaseline !== null ? Math.abs(current - pendingSeekBaseline) : null;
        if (delta !== null && delta < MIN_SEEK_DELTA) return;
        cancelCanonicalMediaApply(EVENTS.SEEK, video);
    };


    let lastVideoSrc = undefined;

    // Episode detection signals deliberately keep polling after either side of
    // the common metadata race. Some players update MediaSession before media is
    // ready; others fire loadeddata before updating the title.
    const handleLoadedData = event => {
        if (isCurrentVideoEvent(event)) checkEpisodeTransition('loadeddata');
    };
    const handleLoadStart = event => {
        if (!isCurrentVideoEvent(event)) return;
        cancelPlayPauseCoalesce();
        checkEpisodeTransition('loadstart');
    };
    const handleEmptied = event => {
        if (!isCurrentVideoEvent(event)) return;
        videoKnownPlaying = false;
        resetSeekTracking();
        expectedSeekTime = null;
        if (seekDebounceTimer) {
            clearTimeout(seekDebounceTimer);
            seekDebounceTimer = null;
        }
        cancelPlayPauseCoalesce();
        checkEpisodeTransition('emptied');
    };
    const handleEnded = event => {
        if (isCurrentVideoEvent(event)) videoKnownPlaying = false;
        if (!isCurrentVideoEvent(event) || !_autoSyncEnabled) return;
        const video = event.currentTarget;
        // An ended film/YouTube video has no next episode to transition to.
        // Do NOT mark it transition-like: that would quarantine the user's
        // replay/seek for the full 30s candidate window.
        ensureEpisodeTransitionCandidate(video, 'ended', {
            baselineSource: getEpisodeSource(video),
            nearBoundary: true,
            transitionLike: false,
            quarantineEvents: true
        });
    };

    /**
     * Removes KoalaSync media event listeners from a detached or replaced video element.
     */
    function detachVideoListeners(video) {
        if (!video) return;
        const handlers = video._koalaHandlers;
        if (handlers) {
            video.removeEventListener('play', handlers.play);
            if (handlers.playing) video.removeEventListener('playing', handlers.playing);
            video.removeEventListener('pause', handlers.pause);
            if (handlers.timeupdate) video.removeEventListener('timeupdate', handlers.timeupdate);
            if (handlers.seeking) video.removeEventListener('seeking', handlers.seeking);
            video.removeEventListener('seeked', handlers.seeked);
            video.removeEventListener('loadeddata', handlers.loadeddata);
            if (handlers.loadstart) video.removeEventListener('loadstart', handlers.loadstart);
            if (handlers.emptied) video.removeEventListener('emptied', handlers.emptied);
            if (handlers.ended) video.removeEventListener('ended', handlers.ended);
            if (handlers.waiting) video.removeEventListener('waiting', handlers.waiting);
            delete video._koalaHandlers;
        }
        try { delete video.dataset.koalaAttached; } catch (_e) { /* detached element */ }
        attachedVideos.delete(video);
        if (activeVideo === video) activeVideo = null;
    }

    /**
     * Cancels pending debounce, coalescing, quarantine, and watchdog timers for the current video.
     */
    function cancelPendingVideoEvents({ preserveEpisodeCandidate = false } = {}) {
        if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
        pendingSeekBaseline = null;
        pendingSeekBaselineAt = 0;
        expectedSeekTime = null;
        cancelPlayPauseCoalesce();
        cancelApplePlayWatchdog('video_events_cancelled');
        discardEpisodeTransitionQuarantine();
        if (!preserveEpisodeCandidate) {
            clearEpisodeTransitionCandidate();
        }
        episodeTransitionNoiseVideo = null;
        episodeTransitionNoiseUntil = 0;
    }

    /**
     * Attaches media event listeners to the currently selected video element.
     */
    function setupListeners() {
        if (destroyed) return;
        const video = findVideo();
        const previousVideo = activeVideo;
        const playerChanged = !!previousVideo && previousVideo !== video;
        if (activeVideo !== video) {
            videoKnownPlaying = false;
            resetSeekTracking();
            const briefUnmount = !video && !!previousVideo && !!lastKnownMediaTitle;
            cancelPendingVideoEvents({ preserveEpisodeCandidate: briefUnmount });
            if (briefUnmount) {
                if (episodeUnmountGraceTimer) clearTimeout(episodeUnmountGraceTimer);
                episodeUnmountGraceTimer = setTimeout(() => {
                    episodeUnmountGraceTimer = null;
                    if (!findVideo()) clearEpisodeTransitionCandidate();
                }, EPISODE_UNMOUNT_GRACE_MS);
            } else if (episodeUnmountGraceTimer) {
                clearTimeout(episodeUnmountGraceTimer);
                episodeUnmountGraceTimer = null;
            }
        }
        for (const attached of [...attachedVideos]) {
            if (attached !== video) detachVideoListeners(attached);
        }
        activeVideo = video || null;
        if (video) {
            if (currentAudioVideo && currentAudioVideo !== video) {
                bypassCurrentAudioProcessing();
            }
            const existing = video._koalaHandlers;
            if (existing) detachVideoListeners(video);
            activeVideo = video;
            video._koalaHandlers = {
                play: handlePlay,
                playing: handlePlaying,
                pause: handlePause,
                timeupdate: handleTimeUpdate,
                seeking: handleSeeking,
                seeked: handleSeeked,
                loadeddata: handleLoadedData,
                loadstart: handleLoadStart,
                emptied: handleEmptied,
                ended: handleEnded,
                waiting: handleWaiting
            };
            video.addEventListener('play', handlePlay);
            video.addEventListener('playing', handlePlaying);
            video.addEventListener('pause', handlePause);
            video.addEventListener('timeupdate', handleTimeUpdate);
            video.addEventListener('seeking', handleSeeking);
            video.addEventListener('seeked', handleSeeked);
            video.addEventListener('loadeddata', handleLoadedData);
            video.addEventListener('loadstart', handleLoadStart);
            video.addEventListener('emptied', handleEmptied);
            video.addEventListener('ended', handleEnded);
            video.addEventListener('waiting', handleWaiting);
            attachedVideos.add(video);
            video.dataset.koalaAttached = 'true';
            if (!video.seeking) recordPlaybackSample(video);
            if (playerChanged) checkEpisodeTransition('player_changed');
            lastVideoSrc = video.currentSrc || video.src || null;

            if (!lastKnownMediaTitle) {
                lastKnownMediaTitle = getMediaTitle();
            }

            if (_audioSettings && _audioProcessingAllowed) applyAudioSettings(video, _audioSettings);
        }
    }

    // SPA Navigation Handler (MutationObserver)
    let lastMutate = 0;
    let observerTimeout = null;

    function checkVideo() {
        if (destroyed) return;
        lastMutate = Date.now();
        observeSameOriginFrames();
        if (_autoSkipEmbyEnabled) evaluateEmbyAutoSkip();
        const video = findVideo();

        if (!video && lastVideoSrc !== undefined) {
            setupListeners();
            reportLog('Video element removed from page', 'warn');
            lastVideoSrc = undefined;
            closeAudioContext();
            requestMediaTargetRefresh('video_removed');
            return;
        }

        if (!video) {
            setupListeners();
            if (isEmbeddedContentFrame || document.querySelector('iframe, frame')) {
                requestMediaTargetRefresh('video_missing');
            }
            return;
        }

        const currentSrc = video.currentSrc || video.src || null;

        if (!video.dataset.koalaAttached || (lastVideoSrc !== undefined && currentSrc && lastVideoSrc !== currentSrc)) {
            if (lastVideoSrc !== undefined && currentSrc && lastVideoSrc !== currentSrc) {
                cancelPlayPauseCoalesce();
                resetSeekTracking();
                expectedSeekTime = null;
                if (seekDebounceTimer) {
                    clearTimeout(seekDebounceTimer);
                    seekDebounceTimer = null;
                }
                checkEpisodeTransition('source_changed');
            }
            setupListeners();
        }
    }

    // Frame documents get their own observer registration: mutations inside an
    // iframe never bubble into the parent document's observer, so without this
    // a late-loading player frame would go unnoticed.
    let observedDocs = new WeakSet();
    const hookedFrames = new Set();
    function observeSameOriginFrames() {
        if (destroyed) return;
        const docs = collectSameOriginDocuments();
        for (const doc of docs) {
            if (doc === document || observedDocs.has(doc)) continue;
            if (!doc.documentElement) continue;
            observedDocs.add(doc);
            observer.observe(doc.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['style', 'class', 'hidden', 'aria-hidden']
            });
        }
        // Ad and SPA frames get torn down and recreated constantly; drop the
        // detached ones so the hook set doesn't grow for the page's lifetime.
        for (const frame of hookedFrames) {
            if (frame.isConnected) continue;
            frame.removeEventListener('load', onFrameLoad);
            hookedFrames.delete(frame);
        }
        for (const doc of docs) {
            for (const frame of doc.querySelectorAll('iframe, frame')) {
                if (hookedFrames.has(frame)) continue;
                hookedFrames.add(frame);
                frame.addEventListener('load', onFrameLoad);
            }
        }
    }

    function onFrameLoad() {
        if (destroyed) return;
        // A reload swaps in a fresh document. Re-observe from scratch instead of
        // only adding the new one, so the observer stops holding the dead
        // document's tree.
        observer.disconnect();
        observedDocs = new WeakSet();
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden', 'aria-hidden']
        });
        observeSameOriginFrames();
        checkVideo();
    }

    const observer = new MutationObserver(() => {
        if (destroyed) return;
        const now = Date.now();
        if (now - lastMutate >= 1000) {
            checkVideo();
        } else {
            if (observerTimeout) clearTimeout(observerTimeout);
            observerTimeout = setTimeout(checkVideo, 1000 - (now - lastMutate));
        }
    });
    observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden']
    });
    observeSameOriginFrames();

    // --- SHARED_HEARTBEAT_INJECT_START ---
    const HEARTBEAT_INTERVAL_VAL = 15000;
    // --- SHARED_HEARTBEAT_INJECT_END ---

    // Heartbeat Refactoring (Self-scheduling setTimeout with proactive heartbeat scheduling)
    let heartbeatTimeout = null;
    let proactiveHeartbeatTimeout = null;
    let heartbeatErrorCount = 0;

    function sendHeartbeat() {
        if (destroyed) return;
        const video = findVideo();
        if (!video) return;

        const mediaTitle = (navigator.mediaSession && navigator.mediaSession.metadata) ? navigator.mediaSession.metadata.title : null;
        runtimeMessage({
            type: 'HEARTBEAT',
            payload: {
                playbackState: video.paused ? 'paused' : 'playing',
                currentTime: getSyncCurrentTime(video),
                mediaTitle: mediaTitle,
                volume: video.volume,
                muted: video.muted
            }
        }).catch(err => {
            if (err.message.includes('Extension context invalidated')) {
                heartbeatErrorCount++;
                if (heartbeatErrorCount === 1) {
                    reportLog('Extension reloaded. Please refresh the page if sync stops working.', 'warn');
                }
                if (heartbeatTimeout) clearTimeout(heartbeatTimeout);
                if (proactiveHeartbeatTimeout) clearTimeout(proactiveHeartbeatTimeout);
                observer.disconnect();
                observedDocs = new WeakSet();
            }
        });
    }

    function schedulePeriodicHeartbeat() {
        if (destroyed || pageSuspended) return;
        if (heartbeatTimeout) clearTimeout(heartbeatTimeout);
        heartbeatTimeout = setTimeout(() => {
            if (destroyed || pageSuspended) return;
            sendHeartbeat();
            schedulePeriodicHeartbeat();
        }, HEARTBEAT_INTERVAL_VAL);
    }

    function scheduleProactiveHeartbeat() {
        if (destroyed || pageSuspended) return;
        if (proactiveHeartbeatTimeout) clearTimeout(proactiveHeartbeatTimeout);
        proactiveHeartbeatTimeout = setTimeout(() => {
            if (destroyed || pageSuspended) return;
            sendHeartbeat();
            schedulePeriodicHeartbeat(); // Reschedules the next periodic check to be exactly 15s from now
        }, 500); // 500ms stabilization delay
    }

    // Initial Setup
    setupListeners();
    checkVideo();

    // Maintain a persistent keep-alive port connection to prevent background SW suspension
    let keepAlivePort = null;
    function connectKeepAlivePort() {
        if (destroyed || pageSuspended) return;
        try {
            if (chrome.runtime.id) {
                keepAlivePort = chrome.runtime.connect({ name: 'keepAlive' });
                keepAlivePort.onDisconnect.addListener(() => {
                    keepAlivePort = null;
                    if (!destroyed && !pageSuspended) scheduleLifecycleTimeout(connectKeepAlivePort, 1000);
                });
            }
        } catch (_e) {
            // Extension context invalidated or disabled
        }
    }

    function destroyContentScript({ preserveAudioRoute = false } = {}) {
        if (destroyed) return;
        destroyed = true;

        try {
            window.postMessage({ __koalaPageApiPlayer: PAGE_API_PLAYER_BRIDGE, kind: 'destroy' }, '*');
        } catch (_e) { /* page is already tearing down */ }
        window.KOALA_PAGE_API_PLAYER_ENABLED = false;
        for (const pending of pendingPageApiActions.values()) {
            clearTimeout(pending.timeout);
            pending.resolve(false);
        }
        pendingPageApiActions.clear();

        for (const timer of Object.values(_suppressTimers)) clearTimeout(timer);
        _suppressTimers = {};
        for (const hold of canonicalRestorePlaySuppressions) clearTimeout(hold.timeout);
        canonicalRestorePlaySuppressions.clear();
        for (const timer of lifecycleTimeouts) clearTimeout(timer);
        lifecycleTimeouts.clear();
        for (const timer of seekPollTimers) clearInterval(timer);
        seekPollTimers.clear();

        if (hcmDialogTimer) { clearTimeout(hcmDialogTimer); hcmDialogTimer = null; }
        if (episodeTransitionDebounce) { clearTimeout(episodeTransitionDebounce); episodeTransitionDebounce = null; }
        if (episodeMetadataPollTimer) { clearInterval(episodeMetadataPollTimer); episodeMetadataPollTimer = null; }
        if (episodeUnmountGraceTimer) { clearTimeout(episodeUnmountGraceTimer); episodeUnmountGraceTimer = null; }
        window.removeEventListener('hashchange', handleSpaNavigation);
        window.removeEventListener('popstate', handleSpaNavigation);
        cancelPendingVideoEvents();
        if (observerTimeout) { clearTimeout(observerTimeout); observerTimeout = null; }
        if (heartbeatTimeout) { clearTimeout(heartbeatTimeout); heartbeatTimeout = null; }
        if (proactiveHeartbeatTimeout) { clearTimeout(proactiveHeartbeatTimeout); proactiveHeartbeatTimeout = null; }
        stopLobbyPoll();
        stopEpisodeSyncV2Poll();
        cancelEmbyAutoSkipTimer('idle');
        episodeSyncV2Generation++;
        episodeSyncV2State = null;
        hcmDeferredSnapPending = false;

        observer.disconnect();
        observedDocs = new WeakSet();
        for (const frame of hookedFrames) {
            try { frame.removeEventListener('load', onFrameLoad); } catch (_e) { /* frame is gone */ }
        }
        hookedFrames.clear();
        if (keepAlivePort) {
            try { keepAlivePort.disconnect(); } catch (_e) { /* already disconnected */ }
            keepAlivePort = null;
        }

        for (const video of [...attachedVideos]) detachVideoListeners(video);
        attachedVideos.clear();
        activeVideo = null;

        document.removeEventListener('keydown', _hcmGesture, true);
        document.removeEventListener('pointerdown', _hcmGesture, true);
        document.removeEventListener('click', handleEmbyNextEpisodeClick, true);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        window.removeEventListener('pagehide', handlePageHide);
        window.removeEventListener('pageshow', handlePageShow);
        window.removeEventListener('resize', handleMediaFrameResize);
        window.removeEventListener('message', handlePageApiMessage);
        if (hcmBadgeDomReadyHandler) {
            document.removeEventListener('DOMContentLoaded', hcmBadgeDomReadyHandler);
            hcmBadgeDomReadyHandler = null;
        }

        hcmRemoveDialog();
        hcmRemoveBadge();
        bypassCurrentAudioProcessing();
        // Deselecting a tab must not silence it. The page keeps playing on its
        // own after KoalaSync lets go, so tearing down the AudioContext here
        // left the previous target mute until it was reloaded.
        if (!preserveAudioRoute) closeAudioContext();
        try { window.koalaSyncChatOverlay?.destroy?.(); } catch (_e) { /* invalidated chat context */ }
        try { window.koalaSyncHud?.destroy?.(); } catch (_e) { /* invalidated hud context */ }

        try { chrome.storage.onChanged.removeListener(handleStorageChanged); } catch (_e) { /* invalidated context */ }
        try { chrome.runtime.onMessage.removeListener(handleRuntimeMessage); } catch (_e) { /* invalidated context */ }

        window.koalaSyncInjected = false;
        delete window.koalaSyncContentController;
    }

    window.koalaSyncContentController = { destroy: destroyContentScript };
    connectKeepAlivePort();

    schedulePeriodicHeartbeat();

    // Immediate heartbeat on injection — populate peer data without waiting 15s
    scheduleLifecycleTimeout(() => sendHeartbeat(), 300);

    const handleSpaNavigation = () => {
        if (destroyed || pageSuspended || !_autoSyncEnabled) return;
        scheduleLifecycleTimeout(() => checkEpisodeTransition('spa_nav'), 150);
    };
    window.addEventListener('hashchange', handleSpaNavigation);
    window.addEventListener('popstate', handleSpaNavigation);

    // Lightweight metadata poll catches MSE/SPA episode changes that swap
    // SourceBuffers or MediaSession metadata without firing loadstart/loadeddata.
    episodeMetadataPollTimer = setInterval(() => {
        if (destroyed || pageSuspended || !_autoSyncEnabled) return;
        const title = getMediaTitle();
        if (title && lastKnownMediaTitle && !sameEpisode(title, lastKnownMediaTitle)) {
            checkEpisodeTransition('metadata_poll');
        }
        if (_autoSkipEmbyEnabled) evaluateEmbyAutoSkip();
    }, 2000);

    // Episode Auto-Sync: Boot recovery — check if background has an active lobby
    runtimeMessage({ type: 'CONTENT_BOOT' }, (res) => {
        if (destroyed || chrome.runtime.lastError) return;
        if (res?.episodeSyncV2) {
            if (res.episodeSyncV2.phase === 'prepare') {
                prepareEpisodeSyncV2(res.episodeSyncV2).catch(() => {});
            } else if (res.episodeSyncV2.phase === 'execute') {
                // Keep transaction state synced without re-entering lobby after reload.
                startEpisodeSyncV2Lobby(res.episodeSyncV2);
                if (episodeSyncV2State) episodeSyncV2State.phase = 'execute';
            } else {
                startEpisodeSyncV2Lobby(res.episodeSyncV2);
            }
        } else if (res && res.lobbyActive && res.expectedTitle) {
            reportLog(`Boot: Active lobby detected for "${res.expectedTitle}"`, 'info');
            startLobbyPoll(res.expectedTitle);
        }
    });

    // Host Control Mode: fetch current room mode/role on injection (we may have
    // been injected after ROOM_DATA already arrived, missing the broadcast).
    runtimeMessage({ type: 'GET_CONTROL_MODE' }, (res) => {
        if (destroyed || chrome.runtime.lastError || !res) return;
        hcmControlMode = res.controlMode || 'everyone';
        hcmAmController = !!res.amController;
        hcmHostPeerId = res.hostPeerId || null;
        // Re-adopt persisted desync after a page reload so we don't start synced
        // while background still relays us as "Solo" to the host (split-brain).
        // Only when we're actually a gated guest — never adopt a stale flag as a
        // controller or in 'everyone' mode (would self-label "Solo" / ignore commands).
        if (res.desynced && res.controlMode === 'host-only' && !res.amController && !hcmDesynced) {
            hcmDesynced = true;
            hcmShowBadge();
        }
    });

    // Pull localized strings for the in-page dialog/badge (English fallback above).
    runtimeMessage({ type: 'GET_HCM_STRINGS' }, (res) => {
        if (destroyed || chrome.runtime.lastError || !res) return;
        Object.keys(hcmStrings).forEach(k => { if (res[k]) hcmStrings[k] = res[k]; });
        // If the badge is already showing (early desync), refresh its text in place.
        // Re-creating the host element nukes the click target mid-poll and can drop a
        // click that landed between remove() and the re-create (L-4).
        if (hcmBadgeHost) {
            const span = hcmBadgeHost.shadowRoot && hcmBadgeHost.shadowRoot.querySelector('span');
            if (span) span.textContent = '● ' + hcmStrings.badge;
        }
    });

})();
