/* Interactive KoalaSync Tutorial Sandbox
 * Tactile, fully localized simulator of both Host and Guest flows with zero dependencies.
 */
(() => {
    'use strict';

    const DURATION = 45 * 60; // 45:00 sample episode
    const START_TIME = 12 * 60 + 34; // 12:34
    const ROOM_ID = 'SILENT-EAGLE-90';

    const formatTime = (sec) => {
        const clamped = Math.max(0, Math.min(DURATION, Math.round(sec)));
        const m = Math.floor(clamped / 60);
        const s = clamped % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };

    const readText = (el) => {
        if (!el) return '';
        const de = document.documentElement.classList.contains('lang-de');
        const localized = el.querySelector(de ? '[lang="de"]' : '[lang="en"]');
        return (localized || el).textContent.trim();
    };

    const parseStrings = (root) => {
        const script = root.querySelector('script[data-ksm-strings]');
        if (!script) return null;
        try {
            return JSON.parse(script.textContent || '{}');
        } catch (_) {
            return null;
        }
    };

    const initSandbox = (root) => {
        if (!root || root.dataset.ksmReady === '1') return;
        root.dataset.ksmReady = '1';

        const dictRaw = parseStrings(root);
        const isReducedMotion = (() => {
            try {
                return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            } catch (_) {
                return false;
            }
        })();

        const state = {
            role: root.getAttribute('data-default-role') === 'guest' ? 'guest' : 'host',
            step: 1, // 1: create/open invite, 2: invite/join, 3: pick tab, 4: sync live
            activeTab: 'room', // room | sync | status | settings
            browserTab: root.getAttribute('data-default-role') === 'guest' ? 'join' : 'video', // video | join
            roomJoined: false,
            inviteCopied: false,
            miraJoined: false,
            videoPicked: false,
            videoSource: 'netflix', // netflix | youtube
            selectOpen: false,
            playing: false,
            lastActor: 'you',
            youTime: START_TIME,
            miraTime: START_TIME,
            hostOnly: false,
            autoSyncMs: '1500',
            autoTour: false,
            activity: [],
            toastTimer: null,
            miraTimer: null,
            pulseTimer: null,
            autoTimer: null,
            lastTick: Date.now()
        };

        // Localized copy resolver: reads flat 15-lang map (tutorial.html) or {en,de} map (join.html)
        const t = (key, fallback, vars) => {
            const de = document.documentElement.classList.contains('lang-de');
            let value = '';
            if (dictRaw) {
                if (dictRaw.en && dictRaw.de) {
                    const pack = de ? dictRaw.de : dictRaw.en;
                    value = pack && pack[key] ? pack[key] : '';
                } else if (dictRaw[key]) {
                    value = dictRaw[key];
                }
            }
            if (!value) value = de ? fallback[1] : fallback[0];
            if (vars) {
                for (const [k, v] of Object.entries(vars)) {
                    value = value.replace(`{${k}}`, v);
                }
            }
            return value;
        };

        const ui = {
            roleBtns: root.querySelectorAll('[data-ksm-role]'),
            stepBtns: root.querySelectorAll('[data-ksm-step]'),
            progressBar: root.querySelector('.ksm-tour-fill'),
            autoBtn: root.querySelector('[data-ksm-action="auto"]'),
            resetBtn: root.querySelector('[data-ksm-action="reset"]'),
            browserTabs: root.querySelectorAll('[data-ksm-btab]'),
            urlText: root.querySelector('[data-ksm-url]'),
            videoView: root.querySelector('[data-ksm-view="video"]'),
            joinView: root.querySelector('[data-ksm-view="join"]'),
            joinBtn: root.querySelector('[data-ksm-action="join-from-page"]'),
            player: root.querySelector('.ksm-player'),
            playerTitle: root.querySelector('[data-ksm-player-title]'),
            playerSub: root.querySelector('[data-ksm-player-sub]'),
            playerStatusPill: root.querySelector('[data-ksm-player-pill]'),
            playerOverlayBtn: root.querySelector('[data-ksm-action="player-overlay"]'),
            playerPlayBtn: root.querySelector('[data-ksm-action="player-toggle"]'),
            playerScrub: root.querySelector('[data-ksm-scrub]'),
            playerTime: root.querySelector('[data-ksm-time]'),
            youBar: root.querySelector('[data-ksm-you-bar]'),
            miraBar: root.querySelector('[data-ksm-mira-bar]'),
            youTimeEl: root.querySelector('[data-ksm-you-time]'),
            miraTimeEl: root.querySelector('[data-ksm-mira-time]'),
            driftChip: root.querySelector('[data-ksm-drift]'),
            miraWatchCard: root.querySelector('[data-ksm-mira-card]'),
            simDriftBtn: root.querySelector('[data-ksm-action="drift"]'),
            miraPauseBtn: root.querySelector('[data-ksm-action="mira-toggle"]'),
            tabs: root.querySelectorAll('[data-ksm-tab]'),
            panes: root.querySelectorAll('[data-ksm-pane]'),
            createBtn: root.querySelector('[data-ksm-action="create"]'),
            guestJoinBtn: root.querySelector('[data-ksm-action="guest-join"]'),
            copyBtns: root.querySelectorAll('[data-ksm-action="copy"]'),
            gotoSyncBtn: root.querySelector('[data-ksm-action="goto-sync"]'),
            roomIdleHost: root.querySelector('[data-ksm-room="idle-host"]'),
            roomIdleGuest: root.querySelector('[data-ksm-room="idle-guest"]'),
            roomActive: root.querySelector('[data-ksm-room="active"]'),
            miraPeer: root.querySelector('[data-ksm-peer-mira]'),
            youBadge: root.querySelector('[data-ksm-you-badge]'),
            miraBadge: root.querySelector('[data-ksm-mira-badge]'),
            selectTrigger: root.querySelector('[data-ksm-action="toggle-select"]'),
            selectLabel: root.querySelector('[data-ksm-select-label]'),
            selectMenu: root.querySelector('[data-ksm-select-menu]'),
            selectOpts: root.querySelectorAll('[data-ksm-pick-video]'),
            selectHint: root.querySelector('[data-ksm-select-hint]'),
            controlsWrap: root.querySelector('[data-ksm-controls]'),
            playBtn: root.querySelector('[data-ksm-action="play"]'),
            pauseBtn: root.querySelector('[data-ksm-action="pause"]'),
            syncBtn: root.querySelector('[data-ksm-action="sync"]'),
            jumpBtn: root.querySelector('[data-ksm-action="jump"]'),
            activityList: root.querySelector('[data-ksm-activity]'),
            toast: root.querySelector('[data-ksm-toast]'),
            coachText: root.querySelector('[data-ksm-coach]'),
            statusRoom: root.querySelector('[data-ksm-status-room]'),
            statusDrift: root.querySelector('[data-ksm-status-drift]'),
            statusState: root.querySelector('[data-ksm-status-state]'),
            hostOnlyToggle: root.querySelector('[data-ksm-setting="host-only"]'),
            thresholdSelect: root.querySelector('[data-ksm-setting="threshold"]'),
            hostLockNote: root.querySelector('[data-ksm-host-lock]')
        };

        const showToast = (message) => {
            if (!ui.toast) return;
            ui.toast.textContent = message;
            ui.toast.classList.add('is-visible');
            window.clearTimeout(state.toastTimer);
            state.toastTimer = window.setTimeout(() => {
                ui.toast.classList.remove('is-visible');
            }, 2200);
        };

        const triggerSyncPulse = (direction = 'popup-to-player') => {
            if (isReducedMotion) return;
            root.classList.remove('is-pulsing', 'is-pulsing-reverse');
            void root.offsetWidth;
            root.classList.add(direction === 'player-to-popup' ? 'is-pulsing-reverse' : 'is-pulsing');
            window.clearTimeout(state.pulseTimer);
            state.pulseTimer = window.setTimeout(() => {
                root.classList.remove('is-pulsing', 'is-pulsing-reverse');
            }, 720);
        };

        const pushActivity = (actionKey, fallbackPair, actor, atTime) => {
            state.activity.unshift({ actionKey, fallbackPair, actor, atTime });
            state.activity = state.activity.slice(0, 3);
            renderActivity();
        };

        const renderActivity = () => {
            if (!ui.activityList) return;
            ui.activityList.innerHTML = '';
            const rows = state.activity.length
                ? state.activity.map(item => {
                    const who = item.actor === '__you__' ? t('you', ['You', 'Du']) : item.actor;
                    return `${t(item.actionKey, item.fallbackPair)} · ${formatTime(item.atTime)} · ${who}`;
                })
                : [t('waiting', ['Ready — press Play to test sync', 'Bereit – drück Play zum Testen'])];
            rows.forEach((line, idx) => {
                const div = document.createElement('div');
                div.className = idx === 0 ? 'ksm-activity-row is-latest' : 'ksm-activity-row';
                const dot = document.createElement('i');
                const span = document.createElement('span');
                span.textContent = line;
                div.appendChild(dot);
                div.appendChild(span);
                ui.activityList.appendChild(div);
            });
        };

        const canControl = () => !(state.hostOnly && state.role === 'guest');

        const clearSpotlight = () => {
            root.querySelectorAll('.is-spotlight').forEach(el => el.classList.remove('is-spotlight'));
        };

        const setSpotlight = (el) => {
            clearSpotlight();
            if (el) el.classList.add('is-spotlight');
        };

        const updateCoach = () => {
            let text = '';
            let target = null;

            if (!state.roomJoined) {
                if (state.role === 'host') {
                    text = t('coach-1-host', [
                        'Step 1: Click "+ Create New Room" in the popup to start.',
                        'Schritt 1: Klick im Popup auf „+ Neuer Raum“, um zu starten.'
                    ]);
                    target = ui.createBtn;
                } else {
                    text = t('coach-1-guest', [
                        'Step 1: Click "Join Room" to connect using your friend’s link.',
                        'Schritt 1: Klick auf „Beitreten“, um dem Link deines Hosts zu folgen.'
                    ]);
                    target = state.browserTab === 'join' ? ui.joinBtn : ui.guestJoinBtn;
                }
            } else if (state.role === 'host' && !state.inviteCopied && !state.miraJoined) {
                text = t('coach-2-host', [
                    'Step 2: Copy the invite link — Mira will join right after.',
                    'Schritt 2: Kopier den Einladungslink – Mira tritt gleich darauf bei.'
                ]);
                target = ui.copyBtns[0] || null;
            } else if (state.activeTab !== 'sync' && !state.videoPicked) {
                text = t('coach-2-sync', [
                    'Nice! Now switch to the Sync tab to pick your video.',
                    'Super! Wechsel jetzt zum Sync-Tab, um dein Video zu wählen.'
                ]);
                target = ui.gotoSyncBtn || root.querySelector('[data-ksm-tab="sync"]');
            } else if (!state.videoPicked) {
                text = t('coach-3', [
                    'Step 3: Open "Select Video" and choose your open streaming tab.',
                    'Schritt 3: Öffne „Video auswählen“ und wähle deinen laufenden Video-Tab.'
                ]);
                target = ui.selectTrigger;
            } else if (!state.playing && state.activity.length === 0) {
                text = t('coach-4', [
                    'Step 4: Press Play, scrub the timeline, or test "Simulate drift"!',
                    'Schritt 4: Drück Play, spul im Player oder teste „Drift testen“!'
                ]);
                target = canControl() ? ui.playBtn : ui.syncBtn;
            } else {
                const drift = Math.abs(state.youTime - state.miraTime);
                if (drift >= 1.5) {
                    text = t('coach-drift', [
                        'Out of sync! Press "Sync" or "Jump to Others" to snap back.',
                        'Auseinandergedriftet! Drück „Sync“ oder „Zu anderen springen“.'
                    ]);
                    target = ui.syncBtn;
                } else {
                    text = t('coach-done', [
                        'In sync! Both browsers play locally — try Pause, Seek, or Mira.',
                        'Synchron! Beide Browser spielen lokal – teste Pause, Spulen oder Mira.'
                    ]);
                    target = null;
                }
            }

            if (ui.coachText) ui.coachText.textContent = text;
            setSpotlight(target);
        };

        const computeStep = () => {
            if (!state.roomJoined) return 1;
            if (!state.videoPicked && state.activeTab !== 'sync') return 2;
            if (!state.videoPicked) return 3;
            return 4;
        };

        const renderTimeline = () => {
            const pctYou = (state.youTime / DURATION) * 100;
            const pctMira = (state.miraTime / DURATION) * 100;
            const drift = state.youTime - state.miraTime;
            const absDrift = Math.abs(drift);
            const isDrifted = absDrift >= 1.5;

            if (ui.playerScrub) {
                ui.playerScrub.value = String(Math.round(state.youTime));
                ui.playerScrub.style.setProperty('--ksm-pct', `${pctYou.toFixed(2)}%`);
            }
            if (ui.playerTime) ui.playerTime.textContent = `${formatTime(state.youTime)} / 45:00`;
            if (ui.youBar) ui.youBar.style.width = `${pctYou.toFixed(2)}%`;
            if (ui.miraBar) ui.miraBar.style.width = `${pctMira.toFixed(2)}%`;
            if (ui.youTimeEl) ui.youTimeEl.textContent = formatTime(state.youTime);
            if (ui.miraTimeEl) ui.miraTimeEl.textContent = formatTime(state.miraTime);

            if (ui.miraWatchCard) ui.miraWatchCard.classList.toggle('is-drifted', state.miraJoined && isDrifted);

            if (ui.driftChip) {
                ui.driftChip.classList.toggle('is-drifted', isDrifted);
                if (!state.miraJoined) {
                    ui.driftChip.textContent = t('waiting-peer', ['Waiting for friend…', 'Wartet auf Freund …']);
                } else if (isDrifted) {
                    const sign = drift > 0 ? '+' : '-';
                    ui.driftChip.textContent = `Δ ${sign}${absDrift.toFixed(1)}s`;
                } else {
                    ui.driftChip.textContent = t('in-sync', ['In sync · Δ 0.03s', 'Synchron · Δ 0.03s']);
                }
            }

            if (ui.playerStatusPill) {
                const showPill = state.miraJoined && state.videoPicked;
                ui.playerStatusPill.hidden = !showPill;
                if (showPill) {
                    ui.playerStatusPill.classList.toggle('is-paused-peer', !state.playing && state.lastActor === 'Mira');
                    ui.playerStatusPill.textContent = (!state.playing && state.lastActor === 'Mira')
                        ? t('paused-mira', ['Paused by Mira', 'Von Mira pausiert'])
                        : t('synced-pill', ['Synced with Mira', 'Synchron mit Mira']);
                }
            }

            if (ui.statusDrift) {
                ui.statusDrift.textContent = isDrifted ? `${absDrift.toFixed(1)} s` : '0.03 s';
            }
            if (ui.syncBtn) {
                ui.syncBtn.classList.toggle('is-needs-sync', state.miraJoined && isDrifted);
            }
        };

        const render = () => {
            state.step = computeStep();
            root.dataset.role = state.role;
            root.dataset.step = String(state.step);
            root.dataset.tab = state.activeTab;
            root.dataset.playing = state.playing ? '1' : '0';
            root.dataset.video = state.videoSource;

            ui.roleBtns.forEach(btn => {
                const active = btn.getAttribute('data-ksm-role') === state.role;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-pressed', String(active));
            });

            ui.stepBtns.forEach(btn => {
                const s = Number(btn.getAttribute('data-ksm-step'));
                const isDone = s < state.step || (s === 4 && state.videoPicked && state.activity.length > 0);
                btn.classList.toggle('is-active', s === state.step);
                btn.classList.toggle('is-done', isDone);
                btn.setAttribute('aria-current', s === state.step ? 'step' : 'false');
                const badge = btn.querySelector('b');
                if (badge) badge.textContent = isDone && s !== state.step ? '✓' : String(s);
            });
            if (ui.progressBar) {
                ui.progressBar.style.width = `${((state.step - 1) / 3) * 100}%`;
            }

            ui.browserTabs.forEach(btn => {
                const isActive = btn.getAttribute('data-ksm-btab') === state.browserTab;
                btn.classList.toggle('is-active', isActive);
                btn.setAttribute('aria-selected', String(isActive));
            });
            if (ui.urlText) {
                ui.urlText.textContent = state.browserTab === 'join'
                    ? `sync.koalastuff.net/join#j2:r=${ROOM_ID}`
                    : (state.videoSource === 'youtube' ? 'youtube.com/watch?v=jfKfPfyJRdk' : 'netflix.com/watch/81234567');
            }
            if (ui.videoView) ui.videoView.hidden = state.browserTab !== 'video';
            if (ui.joinView) ui.joinView.hidden = state.browserTab !== 'join';

            if (ui.playerTitle && ui.playerSub) {
                if (state.videoSource === 'youtube') {
                    ui.playerTitle.textContent = 'Lofi Girl — beats to relax/study';
                    ui.playerSub.textContent = 'YouTube · 1080p';
                } else {
                    ui.playerTitle.textContent = 'Stranger Things';
                    ui.playerSub.textContent = 'S4E1 · Chapter One';
                }
            }
            if (ui.player) {
                ui.player.classList.toggle('is-playing', state.playing);
                ui.player.dataset.source = state.videoSource;
            }
            if (ui.playerPlayBtn) {
                ui.playerPlayBtn.setAttribute('aria-pressed', String(state.playing));
                ui.playerPlayBtn.classList.toggle('is-playing', state.playing);
            }
            if (ui.playerOverlayBtn) {
                ui.playerOverlayBtn.setAttribute('aria-pressed', String(state.playing));
                ui.playerOverlayBtn.classList.toggle('is-playing', state.playing);
            }

            if (ui.miraWatchCard) {
                ui.miraWatchCard.classList.toggle('is-joined', state.miraJoined);
            }

            ui.tabs.forEach(btn => {
                const active = btn.getAttribute('data-ksm-tab') === state.activeTab;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-selected', String(active));
            });
            ui.panes.forEach(pane => {
                const active = pane.getAttribute('data-ksm-pane') === state.activeTab;
                pane.classList.toggle('is-active', active);
                pane.hidden = !active;
            });

            if (ui.roomIdleHost) ui.roomIdleHost.hidden = state.roomJoined || state.role !== 'host';
            if (ui.roomIdleGuest) ui.roomIdleGuest.hidden = state.roomJoined || state.role !== 'guest';
            if (ui.roomActive) ui.roomActive.hidden = !state.roomJoined;
            if (ui.miraPeer) ui.miraPeer.classList.toggle('is-visible', state.miraJoined);
            if (ui.youBadge) ui.youBadge.hidden = state.role !== 'host';
            if (ui.miraBadge) ui.miraBadge.hidden = state.role !== 'guest';

            ui.copyBtns.forEach(btn => {
                btn.classList.toggle('is-copied', state.inviteCopied);
                if (!btn.dataset.origEn && btn.querySelector('[lang="en"]')) {
                    btn.dataset.origEn = btn.querySelector('[lang="en"]').textContent.trim();
                    btn.dataset.origDe = btn.querySelector('[lang="de"]').textContent.trim();
                } else if (!btn.dataset.origLabel && !btn.querySelector('[lang]')) {
                    btn.dataset.origLabel = readText(btn);
                }
                const de = document.documentElement.classList.contains('lang-de');
                const orig = btn.dataset.origEn ? (de ? btn.dataset.origDe : btn.dataset.origEn) : btn.dataset.origLabel;
                btn.textContent = state.inviteCopied ? `✓ ${t('copied-short', ['Copied!', 'Kopiert!'])}` : orig;
            });

            if (ui.selectLabel) {
                if (!ui.selectLabel.dataset.origEn && ui.selectLabel.querySelector('[lang="en"]')) {
                    ui.selectLabel.dataset.origEn = ui.selectLabel.querySelector('[lang="en"]').textContent.trim();
                    ui.selectLabel.dataset.origDe = ui.selectLabel.querySelector('[lang="de"]').textContent.trim();
                } else if (!ui.selectLabel.dataset.origLabel && !ui.selectLabel.querySelector('[lang]')) {
                    ui.selectLabel.dataset.origLabel = readText(ui.selectLabel);
                }
                const de = document.documentElement.classList.contains('lang-de');
                const origPh = ui.selectLabel.dataset.origEn ? (de ? ui.selectLabel.dataset.origDe : ui.selectLabel.dataset.origEn) : ui.selectLabel.dataset.origLabel;
                ui.selectLabel.textContent = state.videoPicked
                    ? (state.videoSource === 'youtube' ? 'Lofi Girl — YouTube' : 'Stranger Things · S4E1 — Netflix')
                    : (origPh || t('pick-placeholder', ['Choose a video tab…', 'Video-Tab wählen …']));
            }
            if (ui.selectTrigger) {
                ui.selectTrigger.classList.toggle('has-value', state.videoPicked);
                ui.selectTrigger.setAttribute('aria-expanded', String(state.selectOpen));
            }
            if (ui.selectMenu) ui.selectMenu.hidden = !state.selectOpen;
            if (ui.selectHint) ui.selectHint.hidden = state.videoPicked;

            const locked = !canControl();
            if (ui.controlsWrap) {
                ui.controlsWrap.classList.toggle('is-locked', !state.videoPicked);
                ui.controlsWrap.classList.toggle('is-host-locked', locked);
            }
            if (ui.playBtn) {
                ui.playBtn.disabled = !state.videoPicked || locked;
                ui.playBtn.classList.toggle('is-active', state.playing);
            }
            if (ui.pauseBtn) {
                ui.pauseBtn.disabled = !state.videoPicked || locked;
                ui.pauseBtn.classList.toggle('is-active', !state.playing && state.videoPicked);
            }
            if (ui.syncBtn) ui.syncBtn.disabled = !state.videoPicked;
            if (ui.jumpBtn) ui.jumpBtn.disabled = !state.videoPicked;
            if (ui.hostLockNote) ui.hostLockNote.hidden = !locked;

            if (ui.statusRoom) ui.statusRoom.textContent = state.roomJoined ? ROOM_ID : '—';
            if (ui.statusState) {
                ui.statusState.textContent = state.roomJoined
                    ? t('status-online', ['Connected', 'Verbunden'])
                    : t('status-idle', ['Not connected', 'Nicht verbunden']);
                ui.statusState.classList.toggle('is-online', state.roomJoined);
            }

            if (ui.autoBtn) {
                ui.autoBtn.classList.toggle('is-active', state.autoTour);
                ui.autoBtn.setAttribute('aria-pressed', String(state.autoTour));
                const lbl = ui.autoBtn.querySelector('span');
                if (lbl) {
                    if (!lbl.dataset.origEn && lbl.querySelector('[lang="en"]')) {
                        lbl.dataset.origEn = lbl.querySelector('[lang="en"]').textContent.trim();
                        lbl.dataset.origDe = lbl.querySelector('[lang="de"]').textContent.trim();
                    } else if (!lbl.dataset.origLabel && !lbl.querySelector('[lang]')) {
                        lbl.dataset.origLabel = readText(lbl);
                    }
                    const de = document.documentElement.classList.contains('lang-de');
                    const origAuto = lbl.dataset.origEn ? (de ? lbl.dataset.origDe : lbl.dataset.origEn) : lbl.dataset.origLabel;
                    lbl.textContent = state.autoTour ? t('auto-stop', ['Stop', 'Stopp']) : (origAuto || 'Auto-tour');
                }
            }

            renderTimeline();
            renderActivity();
            updateCoach();
        };

        const scheduleMiraJoin = () => {
            window.clearTimeout(state.miraTimer);
            if (state.miraJoined) return;
            state.miraTimer = window.setTimeout(() => {
                state.miraJoined = true;
                showToast(t('mira-joined', ['Mira joined the room!', 'Mira ist beigetreten!']));
                pushActivity('joined-evt', ['Joined', 'Beigetreten'], 'Mira', state.youTime);
                triggerSyncPulse('popup-to-player');
                render();
            }, 650);
        };

        const doJoinRoom = () => {
            if (state.roomJoined) return;
            state.roomJoined = true;
            state.activeTab = 'room';
            if (state.role === 'guest') {
                state.miraJoined = true;
                state.browserTab = 'video';
                showToast(t('joined-toast', ['Joined SILENT-EAGLE-90!', 'SILENT-EAGLE-90 beigetreten!']));
                pushActivity('joined-evt', ['Joined', 'Beigetreten'], '__you__', state.youTime);
                triggerSyncPulse('popup-to-player');
            } else {
                showToast(t('created-toast', ['Room created!', 'Raum erstellt!']));
                pushActivity('created-evt', ['Created', 'Erstellt'], '__you__', state.youTime);
            }
            render();
        };

        const doCopyInvite = () => {
            state.inviteCopied = true;
            showToast(t('copied-toast', ['Invite link copied!', 'Einladungslink kopiert!']));
            if (state.role === 'host') scheduleMiraJoin();
            render();
        };

        const doPickVideo = (source) => {
            if (source === 'join') {
                showToast(t('non-video-toast', ['Pick a tab with a video player!', 'Wähl einen Tab mit Video-Player!']));
                state.selectOpen = false;
                render();
                return;
            }
            state.videoSource = source;
            state.videoPicked = true;
            state.selectOpen = false;
            state.browserTab = 'video';
            if (!state.roomJoined) {
                state.roomJoined = true;
                state.miraJoined = true;
            }
            state.activeTab = 'sync';
            triggerSyncPulse('popup-to-player');
            showToast(t('tab-linked', ['Video tab connected!', 'Video-Tab verbunden!']));
            render();
        };

        const doPlayPause = (wantPlay, actor = '__you__') => {
            if (!state.videoPicked) {
                state.videoPicked = true;
                state.roomJoined = true;
                state.miraJoined = true;
            }
            state.playing = wantPlay;
            state.lastActor = actor;
            if (actor === '__you__' && state.miraJoined && Math.abs(state.youTime - state.miraTime) < 1.5) {
                state.miraTime = state.youTime;
            }
            pushActivity(wantPlay ? 'play' : 'pause', wantPlay ? ['Play', 'Abspielen'] : ['Pause', 'Pause'], actor, state.youTime);
            triggerSyncPulse(actor === 'Mira' ? 'player-to-popup' : 'popup-to-player');
            render();
        };

        const doSync = () => {
            state.miraTime = state.youTime;
            pushActivity('sync', ['Sync', 'Sync'], '__you__', state.youTime);
            triggerSyncPulse('popup-to-player');
            showToast(t('synced-toast', ['Synced at {t}', 'Synchron bei {t}'], { t: formatTime(state.youTime) }));
            render();
        };

        const doJump = () => {
            state.youTime = state.miraTime;
            pushActivity('jump', ['Jumped to Mira', 'Zu Mira gesprungen'], '__you__', state.youTime);
            triggerSyncPulse('player-to-popup');
            showToast(t('jumped-toast', ['Jumped to {t}', 'Gesprungen zu {t}'], { t: formatTime(state.youTime) }));
            render();
        };

        const stopAutoTour = () => {
            state.autoTour = false;
            window.clearInterval(state.autoTimer);
            state.autoTimer = null;
        };

        const jumpToStep = (step) => {
            state.selectOpen = false;
            if (step === 1) {
                state.roomJoined = false;
                state.inviteCopied = false;
                state.miraJoined = false;
                state.videoPicked = false;
                state.playing = false;
                state.lastActor = 'you';
                state.youTime = START_TIME;
                state.miraTime = START_TIME;
                state.activity = [];
                state.activeTab = 'room';
                state.browserTab = state.role === 'guest' ? 'join' : 'video';
            } else if (step === 2) {
                state.roomJoined = true;
                state.videoPicked = false;
                state.playing = false;
                state.activeTab = 'room';
                state.browserTab = 'video';
                if (state.role === 'guest') state.miraJoined = true;
                else scheduleMiraJoin();
            } else if (step === 3) {
                state.roomJoined = true;
                state.miraJoined = true;
                state.videoPicked = false;
                state.playing = false;
                state.activeTab = 'sync';
                state.browserTab = 'video';
            } else if (step === 4) {
                state.roomJoined = true;
                state.miraJoined = true;
                state.videoPicked = true;
                state.activeTab = 'sync';
                state.browserTab = 'video';
                if (state.activity.length === 0) {
                    pushActivity('play', ['Play', 'Abspielen'], 'Mira', state.youTime);
                }
            }
            render();
        };

        const reset = (keepRole = true) => {
            stopAutoTour();
            window.clearTimeout(state.miraTimer);
            if (!keepRole) state.role = 'host';
            state.hostOnly = false;
            if (ui.hostOnlyToggle) ui.hostOnlyToggle.checked = false;
            jumpToStep(1);
        };

        const toggleAutoTour = () => {
            if (state.autoTour) {
                stopAutoTour();
                render();
                return;
            }
            state.autoTour = true;
            let cursor = state.step;
            const advance = () => {
                if (!state.autoTour) return;
                if (cursor === 1) {
                    doJoinRoom();
                    cursor = 2;
                } else if (cursor === 2) {
                    if (state.role === 'host') doCopyInvite();
                    else state.activeTab = 'sync';
                    cursor = 3;
                } else if (cursor === 3) {
                    doPickVideo('netflix');
                    cursor = 4;
                } else if (cursor === 4) {
                    if (!state.playing) {
                        doPlayPause(true);
                    } else {
                        state.miraTime = Math.max(0, state.youTime - 6);
                        pushActivity('drift-evt', ['Buffered', 'Buffering'], 'Mira', state.miraTime);
                        render();
                        window.setTimeout(() => {
                            if (state.autoTour) doSync();
                        }, 1100);
                        cursor = 5;
                    }
                } else {
                    jumpToStep(1);
                    cursor = 1;
                }
            };
            render();
            state.autoTimer = window.setInterval(advance, 2400);
        };

        // Wire events
        ui.roleBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour();
                state.role = btn.getAttribute('data-ksm-role') === 'guest' ? 'guest' : 'host';
                reset(true);
            });
        });

        ui.stepBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour();
                jumpToStep(Number(btn.getAttribute('data-ksm-step')));
            });
        });

        if (ui.autoBtn) ui.autoBtn.addEventListener('click', toggleAutoTour);
        if (ui.resetBtn) ui.resetBtn.addEventListener('click', () => reset(true));

        ui.browserTabs.forEach(btn => {
            btn.addEventListener('click', () => {
                state.browserTab = btn.getAttribute('data-ksm-btab');
                render();
            });
        });

        if (ui.joinBtn) ui.joinBtn.addEventListener('click', () => { stopAutoTour(); doJoinRoom(); });
        if (ui.createBtn) ui.createBtn.addEventListener('click', () => { stopAutoTour(); doJoinRoom(); });
        if (ui.guestJoinBtn) ui.guestJoinBtn.addEventListener('click', () => { stopAutoTour(); doJoinRoom(); });

        ui.copyBtns.forEach(btn => btn.addEventListener('click', () => { stopAutoTour(); doCopyInvite(); }));

        if (ui.gotoSyncBtn) {
            ui.gotoSyncBtn.addEventListener('click', () => {
                stopAutoTour();
                state.activeTab = 'sync';
                render();
            });
        }

        ui.tabs.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour();
                state.activeTab = btn.getAttribute('data-ksm-tab');
                state.selectOpen = false;
                render();
            });
        });

        if (ui.selectTrigger) {
            ui.selectTrigger.addEventListener('click', (e) => {
                e.stopPropagation();
                stopAutoTour();
                state.selectOpen = !state.selectOpen;
                render();
            });
        }

        ui.selectOpts.forEach(opt => {
            opt.addEventListener('click', (e) => {
                e.stopPropagation();
                stopAutoTour();
                doPickVideo(opt.getAttribute('data-ksm-pick-video'));
            });
        });

        root.addEventListener('click', () => {
            if (state.selectOpen) {
                state.selectOpen = false;
                render();
            }
        });

        // Spacebar shortcut when focused inside sandbox
        root.addEventListener('keydown', (e) => {
            if (e.code !== 'Space') return;
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'a') return;
            e.preventDefault();
            stopAutoTour();
            doPlayPause(!state.playing);
        });

        if (ui.playBtn) ui.playBtn.addEventListener('click', () => { stopAutoTour(); doPlayPause(true); });
        if (ui.pauseBtn) ui.pauseBtn.addEventListener('click', () => { stopAutoTour(); doPlayPause(false); });
        if (ui.syncBtn) ui.syncBtn.addEventListener('click', () => { stopAutoTour(); doSync(); });
        if (ui.jumpBtn) ui.jumpBtn.addEventListener('click', () => { stopAutoTour(); doJump(); });

        if (ui.playerPlayBtn) {
            ui.playerPlayBtn.addEventListener('click', () => {
                stopAutoTour();
                doPlayPause(!state.playing);
            });
        }
        if (ui.playerOverlayBtn) {
            ui.playerOverlayBtn.addEventListener('click', () => {
                stopAutoTour();
                doPlayPause(!state.playing);
            });
        }

        if (ui.playerScrub) {
            ui.playerScrub.addEventListener('input', () => {
                stopAutoTour();
                state.youTime = Number(ui.playerScrub.value);
                if (state.videoPicked && state.miraJoined && canControl()) {
                    state.miraTime = state.youTime;
                }
                renderTimeline();
                updateCoach();
            });
            ui.playerScrub.addEventListener('change', () => {
                if (state.videoPicked) {
                    pushActivity('seek', ['Seek', 'Spulen'], '__you__', state.youTime);
                    triggerSyncPulse('player-to-popup');
                }
            });
        }

        if (ui.simDriftBtn) {
            ui.simDriftBtn.addEventListener('click', () => {
                stopAutoTour();
                if (!state.roomJoined) state.roomJoined = true;
                if (!state.miraJoined) state.miraJoined = true;
                if (!state.videoPicked) state.videoPicked = true;
                state.activeTab = 'sync';
                state.browserTab = 'video';
                state.miraTime = Math.min(DURATION, state.youTime + 12);
                pushActivity('drift-evt', ['Buffered', 'Buffering'], 'Mira', state.miraTime);
                showToast(t('drift-toast', ['Mira drifted +12s — press Sync or Jump!', 'Mira liegt +12s voraus – teste Sync!']));
                render();
            });
        }

        if (ui.miraPauseBtn) {
            ui.miraPauseBtn.addEventListener('click', () => {
                stopAutoTour();
                if (!state.miraJoined) {
                    state.roomJoined = true;
                    state.miraJoined = true;
                }
                if (!state.videoPicked) state.videoPicked = true;
                state.activeTab = 'sync';
                state.browserTab = 'video';
                if (state.hostOnly && state.role === 'host') {
                    showToast(t('host-blocked', ['Host-only mode is ON — Mira cannot pause!', 'Nur-Host-Modus ist AN – Mira darf nicht pausieren!']));
                    return;
                }
                doPlayPause(!state.playing, 'Mira');
            });
        }

        if (ui.hostOnlyToggle) {
            ui.hostOnlyToggle.addEventListener('change', () => {
                state.hostOnly = ui.hostOnlyToggle.checked;
                render();
            });
        }

        if (ui.thresholdSelect) {
            ui.thresholdSelect.addEventListener('change', () => {
                state.autoSyncMs = ui.thresholdSelect.value;
                showToast(t('setting-saved', ['Drift tolerance updated', 'Sync-Toleranz aktualisiert']));
            });
        }

        // Re-render dynamically when language switches live on /join (lang-de toggled on <html>)
        if (typeof window.MutationObserver === 'function' && dictRaw && dictRaw.en && dictRaw.de) {
            let lastDe = document.documentElement.classList.contains('lang-de');
            const obs = new window.MutationObserver(() => {
                const nowDe = document.documentElement.classList.contains('lang-de');
                if (nowDe !== lastDe) {
                    lastDe = nowDe;
                    render();
                }
            });
            obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        }

        // Smooth playback clock
        window.setInterval(() => {
            const now = Date.now();
            const dt = (now - state.lastTick) / 1000;
            state.lastTick = now;
            if (!state.playing) return;
            state.youTime = Math.min(DURATION, state.youTime + dt);
            if (state.miraJoined && Math.abs(state.youTime - state.miraTime) < 1.5) {
                state.miraTime = state.youTime;
            } else if (state.miraJoined) {
                state.miraTime = Math.min(DURATION, state.miraTime + dt);
            }
            if (state.youTime >= DURATION) {
                state.playing = false;
                render();
            } else {
                renderTimeline();
            }
        }, 250);

        root.classList.add('is-interactive');
        render();
    };

    const boot = () => {
        document.querySelectorAll('.ksm[data-ksm-sandbox]').forEach(initSandbox);
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
