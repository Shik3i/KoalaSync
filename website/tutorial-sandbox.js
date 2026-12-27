/* Interactive KoalaSync Browser & 1:1 Extension Popup Sandbox
 * Popup starts CLOSED and opens/closes from the browser toolbar icon,
 * floating over the pure full-bleed streaming video just like real Chrome/Firefox.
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

        const defaultRole = root.getAttribute('data-default-role') === 'guest' ? 'guest' : 'host';
        const state = {
            role: defaultRole,
            popupOpen: false, // Closed by default — user clicks toolbar icon to open!
            step: 1,
            activeTab: 'room', // room | sync | settings | status
            browserTab: defaultRole === 'guest' ? 'join' : 'video', // video | join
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
            tourStartedOnce: false,
            tourCompleted: false,
            userInteracted: false,
            tourRunId: 0,
            activity: [],
            toastTimer: null,
            miraTimer: null,
            pulseTimer: null,
            autoTimer: null,
            lastTick: Date.now()
        };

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
            frame: root.querySelector('.ksm-frame'),
            cursor: root.querySelector('[data-ksm-cursor]'),
            doneCta: root.querySelector('[data-ksm-done-cta]'),
            tryNowBtn: root.querySelector('[data-ksm-action="try-now"]'),
            replayBtn: root.querySelector('[data-ksm-action="replay"]'),
            roleBtns: root.querySelectorAll('[data-ksm-role]'),
            stepBtns: root.querySelectorAll('[data-ksm-step]'),
            autoBtn: root.querySelector('[data-ksm-action="auto"]'),
            resetBtn: root.querySelector('[data-ksm-action="reset"]'),
            browserTabs: root.querySelectorAll('[data-ksm-btab]'),
            urlText: root.querySelector('[data-ksm-url]'),
            toolbarBtn: root.querySelector('[data-ksm-action="toggle-popup"]'),
            viewport: root.querySelector('.ksm-viewport'),
            popup: root.querySelector('.ksm-popup'),
            popupCaret: root.querySelector('.ksm-popup-caret'),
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
            tabs: root.querySelectorAll('[data-ksm-tab]'),
            panes: root.querySelectorAll('[data-ksm-pane]'),
            createBtns: root.querySelectorAll('[data-ksm-action="create"]'),
            leaveBtn: root.querySelector('[data-ksm-action="leave"]'),
            copyBtns: root.querySelectorAll('[data-ksm-action="copy"]'),
            roomIdle: root.querySelector('[data-ksm-room="idle"]'),
            roomActive: root.querySelector('[data-ksm-room="active"]'),
            syncInactive: root.querySelector('[data-ksm-sync="inactive"]'),
            syncActive: root.querySelector('[data-ksm-sync="active"]'),
            miraPeer: root.querySelector('[data-ksm-peer-mira]'),
            youBadge: root.querySelector('[data-ksm-you-badge]'),
            miraBadge: root.querySelector('[data-ksm-mira-badge]'),
            hostRoleBadge: root.querySelector('[data-ksm-host-role]'),
            hostToggleRow: root.querySelector('[data-ksm-host-row]'),
            hostGuestNote: root.querySelector('[data-ksm-host-guest-note]'),
            selectTrigger: root.querySelector('[data-ksm-action="toggle-select"]'),
            selectLabel: root.querySelector('[data-ksm-select-label]'),
            selectMenu: root.querySelector('[data-ksm-select-menu]'),
            selectOpts: root.querySelectorAll('[data-ksm-pick-video]'),
            selectHint: root.querySelector('[data-ksm-select-hint]'),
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
            thresholdSelect: root.querySelector('[data-ksm-setting="threshold"]')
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

        const triggerSyncPulse = () => {
            if (isReducedMotion) return;
            root.classList.remove('is-pulsing');
            void root.offsetWidth;
            root.classList.add('is-pulsing');
            window.clearTimeout(state.pulseTimer);
            state.pulseTimer = window.setTimeout(() => {
                root.classList.remove('is-pulsing');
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
                : [t('waiting', ['No recent commands', 'Keine aktuellen Befehle'])];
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

        const getDriftThresholdSec = () => {
            const ms = Number(state.autoSyncMs);
            return Number.isFinite(ms) && ms > 0 ? ms / 1000 : 1.5;
        };

        const updateCoach = () => {
            let text = '';
            let target = null;

            if (!state.roomJoined) {
                if (state.role === 'guest' && state.browserTab === 'join' && !state.popupOpen) {
                    text = t('coach-1-guest', [
                        'Step 1: Click "Join Room" to connect using your friend’s link.',
                        'Schritt 1: Klick auf „Beitreten“, um dem Link deines Hosts zu folgen.'
                    ]);
                    target = ui.joinBtn;
                } else if (!state.popupOpen) {
                    text = t('coach-icon', [
                        'Click the glowing KoalaSync icon in the browser toolbar (top right) to open the extension!',
                        'Klick oben rechts in der Browserleiste auf das leuchtende KoalaSync-Icon, um das Add-on zu öffnen!'
                    ]);
                    target = ui.toolbarBtn;
                } else if (state.role === 'guest') {
                    text = t('coach-1-guest', [
                        'Step 1: Click "Join Room" to connect using your friend’s link.',
                        'Schritt 1: Klick auf „Beitreten“, um dem Link deines Hosts zu folgen.'
                    ]);
                    target = ui.createBtns[0] || ui.joinBtn;
                } else {
                    text = t('coach-1-host', [
                        'Step 1: Click "+ Create New Room" in the popup to start.',
                        'Schritt 1: Klick im Popup auf „+ Neuer Raum“, um zu starten.'
                    ]);
                    target = ui.createBtns[0] || null;
                }
            } else if (!state.popupOpen) {
                text = t('coach-icon', [
                    'Click the KoalaSync icon in the browser toolbar (top right) to open the extension!',
                    'Klick oben rechts in der Browserleiste auf das KoalaSync-Icon, um das Add-on zu öffnen!'
                ]);
                target = ui.toolbarBtn;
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
                target = root.querySelector('[data-ksm-tab="sync"]');
            } else if (!state.videoPicked) {
                text = t('coach-3', [
                    'Step 3: Open "Select Video" and choose your open streaming tab.',
                    'Schritt 3: Öffne „Video auswählen“ und wähle deinen laufenden Video-Tab.'
                ]);
                target = ui.selectTrigger;
            } else if (!state.playing && state.activity.length === 0) {
                text = t('coach-4', [
                    'Step 4: Press Play or scrub the timeline to see live sync!',
                    'Schritt 4: Drück Play oder spul im Player, um Live-Sync zu sehen!'
                ]);
                target = canControl() ? ui.playBtn : ui.syncBtn;
            } else {
                const drift = Math.abs(state.youTime - state.miraTime);
                if (drift >= getDriftThresholdSec()) {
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
            const drift = state.youTime - state.miraTime;
            const absDrift = Math.abs(drift);
            const isDrifted = absDrift >= getDriftThresholdSec();

            if (ui.playerScrub) {
                ui.playerScrub.value = String(Math.round(state.youTime));
                ui.playerScrub.style.setProperty('--ksm-pct', `${pctYou.toFixed(2)}%`);
            }
            if (ui.playerTime) ui.playerTime.textContent = `${formatTime(state.youTime)} / 45:00`;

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
            root.dataset.joined = state.roomJoined ? '1' : '0';
            root.dataset.popup = state.popupOpen ? '1' : '0';

            // Popup open/closed state anchored to toolbar button
            if (ui.popup) ui.popup.hidden = !state.popupOpen;
            if (ui.popupCaret) ui.popupCaret.hidden = !state.popupOpen;
            if (ui.toolbarBtn) {
                ui.toolbarBtn.classList.toggle('is-open', state.popupOpen);
                ui.toolbarBtn.setAttribute('aria-expanded', String(state.popupOpen));
            }

            // Role buttons
            ui.roleBtns.forEach(btn => {
                const active = btn.getAttribute('data-ksm-role') === state.role;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-pressed', String(active));
            });

            // Tour steps
            ui.stepBtns.forEach(btn => {
                const s = Number(btn.getAttribute('data-ksm-step'));
                const isDone = s < state.step || (s === 4 && state.videoPicked && state.activity.length > 0);
                btn.classList.toggle('is-active', s === state.step);
                btn.classList.toggle('is-done', isDone);
                btn.setAttribute('aria-current', s === state.step ? 'step' : 'false');
                const badge = btn.querySelector('b');
                if (badge) badge.textContent = isDone && s !== state.step ? '✓' : String(s);
            });

            // Browser tabs & mutually exclusive pure views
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

            // Popup tabs
            ui.tabs.forEach(btn => {
                const active = btn.getAttribute('data-ksm-tab') === state.activeTab;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-selected', String(active));
            });
            ui.panes.forEach(pane => {
                pane.hidden = pane.getAttribute('data-ksm-pane') !== state.activeTab;
            });

            // Room & Sync conditional views (matching real extension 1:1!)
            if (ui.roomIdle) ui.roomIdle.hidden = state.roomJoined;
            if (ui.roomActive) ui.roomActive.hidden = !state.roomJoined;
            if (ui.syncInactive) ui.syncInactive.hidden = state.roomJoined;
            if (ui.syncActive) ui.syncActive.hidden = !state.roomJoined;

            if (ui.miraPeer) ui.miraPeer.classList.toggle('is-visible', state.miraJoined);
            if (ui.youBadge) ui.youBadge.hidden = state.role !== 'host';
            if (ui.miraBadge) ui.miraBadge.hidden = state.role !== 'guest';
            if (ui.hostRoleBadge) ui.hostRoleBadge.textContent = state.role === 'host' ? 'HOST' : 'GUEST';
            if (ui.hostToggleRow) ui.hostToggleRow.hidden = state.role !== 'host';
            if (ui.hostGuestNote) ui.hostGuestNote.hidden = state.role !== 'guest' || !state.hostOnly;

            // Preserve localized copy button labels
            ui.copyBtns.forEach(btn => {
                if (btn.getAttribute('data-copy-kind') === 'icon') {
                    btn.textContent = state.inviteCopied ? '✓' : '📋';
                    return;
                }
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
                    : (origPh || t('pick-placeholder', ['-- Select a Tab --', '-- Tab wählen --']));
            }
            if (ui.selectTrigger) {
                ui.selectTrigger.classList.toggle('has-value', state.videoPicked);
                ui.selectTrigger.setAttribute('aria-expanded', String(state.selectOpen));
            }
            if (ui.selectMenu) ui.selectMenu.hidden = !state.selectOpen;
            if (ui.selectHint) ui.selectHint.hidden = state.videoPicked;

            const locked = !canControl();
            if (ui.playBtn) ui.playBtn.disabled = !state.videoPicked || locked;
            if (ui.pauseBtn) ui.pauseBtn.disabled = !state.videoPicked || locked;
            if (ui.syncBtn) ui.syncBtn.disabled = !state.videoPicked;
            if (ui.jumpBtn) ui.jumpBtn.disabled = !state.videoPicked;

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
                    if (state.autoTour) {
                        lbl.textContent = t('auto-stop', ['Stop', 'Stopp']);
                    } else if (state.tourCompleted) {
                        lbl.textContent = t('replay', ['Replay tour', 'Nochmal abspielen']);
                    } else {
                        lbl.textContent = origAuto || 'Auto-tour';
                    }
                }
            }

            if (ui.doneCta) {
                const showCta = state.tourCompleted && !state.autoTour;
                ui.doneCta.hidden = !showCta;
                ui.doneCta.classList.toggle('is-visible', showCta);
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
                triggerSyncPulse();
                render();
            }, 650);
        };

        const doJoinRoom = () => {
            if (state.roomJoined) return;
            state.roomJoined = true;
            state.popupOpen = true;
            state.activeTab = 'room';
            if (state.role === 'guest') {
                state.miraJoined = true;
                state.browserTab = 'video';
                showToast(t('joined-toast', ['Joined SILENT-EAGLE-90!', 'SILENT-EAGLE-90 beigetreten!']));
                pushActivity('joined-evt', ['Joined', 'Beigetreten'], '__you__', state.youTime);
            } else {
                showToast(t('created-toast', ['Room created!', 'Raum erstellt!']));
                pushActivity('created-evt', ['Created', 'Erstellt'], '__you__', state.youTime);
            }
            triggerSyncPulse();
            render();
        };

        const doLeaveRoom = () => {
            window.clearTimeout(state.miraTimer);
            state.roomJoined = false;
            state.inviteCopied = false;
            state.miraJoined = false;
            state.videoPicked = false;
            state.playing = false;
            state.activeTab = 'room';
            state.activity = [];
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
            triggerSyncPulse();
            showToast(t('tab-linked', ['Video tab connected!', 'Video-Tab verbunden!']));
            render();
        };

        const doPlayPause = (wantPlay, actor = '__you__') => {
            if (actor === '__you__' && !canControl()) {
                showToast(t('host-blocked', ['Host-only mode is ON — only the host can control playback!', 'Nur-Host-Modus ist AN – nur der Host kann steuern!']));
                return;
            }
            if (!state.videoPicked) {
                state.videoPicked = true;
                state.roomJoined = true;
                state.miraJoined = true;
            }
            state.playing = wantPlay;
            state.lastActor = actor;
            if (actor === '__you__' && state.miraJoined && Math.abs(state.youTime - state.miraTime) < getDriftThresholdSec()) {
                state.miraTime = state.youTime;
            }
            pushActivity(wantPlay ? 'play' : 'pause', wantPlay ? ['Play', 'Abspielen'] : ['Pause', 'Pause'], actor, state.youTime);
            triggerSyncPulse();
            render();
        };

        const doSync = () => {
            state.miraTime = state.youTime;
            pushActivity('sync', ['Sync', 'Sync'], '__you__', state.youTime);
            triggerSyncPulse();
            showToast(t('synced-toast', ['Synced at {t}', 'Synchron bei {t}'], { t: formatTime(state.youTime) }));
            render();
        };

        const doJump = () => {
            state.youTime = state.miraTime;
            pushActivity('jump', ['Jumped to Mira', 'Zu Mira gesprungen'], '__you__', state.youTime);
            triggerSyncPulse();
            showToast(t('jumped-toast', ['Jumped to {t}', 'Gesprungen zu {t}'], { t: formatTime(state.youTime) }));
            render();
        };

        const hideCursor = () => {
            if (!ui.cursor) return;
            ui.cursor.classList.remove('is-visible', 'is-clicking');
        };

        const moveCursorTo = (el) => {
            if (!ui.cursor || !ui.frame || !el || isReducedMotion) {
                hideCursor();
                return false;
            }
            const rect = el.getBoundingClientRect();
            const frameRect = ui.frame.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0 || frameRect.width <= 0 || frameRect.height <= 0) {
                hideCursor();
                return false;
            }
            const x = rect.left - frameRect.left + Math.min(rect.width * 0.52, rect.width - 6);
            const y = rect.top - frameRect.top + Math.min(rect.height * 0.56, rect.height - 6);
            ui.cursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
            ui.cursor.classList.add('is-visible');
            return true;
        };

        const sleepTour = (ms, runId) => new Promise(resolve => {
            window.clearTimeout(state.autoTimer);
            state.autoTimer = window.setTimeout(() => {
                resolve(state.autoTour && state.tourRunId === runId);
            }, ms);
        });

        const cursorClick = async (getTarget, action, runId, travelMs = 700, afterMs = 680) => {
            if (!state.autoTour || state.tourRunId !== runId) return false;
            const target = typeof getTarget === 'function' ? getTarget() : getTarget;
            if (target && moveCursorTo(target)) {
                if (!await sleepTour(travelMs, runId)) return false;
                if (ui.cursor) {
                    ui.cursor.classList.remove('is-clicking');
                    void ui.cursor.offsetWidth;
                    ui.cursor.classList.add('is-clicking');
                }
                if (!await sleepTour(190, runId)) return false;
            }
            action();
            if (ui.cursor) ui.cursor.classList.remove('is-clicking');
            return sleepTour(afterMs, runId);
        };

        const stopAutoTour = ({ markUser = false, hideCta = false } = {}) => {
            state.tourRunId++;
            state.autoTour = false;
            window.clearTimeout(state.autoTimer);
            state.autoTimer = null;
            hideCursor();
            if (markUser) state.userInteracted = true;
            if (hideCta) state.tourCompleted = false;
        };

        const jumpToStep = (step) => {
            window.clearTimeout(state.miraTimer);
            state.miraTimer = null;
            state.selectOpen = false;
            if (step === 1) {
                state.popupOpen = false; // Start from clean browser!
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
                state.popupOpen = true;
                state.roomJoined = true;
                state.videoPicked = false;
                state.playing = false;
                state.activeTab = 'room';
                state.browserTab = 'video';
                if (state.role === 'guest') state.miraJoined = true;
                else scheduleMiraJoin();
            } else if (step === 3) {
                state.popupOpen = true;
                state.roomJoined = true;
                state.miraJoined = true;
                state.videoPicked = false;
                state.playing = false;
                state.activeTab = 'sync';
                state.browserTab = 'video';
            } else if (step === 4) {
                state.popupOpen = true;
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
            stopAutoTour({ markUser: true, hideCta: true });
            window.clearTimeout(state.miraTimer);
            if (!keepRole) state.role = 'host';
            state.hostOnly = false;
            if (ui.hostOnlyToggle) ui.hostOnlyToggle.checked = false;
            jumpToStep(1);
        };

        const startAutoTour = async () => {
            stopAutoTour({ hideCta: true });
            const runId = state.tourRunId;
            state.tourStartedOnce = true;
            state.autoTour = true;
            state.hostOnly = false;
            if (ui.hostOnlyToggle) ui.hostOnlyToggle.checked = false;
            jumpToStep(1);

            if (!await sleepTour(520, runId)) return;

            if (state.role === 'guest') {
                if (!await cursorClick(() => ui.joinBtn, doJoinRoom, runId, 720, 700)) return;
            } else {
                if (!await cursorClick(() => ui.toolbarBtn, () => { state.popupOpen = true; render(); }, runId, 680, 620)) return;
                if (!await cursorClick(() => ui.createBtns[0], doJoinRoom, runId, 680, 700)) return;
                if (!await cursorClick(() => ui.copyBtns[0], doCopyInvite, runId, 650, 980)) return;
            }

            if (!await cursorClick(() => root.querySelector('[data-ksm-tab="sync"]'), () => {
                state.activeTab = 'sync';
                render();
            }, runId, 620, 560)) return;

            if (!await cursorClick(() => ui.selectTrigger, () => {
                state.selectOpen = true;
                render();
            }, runId, 650, 520)) return;

            if (!await cursorClick(() => root.querySelector('[data-ksm-pick-video="netflix"]'), () => {
                doPickVideo('netflix');
            }, runId, 620, 680)) return;

            if (!await cursorClick(() => ui.playBtn, () => {
                doPlayPause(true);
            }, runId, 640, 1200)) return;

            // Show brief drift recovery once so visitors see live sync snap back
            if (state.role === 'host') {
                state.miraTime = Math.max(0, state.youTime - 6);
                pushActivity('drift-evt', ['Buffered', 'Buffering'], 'Mira', state.miraTime);
                render();
                if (!await sleepTour(1050, runId)) return;
                if (!await cursorClick(() => ui.syncBtn, doSync, runId, 640, 820)) return;
            }

            // Complete cleanly (NO loop) and show the "Try it yourself!" CTA
            if (!state.autoTour || state.tourRunId !== runId) return;
            state.autoTour = false;
            state.tourCompleted = true;
            hideCursor();
            render();
        };

        const toggleAutoTour = () => {
            if (state.autoTour) {
                stopAutoTour({ markUser: true });
                render();
                return;
            }
            startAutoTour();
        };

        // Wire toolbar icon toggle (REAL extension behavior!)
        if (ui.toolbarBtn) {
            ui.toolbarBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                stopAutoTour({ markUser: true, hideCta: true });
                state.popupOpen = !state.popupOpen;
                state.selectOpen = false;
                render();
            });
        }

        // Prevent clicks inside popup from closing it
        if (ui.popup) {
            ui.popup.addEventListener('click', (e) => {
                e.stopPropagation();
                if (state.selectOpen && !e.target.closest('.ksm-select-wrap')) {
                    state.selectOpen = false;
                    render();
                }
            });
        }

        // Clicking outside popup on the webpage closes the popup (just like Chrome/Firefox!)
        if (ui.viewport) {
            ui.viewport.addEventListener('click', (e) => {
                if (e.target.closest('[data-ksm-done-cta]')) return;
                if (!state.popupOpen) return;
                if (e.target.closest('[data-ksm-action="player-overlay"], [data-ksm-action="player-toggle"], [data-ksm-scrub], [data-ksm-action="join-from-page"]')) return;
                stopAutoTour({ markUser: true, hideCta: true });
                state.popupOpen = false;
                state.selectOpen = false;
                render();
            });
        }

        if (ui.tryNowBtn) {
            ui.tryNowBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                stopAutoTour({ markUser: true, hideCta: true });
                render();
                if (ui.toolbarBtn) ui.toolbarBtn.focus();
            });
        }

        if (ui.replayBtn) {
            ui.replayBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                startAutoTour();
            });
        }

        ui.roleBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour({ markUser: true, hideCta: true });
                state.role = btn.getAttribute('data-ksm-role') === 'guest' ? 'guest' : 'host';
                reset(true);
            });
        });

        ui.stepBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour({ markUser: true, hideCta: true });
                jumpToStep(Number(btn.getAttribute('data-ksm-step')));
            });
        });

        if (ui.autoBtn) ui.autoBtn.addEventListener('click', toggleAutoTour);
        if (ui.resetBtn) ui.resetBtn.addEventListener('click', () => reset(true));

        ui.browserTabs.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour({ markUser: true, hideCta: true });
                state.browserTab = btn.getAttribute('data-ksm-btab');
                render();
            });
        });

        if (ui.joinBtn) ui.joinBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doJoinRoom(); });
        ui.createBtns.forEach(btn => btn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doJoinRoom(); }));
        if (ui.leaveBtn) ui.leaveBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doLeaveRoom(); });
        ui.copyBtns.forEach(btn => btn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doCopyInvite(); }));

        ui.tabs.forEach(btn => {
            btn.addEventListener('click', () => {
                stopAutoTour({ markUser: true, hideCta: true });
                state.activeTab = btn.getAttribute('data-ksm-tab');
                state.selectOpen = false;
                render();
            });
        });

        if (ui.selectTrigger) {
            ui.selectTrigger.addEventListener('click', (e) => {
                e.stopPropagation();
                stopAutoTour({ markUser: true, hideCta: true });
                state.selectOpen = !state.selectOpen;
                render();
            });
        }

        ui.selectOpts.forEach(opt => {
            opt.addEventListener('click', (e) => {
                e.stopPropagation();
                stopAutoTour({ markUser: true, hideCta: true });
                doPickVideo(opt.getAttribute('data-ksm-pick-video'));
            });
        });

        root.addEventListener('keydown', (e) => {
            if (e.code === 'Escape' && (state.popupOpen || state.tourCompleted || state.autoTour)) {
                stopAutoTour({ markUser: true, hideCta: true });
                state.popupOpen = false;
                render();
                if (ui.toolbarBtn) ui.toolbarBtn.focus();
                return;
            }
            if (e.code !== 'Space') return;
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'a') return;
            e.preventDefault();
            stopAutoTour({ markUser: true, hideCta: true });
            doPlayPause(!state.playing);
        });

        if (ui.playBtn) ui.playBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doPlayPause(true); });
        if (ui.pauseBtn) ui.pauseBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doPlayPause(false); });
        if (ui.syncBtn) ui.syncBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doSync(); });
        if (ui.jumpBtn) ui.jumpBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doJump(); });

        if (ui.playerPlayBtn) ui.playerPlayBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doPlayPause(!state.playing); });
        if (ui.playerOverlayBtn) ui.playerOverlayBtn.addEventListener('click', () => { stopAutoTour({ markUser: true, hideCta: true }); doPlayPause(!state.playing); });

        if (ui.playerScrub) {
            ui.playerScrub.addEventListener('input', () => {
                stopAutoTour({ markUser: true, hideCta: true });
                state.youTime = Number(ui.playerScrub.value);
                if (state.videoPicked && state.miraJoined && canControl()) {
                    state.miraTime = state.youTime;
                }
                renderTimeline();
                updateCoach();
            });
            ui.playerScrub.addEventListener('change', () => {
                if (state.videoPicked && canControl()) {
                    pushActivity('seek', ['Seek', 'Spulen'], '__you__', state.youTime);
                    triggerSyncPulse();
                } else if (state.videoPicked && !canControl()) {
                    showToast(t('host-blocked', ['Host-only mode is ON — only the host can control playback!', 'Nur-Host-Modus ist AN – nur der Host kann steuern!']));
                }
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
                render();
            });
        }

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

        window.setInterval(() => {
            const now = Date.now();
            const dt = Math.min(2, Math.max(0, (now - state.lastTick) / 1000));
            state.lastTick = now;
            if (!state.playing) return;
            state.youTime = Math.min(DURATION, state.youTime + dt);
            if (state.miraJoined && Math.abs(state.youTime - state.miraTime) < getDriftThresholdSec()) {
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

        // Auto-start the guided tour once when scrolled into view (never loops; skips reduced motion)
        if (!isReducedMotion) {
            const triggerInitialTour = () => {
                if (state.tourStartedOnce || state.userInteracted || state.autoTour) return;
                startAutoTour();
            };
            if ('IntersectionObserver' in window) {
                const startObs = new window.IntersectionObserver((entries) => {
                    if (entries.some(entry => entry.isIntersecting)) {
                        startObs.disconnect();
                        window.setTimeout(triggerInitialTour, 450);
                    }
                }, { threshold: 0.25 });
                startObs.observe(root);
            } else {
                window.setTimeout(triggerInitialTour, 500);
            }
        }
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
