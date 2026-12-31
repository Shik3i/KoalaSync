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
            thresholdSelect: root.querySelector('[data-ksm-setting="threshold"]'),
            cdCard: root.querySelector('[data-ksm-cd-card]'),
            cdBadge: root.querySelector('[data-ksm-cd-badge]'),
            cdDisplay: root.querySelector('[data-ksm-cd-display]'),
            cdStartBtn: root.querySelector('[data-ksm-action="cd-start"]'),
            cdModeBtns: root.querySelectorAll('[data-ksm-cd-mode]')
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
            if (ui.cdBadge) ui.cdBadge.hidden = true;
            if (ui.cdCard) ui.cdCard.open = false;
            jumpToStep(1);
        };

        const startAutoTour = async () => {
            stopAutoTour({ hideCta: true });
            const runId = state.tourRunId;
            state.tourStartedOnce = true;
            state.autoTour = true;
            state.hostOnly = false;
            if (ui.hostOnlyToggle) ui.hostOnlyToggle.checked = false;
            if (ui.cdBadge) ui.cdBadge.hidden = true;
            if (ui.cdCard) ui.cdCard.open = false;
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

        if (ui.cdModeBtns && ui.cdModeBtns.length) {
            ui.cdModeBtns.forEach(btn => {
                btn.addEventListener('click', () => {
                    const mode = btn.getAttribute('data-ksm-cd-mode');
                    ui.cdModeBtns.forEach(b => b.classList.toggle('is-active', b === btn));
                    if (ui.cdDisplay) {
                        ui.cdDisplay.textContent = mode === 'clock' ? '17:21:29' : 'T- 00:05:00';
                    }
                });
            });
        }

        if (ui.cdStartBtn) {
            ui.cdStartBtn.addEventListener('click', () => {
                const activeMode = root.querySelector('[data-ksm-cd-mode].is-active')?.getAttribute('data-ksm-cd-mode') || 'relative';
                const badgeText = activeMode === 'clock' ? 'T- 00:08:31' : 'T- 00:05:00';
                if (ui.cdBadge) {
                    ui.cdBadge.textContent = badgeText;
                    ui.cdBadge.hidden = false;
                }
                showToast(`⏱ ${badgeText}`);
                pushActivity('countdown', ['Countdown', 'Countdown'], '__you__', state.youTime);
                triggerSyncPulse();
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

    const AUDIO_PRESETS = {
        recommended: { threshold: -24, ratio: 8, attack: 10, release: 300, knee: 15 },
        dynamicRange: { threshold: -18, ratio: 4, attack: 20, release: 200, knee: 10 },
        vocalEnhancement: { threshold: -12, ratio: 3, attack: 15, release: 150, knee: 5 },
        smooth: { threshold: -30, ratio: 1.5, attack: 30, release: 250, knee: 20 },
        custom: { threshold: -20, ratio: 6, attack: 12, release: 220, knee: 12 }
    };

    const initFaqGuide = (details) => {
        if (!details || details.dataset.kgReady === '1') return;
        details.dataset.kgReady = '1';

        const stage = details.querySelector('[data-kg-stage]');
        if (!stage) return;
        const kind = stage.getAttribute('data-kg-stage');
        const statusEl = stage.querySelector('[data-kg-status]');
        const replayBtn = stage.querySelector('[data-kg-replay]');
        const cursor = stage.querySelector('[data-kg-cursor]');
        const reducedMotion = (() => {
            try {
                return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            } catch (_) {
                return false;
            }
        })();

        const el = (name) => stage.querySelector(`[data-kg-el="${name}"]`);
        const msg = (key, fallback = '') => stage.dataset[key] || fallback;
        const setStatus = (text) => { if (statusEl) statusEl.textContent = text; };
        const clearFocus = () => stage.querySelectorAll('.is-kg-focus').forEach(n => n.classList.remove('is-kg-focus'));

        let runId = 0;
        let timers = [];
        const clearTimers = () => {
            timers.forEach(id => window.clearTimeout(id));
            timers = [];
        };
        const wait = (ms, expectedRun) => new Promise((resolve) => {
            const id = window.setTimeout(() => resolve(runId === expectedRun && details.open), ms);
            timers.push(id);
        });

        const moveCursorTo = (target, click = false) => {
            clearFocus();
            if (!target) {
                if (cursor) cursor.classList.remove('is-visible', 'is-clicking');
                return;
            }
            target.classList.add('is-kg-focus');
            if (!cursor || reducedMotion) return;
            const sRect = stage.getBoundingClientRect();
            const tRect = target.getBoundingClientRect();
            if (!tRect.width && !tRect.height) return;
            const x = tRect.left - sRect.left + tRect.width * 0.55;
            const y = tRect.top - sRect.top + tRect.height * 0.52;
            cursor.classList.add('is-visible');
            cursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
            if (click) {
                cursor.classList.remove('is-clicking');
                void cursor.offsetWidth;
                cursor.classList.add('is-clicking');
            }
        };

        const hideCursor = () => {
            clearFocus();
            if (cursor) cursor.classList.remove('is-visible', 'is-clicking');
        };

        // --- Guide 1: Room Chat ---
        const applyChatState = () => {
            const enabled = !!el('chat-enabled')?.checked;
            const pos = el('chat-pos')?.value || 'right';
            const start = el('chat-start')?.value || 'open';
            const preview = el('chat-preview');
            const cap = el('chat-preview-cap');
            stage.querySelectorAll('[data-kg-chat-sub]').forEach(row => {
                row.classList.toggle('is-dimmed', !enabled);
                row.querySelectorAll('input, select').forEach(ctrl => { ctrl.disabled = !enabled; });
            });
            if (preview) {
                preview.classList.toggle('is-chat-open', enabled && start === 'open');
                preview.classList.toggle('is-bubble', enabled && start === 'bubble');
                preview.classList.toggle('is-left', pos === 'left');
                preview.classList.toggle('is-detached', pos === 'detached');
            }
            if (cap) {
                cap.textContent = !enabled
                    ? msg('msgOff')
                    : (start === 'bubble' ? msg('msgBubble') : msg('msgOn'));
            }
        };

        const resetChat = () => {
            const acc = stage.querySelector('[data-kg-acc="chat"]');
            if (acc) acc.classList.remove('is-open');
            const toggle = el('chat-enabled');
            const notif = el('chat-notif');
            const pos = el('chat-pos');
            const start = el('chat-start');
            const react = el('chat-react');
            if (toggle) toggle.checked = false;
            if (notif) notif.checked = false;
            if (pos) pos.value = 'right';
            if (start) start.value = 'open';
            if (react) react.value = 'chat';
            el('chat-preview')?.classList.remove('is-reacting');
            applyChatState();
            setStatus(msg('msgS1'));
        };

        const playChat = async (id) => {
            resetChat();
            if (reducedMotion) {
                stage.querySelector('[data-kg-acc="chat"]')?.classList.add('is-open');
                if (el('chat-enabled')) el('chat-enabled').checked = true;
                applyChatState();
                setStatus(msg('msgS4'));
                return;
            }
            if (!(await wait(500, id))) return;
            moveCursorTo(el('chat-acc'), false);
            if (!(await wait(650, id))) return;
            moveCursorTo(el('chat-acc'), true);
            stage.querySelector('[data-kg-acc="chat"]')?.classList.add('is-open');
            setStatus(msg('msgS2'));
            if (!(await wait(700, id))) return;
            const chatToggleWrap = el('chat-enabled')?.closest('.kg-switch');
            moveCursorTo(chatToggleWrap, false);
            if (!(await wait(650, id))) return;
            moveCursorTo(chatToggleWrap, true);
            if (el('chat-enabled')) el('chat-enabled').checked = true;
            applyChatState();
            setStatus(msg('msgS3'));
            if (!(await wait(1100, id))) return;
            moveCursorTo(el('chat-pos'), true);
            if (el('chat-pos')) el('chat-pos').value = 'left';
            applyChatState();
            if (!(await wait(1000, id))) return;
            if (el('chat-pos')) el('chat-pos').value = 'right';
            applyChatState();
            if (el('chat-react')) el('chat-react').value = 'video';
            el('chat-preview')?.classList.add('is-reacting');
            setStatus(msg('msgS4'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 2: Audio Processing / Boost / Compressor ---
        const applyAudioPreset = (presetKey) => {
            const p = AUDIO_PRESETS[presetKey] || AUDIO_PRESETS.recommended;
            stage.querySelectorAll('[data-kg-preset]').forEach(btn => {
                btn.classList.toggle('is-active', btn.getAttribute('data-kg-preset') === presetKey);
            });
            const setParam = (key, value, max, label, min = 0) => {
                const bar = stage.querySelector(`[data-kg-bar="${key}"]`);
                const val = stage.querySelector(`[data-kg-val="${key}"]`);
                const pct = Math.max(4, Math.min(100, ((value - min) / (max - min)) * 100));
                if (bar) bar.style.width = `${pct.toFixed(1)}%`;
                if (val) val.textContent = label;
            };
            setParam('threshold', p.threshold, 0, `${p.threshold} dB`, -60);
            setParam('knee', p.knee, 40, `${p.knee} dB`, 0);
            setParam('ratio', p.ratio, 20, `${p.ratio}:1`, 1);
            setParam('attack', p.attack, 100, `${p.attack} ms`, 0);
            setParam('release', p.release, 500, `${p.release} ms`, 0);
        };

        const applyAudioState = () => {
            const master = !!el('audio-enabled')?.checked;
            const comp = !!el('audio-comp-enabled')?.checked;
            const boost = Number(el('audio-boost')?.value || 0);
            const boostVal = el('audio-boost-val');
            if (boostVal) boostVal.textContent = `${boost.toFixed(1)} dB`;
            stage.querySelectorAll('[data-kg-audio-panel]').forEach(panel => {
                panel.classList.toggle('is-dimmed', !master);
            });
            el('audio-meters')?.classList.toggle('is-balanced', master && comp);
        };

        const resetAudio = () => {
            if (el('audio-popup')) el('audio-popup').hidden = false;
            if (el('audio-page')) el('audio-page').hidden = true;
            if (el('audio-enabled')) el('audio-enabled').checked = false;
            if (el('audio-comp-enabled')) el('audio-comp-enabled').checked = false;
            if (el('audio-boost')) el('audio-boost').value = '0';
            applyAudioPreset('recommended');
            applyAudioState();
            setStatus(msg('msgS1'));
        };

        const playAudio = async (id) => {
            resetAudio();
            if (reducedMotion) {
                if (el('audio-popup')) el('audio-popup').hidden = true;
                if (el('audio-page')) el('audio-page').hidden = false;
                if (el('audio-enabled')) el('audio-enabled').checked = true;
                if (el('audio-comp-enabled')) el('audio-comp-enabled').checked = true;
                if (el('audio-boost')) el('audio-boost').value = '6';
                applyAudioPreset('vocalEnhancement');
                applyAudioState();
                setStatus(msg('msgS5'));
                return;
            }
            if (!(await wait(550, id))) return;
            moveCursorTo(el('audio-open'), false);
            if (!(await wait(700, id))) return;
            moveCursorTo(el('audio-open'), true);
            if (el('audio-popup')) el('audio-popup').hidden = true;
            if (el('audio-page')) el('audio-page').hidden = false;
            setStatus(msg('msgS2'));
            if (!(await wait(650, id))) return;
            const masterWrap = el('audio-enabled')?.closest('.kg-switch');
            moveCursorTo(masterWrap, false);
            if (!(await wait(650, id))) return;
            moveCursorTo(masterWrap, true);
            if (el('audio-enabled')) el('audio-enabled').checked = true;
            applyAudioState();
            setStatus(msg('msgS3'));
            if (!(await wait(700, id))) return;
            moveCursorTo(el('audio-boost'), false);
            for (const stepVal of [2, 4, 6]) {
                if (!(await wait(240, id))) return;
                if (el('audio-boost')) el('audio-boost').value = String(stepVal);
                applyAudioState();
            }
            if (!(await wait(600, id))) return;
            const compWrap = el('audio-comp-enabled')?.closest('.kg-switch');
            moveCursorTo(compWrap, true);
            if (el('audio-comp-enabled')) el('audio-comp-enabled').checked = true;
            applyAudioState();
            setStatus(msg('msgS4'));
            if (!(await wait(700, id))) return;
            const vocalBtn = stage.querySelector('[data-kg-preset="vocalEnhancement"]');
            moveCursorTo(vocalBtn, false);
            if (!(await wait(600, id))) return;
            moveCursorTo(vocalBtn, true);
            applyAudioPreset('vocalEnhancement');
            setStatus(msg('msgS5'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 3: Privacy & Shared Link ---
        const applyPrivacyState = () => {
            const shareLink = !!el('priv-link')?.checked;
            const sendTab = !!el('priv-tab')?.checked;
            const mode = el('priv-mode')?.value || 'full';
            const pill = el('priv-link-pill');
            const mediaOut = el('priv-media-out');
            const tabOut = el('priv-tab-out');
            if (pill) pill.hidden = !shareLink;
            if (mediaOut) {
                mediaOut.textContent = mode === 'full'
                    ? 'Stranger Things · S04E01 Chapter One'
                    : (mode === 'episode' ? 'S04E01' : msg('msgHidden', 'Hidden'));
            }
            if (tabOut) {
                tabOut.textContent = sendTab ? 'Stranger Things | Netflix' : '—';
            }
        };

        const resetPrivacy = () => {
            if (el('priv-link')) el('priv-link').checked = false;
            if (el('priv-tab')) el('priv-tab').checked = true;
            if (el('priv-mode')) el('priv-mode').value = 'full';
            applyPrivacyState();
            setStatus(msg('msgS1'));
        };

        const playPrivacy = async (id) => {
            resetPrivacy();
            if (reducedMotion) {
                if (el('priv-mode')) el('priv-mode').value = 'episode';
                if (el('priv-link')) el('priv-link').checked = true;
                applyPrivacyState();
                setStatus(msg('msgS4'));
                return;
            }
            if (!(await wait(550, id))) return;
            moveCursorTo(el('priv-mode'), true);
            if (el('priv-mode')) el('priv-mode').value = 'episode';
            applyPrivacyState();
            setStatus(msg('msgS2'));
            if (!(await wait(1100, id))) return;
            if (el('priv-mode')) el('priv-mode').value = 'hidden';
            applyPrivacyState();
            setStatus(msg('msgS3'));
            if (!(await wait(1000, id))) return;
            const linkWrap = el('priv-link')?.closest('.kg-switch');
            moveCursorTo(linkWrap, true);
            if (el('priv-link')) el('priv-link').checked = true;
            applyPrivacyState();
            setStatus(msg('msgS4'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 4: Host Control & Co-Host ---
        let isCohost = false;
        const applyHostState = () => {
            const locked = !!el('host-only')?.checked;
            const promoteBtn = el('host-promote');
            const stateOut = el('host-state-out');
            const b1 = el('host-guest-btn');
            const b2 = el('host-guest-btn2');
            if (promoteBtn) {
                promoteBtn.classList.toggle('is-active', isCohost);
                promoteBtn.setAttribute('aria-pressed', String(isCohost));
                promoteBtn.textContent = isCohost ? msg('msgDemote') : msg('msgPromote');
            }
            if (b1) b1.classList.toggle('is-locked', locked && !isCohost);
            if (b2) b2.classList.toggle('is-locked', locked && !isCohost);
            if (stateOut) {
                stateOut.textContent = !locked
                    ? msg('msgOpen')
                    : (isCohost ? msg('msgCohost') : msg('msgLocked'));
            }
        };

        const resetHost = () => {
            isCohost = false;
            if (el('host-only')) el('host-only').checked = false;
            applyHostState();
            setStatus(msg('msgS1'));
        };

        const playHost = async (id) => {
            resetHost();
            if (reducedMotion) {
                if (el('host-only')) el('host-only').checked = true;
                isCohost = true;
                applyHostState();
                setStatus(msg('msgS3'));
                return;
            }
            if (!(await wait(550, id))) return;
            const hostWrap = el('host-only')?.closest('.kg-switch');
            moveCursorTo(hostWrap, true);
            if (el('host-only')) el('host-only').checked = true;
            applyHostState();
            setStatus(msg('msgS2'));
            if (!(await wait(1100, id))) return;
            moveCursorTo(el('host-promote'), true);
            isCohost = true;
            applyHostState();
            setStatus(msg('msgS3'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 5: Profile, Appearance & Palette ---
        const applyThemeState = (palette, mode) => {
            const host = el('theme-popup');
            if (host) {
                host.setAttribute('data-kg-palette', palette);
                host.classList.toggle('is-preview-light', mode === 'light');
            }
            stage.querySelectorAll('[data-kg-pal]').forEach(btn => {
                btn.classList.toggle('is-active', btn.getAttribute('data-kg-pal') === palette);
            });
            stage.querySelectorAll('[data-kg-mode]').forEach(btn => {
                btn.classList.toggle('is-active', btn.getAttribute('data-kg-mode') === mode);
            });
        };

        let curPalette = 'eucalyptus';
        let curMode = 'system';
        const resetTheme = () => {
            curPalette = 'eucalyptus';
            curMode = 'system';
            applyThemeState(curPalette, curMode);
            setStatus(msg('msgS1'));
        };

        const playTheme = async (id) => {
            resetTheme();
            if (reducedMotion) {
                curPalette = 'cyber';
                applyThemeState(curPalette, 'dark');
                setStatus(msg('msgS4'));
                return;
            }
            if (!(await wait(550, id))) return;
            moveCursorTo(stage.querySelector('[data-kg-pal="cyber"]'), true);
            curPalette = 'cyber';
            applyThemeState(curPalette, curMode);
            setStatus(msg('msgS2'));
            if (!(await wait(950, id))) return;
            moveCursorTo(stage.querySelector('[data-kg-pal="graphite"]'), true);
            curPalette = 'graphite';
            applyThemeState(curPalette, curMode);
            if (!(await wait(950, id))) return;
            moveCursorTo(stage.querySelector('[data-kg-mode="light"]'), true);
            curMode = 'light';
            applyThemeState(curPalette, curMode);
            setStatus(msg('msgS3'));
            if (!(await wait(1000, id))) return;
            moveCursorTo(stage.querySelector('[data-kg-pal="eucalyptus"]'), true);
            curPalette = 'eucalyptus';
            curMode = 'dark';
            applyThemeState(curPalette, curMode);
            setStatus(msg('msgS4'));
            if (!(await wait(850, id))) return;
            hideCursor();
        };

        // --- Guide 6: Auto-Sync Next Episode & Emby Auto-Skip ---
        const applyEpisodeState = (ready = false) => {
            const autoOn = !!el('ep-auto')?.checked;
            const embyRow = el('ep-emby-row');
            const emby = el('ep-emby');
            const lobby = el('ep-lobby');
            const peers = el('ep-peers');
            const timer = el('ep-timer');
            if (embyRow) embyRow.classList.toggle('is-dimmed', !autoOn);
            if (emby) emby.disabled = !autoOn;
            if (lobby) lobby.classList.toggle('is-active', autoOn);
            if (peers) peers.textContent = ready ? msg('msgReady') : msg('msgWait');
            if (timer) timer.textContent = ready ? '0:00' : '4:58';
        };

        const resetEpisode = () => {
            if (el('ep-auto')) el('ep-auto').checked = false;
            if (el('ep-emby')) el('ep-emby').checked = false;
            applyEpisodeState(false);
            setStatus(msg('msgS1'));
        };

        const playEpisode = async (id) => {
            resetEpisode();
            if (reducedMotion) {
                if (el('ep-auto')) el('ep-auto').checked = true;
                applyEpisodeState(true);
                setStatus(msg('msgS3'));
                return;
            }
            if (!(await wait(550, id))) return;
            moveCursorTo(el('ep-auto')?.closest('.kg-switch'), true);
            if (el('ep-auto')) el('ep-auto').checked = true;
            applyEpisodeState(false);
            setStatus(msg('msgS2'));
            if (!(await wait(1100, id))) return;
            moveCursorTo(el('ep-emby')?.closest('.kg-switch'), true);
            if (el('ep-emby')) el('ep-emby').checked = true;
            applyEpisodeState(true);
            setStatus(msg('msgS3'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 7: Clutter Tab Filter & Domain Blacklist ---
        let blSaved = false;
        const applyBlacklistState = () => {
            const on = !!el('bl-enabled')?.checked;
            const sample = el('bl-sample-tab');
            if (sample) sample.classList.toggle('is-filtered', on && blSaved);
            const st = el('bl-status');
            if (st) st.textContent = (on && blSaved) ? msg('msgSaved') : '';
        };

        const resetBlacklist = () => {
            blSaved = false;
            if (el('bl-enabled')) el('bl-enabled').checked = true;
            if (el('bl-editor')) el('bl-editor').hidden = true;
            if (el('bl-text')) el('bl-text').value = 'discord.com\nmail.google.com\ngithub.com';
            applyBlacklistState();
            setStatus(msg('msgS1'));
        };

        const playBlacklist = async (id) => {
            resetBlacklist();
            if (reducedMotion) {
                if (el('bl-editor')) el('bl-editor').hidden = false;
                if (el('bl-text')) el('bl-text').value = 'discord.com\nmail.google.com\ngithub.com\nmy-site.example';
                blSaved = true;
                applyBlacklistState();
                setStatus(msg('msgS3'));
                return;
            }
            if (!(await wait(550, id))) return;
            moveCursorTo(el('bl-edit'), true);
            if (el('bl-editor')) el('bl-editor').hidden = false;
            setStatus(msg('msgS2'));
            if (!(await wait(850, id))) return;
            if (el('bl-text')) el('bl-text').value = 'discord.com\nmail.google.com\ngithub.com\nmy-site.example';
            if (!(await wait(650, id))) return;
            moveCursorTo(el('bl-save'), true);
            blSaved = true;
            applyBlacklistState();
            setStatus(msg('msgS3'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 8: In-Video Activity Popups & OS Notifications ---
        const applyHudState = () => {
            const toasts = !!el('hud-toasts')?.checked;
            const os = !!el('hud-notif')?.checked;
            el('hud-toast')?.classList.toggle('is-hidden', !toasts);
            if (el('hud-os')) el('hud-os').hidden = !os;
        };

        const resetHud = () => {
            if (el('hud-toasts')) el('hud-toasts').checked = true;
            if (el('hud-notif')) el('hud-notif').checked = false;
            applyHudState();
            setStatus(msg('msgS1'));
        };

        const playHud = async (id) => {
            resetHud();
            if (reducedMotion) {
                if (el('hud-notif')) el('hud-notif').checked = true;
                applyHudState();
                setStatus(msg('msgS3'));
                return;
            }
            if (!(await wait(650, id))) return;
            moveCursorTo(el('hud-toasts')?.closest('.kg-switch'), true);
            if (el('hud-toasts')) el('hud-toasts').checked = false;
            applyHudState();
            setStatus(msg('msgS2'));
            if (!(await wait(900, id))) return;
            moveCursorTo(el('hud-toasts')?.closest('.kg-switch'), true);
            if (el('hud-toasts')) el('hud-toasts').checked = true;
            applyHudState();
            if (!(await wait(700, id))) return;
            moveCursorTo(el('hud-notif')?.closest('.kg-switch'), true);
            if (el('hud-notif')) el('hud-notif').checked = true;
            applyHudState();
            setStatus(msg('msgS3'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        // --- Guide 9: Scheduled Start / Countdown ---
        const resetCountdown = () => {
            if (el('cd-active')) el('cd-active').hidden = true;
            if (el('cd-badge')) {
                el('cd-badge').hidden = true;
                el('cd-badge').textContent = 'T- 00:08:31';
            }
            if (el('cd-hud')) {
                el('cd-hud').hidden = true;
                el('cd-hud').classList.add('is-warn');
            }
            if (el('cd-hud-detail')) el('cd-hud-detail').textContent = msg('msgWarn');
            if (el('cd-live')) el('cd-live').textContent = 'T- 00:08:31';
            if (el('cd-hud-time')) el('cd-hud-time').textContent = 'LotR Extended · T- 00:08:31';
            setStatus(msg('msgS1'));
        };

        const playCountdown = async (id) => {
            resetCountdown();
            if (reducedMotion) {
                if (el('cd-active')) el('cd-active').hidden = false;
                if (el('cd-badge')) el('cd-badge').hidden = false;
                if (el('cd-hud')) {
                    el('cd-hud').hidden = false;
                    el('cd-hud').classList.remove('is-warn');
                }
                if (el('cd-hud-detail')) el('cd-hud-detail').textContent = msg('msgReady');
                setStatus(msg('msgS3'));
                return;
            }
            if (!(await wait(550, id))) return;
            moveCursorTo(el('cd-start'), true);
            if (el('cd-active')) el('cd-active').hidden = false;
            if (el('cd-badge')) el('cd-badge').hidden = false;
            if (el('cd-hud')) el('cd-hud').hidden = false;
            setStatus(msg('msgS2'));
            for (const val of ['T- 00:08:30', 'T- 00:08:29']) {
                if (!(await wait(950, id))) return;
                if (el('cd-live')) el('cd-live').textContent = val;
                if (el('cd-badge')) el('cd-badge').textContent = val;
                if (el('cd-hud-time')) el('cd-hud-time').textContent = `LotR Extended · ${val}`;
            }
            if (el('cd-hud')) el('cd-hud').classList.remove('is-warn');
            if (el('cd-hud-detail')) el('cd-hud-detail').textContent = msg('msgReady');
            setStatus(msg('msgS3'));
            if (!(await wait(900, id))) return;
            hideCursor();
        };

        const start = () => {
            clearTimers();
            hideCursor();
            const current = ++runId;
            if (kind === 'chat') playChat(current);
            else if (kind === 'audio') playAudio(current);
            else if (kind === 'privacy') playPrivacy(current);
            else if (kind === 'host') playHost(current);
            else if (kind === 'theme') playTheme(current);
            else if (kind === 'episode') playEpisode(current);
            else if (kind === 'blacklist') playBlacklist(current);
            else if (kind === 'hud') playHud(current);
            else if (kind === 'countdown') playCountdown(current);
        };

        // Direct interactive controls inside each mockup
        const stopOnUserInput = () => {
            runId++;
            clearTimers();
            hideCursor();
        };

        if (kind === 'chat') {
            el('chat-acc')?.addEventListener('click', () => {
                stopOnUserInput();
                stage.querySelector('[data-kg-acc="chat"]')?.classList.toggle('is-open');
            });
            ['chat-enabled', 'chat-pos', 'chat-start', 'chat-size', 'chat-react'].forEach(name => {
                el(name)?.addEventListener('change', () => {
                    stopOnUserInput();
                    applyChatState();
                    if (name === 'chat-react' && el('chat-react')?.value === 'video') {
                        const pv = el('chat-preview');
                        pv?.classList.remove('is-reacting');
                        void pv?.offsetWidth;
                        pv?.classList.add('is-reacting');
                    }
                });
            });
        } else if (kind === 'audio') {
            el('audio-open')?.addEventListener('click', () => {
                stopOnUserInput();
                if (el('audio-popup')) el('audio-popup').hidden = true;
                if (el('audio-page')) el('audio-page').hidden = false;
            });
            el('audio-back')?.addEventListener('click', () => {
                stopOnUserInput();
                if (el('audio-popup')) el('audio-popup').hidden = false;
                if (el('audio-page')) el('audio-page').hidden = true;
            });
            ['audio-enabled', 'audio-comp-enabled', 'audio-boost'].forEach(name => {
                el(name)?.addEventListener('input', () => { stopOnUserInput(); applyAudioState(); });
                el(name)?.addEventListener('change', () => { stopOnUserInput(); applyAudioState(); });
            });
            stage.querySelectorAll('[data-kg-preset]').forEach(btn => {
                btn.addEventListener('click', () => {
                    stopOnUserInput();
                    applyAudioPreset(btn.getAttribute('data-kg-preset'));
                });
            });
        } else if (kind === 'privacy') {
            ['priv-link', 'priv-tab', 'priv-mode'].forEach(name => {
                el(name)?.addEventListener('change', () => { stopOnUserInput(); applyPrivacyState(); });
            });
        } else if (kind === 'host') {
            el('host-only')?.addEventListener('change', () => { stopOnUserInput(); applyHostState(); });
            el('host-promote')?.addEventListener('click', () => {
                stopOnUserInput();
                isCohost = !isCohost;
                applyHostState();
            });
        } else if (kind === 'theme') {
            stage.querySelectorAll('[data-kg-pal]').forEach(btn => {
                btn.addEventListener('click', () => {
                    stopOnUserInput();
                    curPalette = btn.getAttribute('data-kg-pal');
                    applyThemeState(curPalette, curMode);
                });
            });
            stage.querySelectorAll('[data-kg-mode]').forEach(btn => {
                btn.addEventListener('click', () => {
                    stopOnUserInput();
                    curMode = btn.getAttribute('data-kg-mode');
                    applyThemeState(curPalette, curMode);
                });
            });
        } else if (kind === 'episode') {
            el('ep-auto')?.addEventListener('change', () => { stopOnUserInput(); applyEpisodeState(false); });
            el('ep-emby')?.addEventListener('change', () => { stopOnUserInput(); applyEpisodeState(!!el('ep-emby')?.checked); });
        } else if (kind === 'blacklist') {
            el('bl-edit')?.addEventListener('click', () => {
                stopOnUserInput();
                if (el('bl-editor')) el('bl-editor').hidden = !el('bl-editor').hidden;
            });
            el('bl-save')?.addEventListener('click', () => {
                stopOnUserInput();
                blSaved = true;
                applyBlacklistState();
            });
            el('bl-enabled')?.addEventListener('change', () => { stopOnUserInput(); applyBlacklistState(); });
        } else if (kind === 'hud') {
            el('hud-toasts')?.addEventListener('change', () => { stopOnUserInput(); applyHudState(); });
            el('hud-notif')?.addEventListener('change', () => { stopOnUserInput(); applyHudState(); });
        } else if (kind === 'countdown') {
            el('cd-start')?.addEventListener('click', () => {
                stopOnUserInput();
                if (el('cd-active')) el('cd-active').hidden = false;
                if (el('cd-badge')) el('cd-badge').hidden = false;
                if (el('cd-hud')) {
                    el('cd-hud').hidden = false;
                    el('cd-hud').classList.remove('is-warn');
                }
                if (el('cd-hud-detail')) el('cd-hud-detail').textContent = msg('msgReady');
                setStatus(msg('msgS3'));
            });
            stage.querySelectorAll('[data-kg-cd-mode]').forEach(btn => {
                btn.addEventListener('click', () => {
                    stopOnUserInput();
                    stage.querySelectorAll('[data-kg-cd-mode]').forEach(b => b.classList.toggle('is-active', b === btn));
                    if (el('cd-clock')) {
                        el('cd-clock').textContent = btn.getAttribute('data-kg-cd-mode') === 'clock' ? '17:21:29' : 'T- 00:05:00';
                    }
                });
            });
        }

        if (replayBtn) replayBtn.addEventListener('click', start);
        details.addEventListener('toggle', () => {
            if (details.open) {
                start();
            } else {
                runId++;
                clearTimers();
                hideCursor();
            }
        });
    };

    const openGuideFromHash = () => {
        if (!window.location.hash) return;
        const hashId = window.location.hash.slice(1);
        const hashMap = { chat: 'guide-chat', countdown: 'guide-countdown' };
        const target = document.getElementById(hashMap[hashId] || hashId);
        if (target && target.matches('details[data-ksm-guide]')) {
            target.open = true;
        }
    };

    const boot = () => {
        document.querySelectorAll('.ksm[data-ksm-sandbox]').forEach(initSandbox);
        document.querySelectorAll('details[data-ksm-guide]').forEach(initFaqGuide);
        openGuideFromHash();
        window.addEventListener('hashchange', openGuideFromHash);
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
