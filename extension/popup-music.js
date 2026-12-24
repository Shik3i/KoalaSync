/**
 * Popup "Music" tab (Music Sync, docs/MUSIC_SYNC.md).
 *
 * The background's music controller owns all state. This module only renders
 * the view it sends (MUSIC_GET answer and MUSIC_UPDATE pushes) and turns
 * clicks into MUSIC_COMMAND messages.
 */
import { getMessage } from './i18n.js';

const $ = id => document.getElementById(id);

const SOURCE_NAMES = { spotify: 'Spotify', apple: 'Apple Music' };

let lastView = null;
let lastTabs = [];
let attachedTabId = null;

function msg(key, params) {
    return getMessage(key, params);
}

function formatClock(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function button(label, title, onClick) {
    const node = el('button', '', label);
    node.type = 'button';
    if (title) {
        node.title = title;
        node.setAttribute('aria-label', title);
    }
    node.addEventListener('click', onClick);
    return node;
}

/** Shows a short message through the popup's toast container. */
function toast(text, type = 'info') {
    const container = $('toast-container');
    if (!container || !text) return;
    const node = el('div', `toast toast-${type}`, text);
    container.appendChild(node);
    setTimeout(() => node.remove(), 3500);
}

const REASON_KEYS = {
    no_tab: 'MUSIC_ERR_NO_TAB',
    not_controller: 'MUSIC_ERR_NOT_CONTROLLER',
    queue_empty: 'MUSIC_ERR_QUEUE_EMPTY',
    invalid_link: 'MUSIC_ERR_INVALID_LINK',
    page_not_a_list: 'MUSIC_ERR_PAGE_NOT_A_LIST',
    link_unavailable: 'MUSIC_ERR_LINK_UNAVAILABLE',
    link_empty: 'MUSIC_ERR_LINK_UNAVAILABLE',
    nothing_playing: 'MUSIC_ERR_NOTHING_PLAYING',
    not_found: 'MUSIC_ERR_NOT_FOUND',
    apple_link_needs_apple_tab: 'MUSIC_ERR_NEEDS_APPLE_TAB',
    not_a_music_tab: 'MUSIC_ERR_NO_TAB'
};

function reasonText(reason) {
    return msg(REASON_KEYS[reason] || 'MUSIC_ERR_GENERIC', { reason: String(reason || '') });
}

async function command(action, args = {}) {
    let result;
    try {
        result = await chrome.runtime.sendMessage({ type: 'MUSIC_COMMAND', action, args });
    } catch (error) {
        result = { ok: false, reason: error?.message || 'error' };
    }
    if (!result?.ok) toast(reasonText(result?.reason), 'error');
    return result;
}

function trackNote(track, { suggestion = false } = {}) {
    const parts = [];
    if (track.artist) parts.push(track.artist);
    if (track.durationMs) parts.push(formatClock(track.durationMs));
    const by = track.byMe ? msg('MUSIC_BY_YOU') : track.addedByName;
    if (by) parts.push(msg(suggestion ? 'MUSIC_SUGGESTED_BY' : 'MUSIC_ADDED_BY', { name: by }));
    return parts.join(' · ');
}

function matchNote(track) {
    const notes = [];
    if (track.mine === 'missing') notes.push(msg('MUSIC_MATCH_MISSING_SELF'));
    else if (track.mine === 'unsure') notes.push(msg('MUSIC_MATCH_UNSURE_SELF'));
    if (track.missing?.length) notes.push(msg('MUSIC_MATCH_MISSING_FOR', { names: track.missing.join(', ') }));
    if (track.unsure?.length) notes.push(msg('MUSIC_MATCH_UNSURE_FOR', { names: track.unsure.join(', ') }));
    return notes.join(' · ');
}

function renderTrackRow(track, index, view, { suggestion = false } = {}) {
    const row = el('div', 'music-item');
    if (!suggestion && view.playback?.trackId === track.id) row.classList.add('current');
    const text = el('div', 'music-item-text');
    text.appendChild(el('div', 'music-item-title', track.title || '?'));
    text.appendChild(el('div', 'music-item-note', trackNote(track, { suggestion })));
    const warning = matchNote(track);
    if (warning) text.appendChild(el('div', 'music-item-note warn', warning));
    row.appendChild(text);

    const controller = view.isController;
    if (suggestion) {
        if (controller) row.appendChild(button('✓', msg('MUSIC_APPROVE'), () => command('approve', { ids: [track.id] })));
    } else if (controller) {
        row.appendChild(button('▶', msg('MUSIC_PLAY_NOW'), () => command('playTrack', { id: track.id })));
        if (index > 0) row.appendChild(button('↑', msg('MUSIC_MOVE_UP'), () => command('move', { id: track.id, toIndex: index - 1 })));
        if (index < view.tracks.length - 1) row.appendChild(button('↓', msg('MUSIC_MOVE_DOWN'), () => command('move', { id: track.id, toIndex: index + 1 })));
    }
    if (controller || track.byMe) {
        row.appendChild(button('✕', msg('MUSIC_REMOVE'), () => command('remove', { ids: [track.id] })));
    }
    return row;
}

function renderAlerts(view) {
    const box = $('musicAlerts');
    box.replaceChildren();
    for (const alert of view.alerts || []) {
        const card = el('div', 'info-card music-alert');
        const key = alert.status === 'missing' ? 'MUSIC_ALERT_MISSING' : 'MUSIC_ALERT_UNSURE';
        card.appendChild(el('div', '', msg(key, { title: alert.title || '?', name: alert.name || '?' })));
        const actions = el('div', 'music-row');
        const remove = el('button', 'secondary music-small', msg('MUSIC_REMOVE'));
        remove.addEventListener('click', async () => {
            await command('remove', { ids: [alert.trackId] });
            command('dismissAlert', { trackId: alert.trackId, peerId: alert.peerId });
        });
        const keep = el('button', 'secondary music-small', msg('MUSIC_KEEP'));
        keep.addEventListener('click', () => command('dismissAlert', { trackId: alert.trackId, peerId: alert.peerId }));
        actions.append(remove, keep);
        card.appendChild(actions);
        box.appendChild(card);
    }
}

function renderTabPicker(view) {
    const select = $('musicTabSelect');
    const previous = select.value;
    select.replaceChildren();
    if (!lastTabs.length) {
        const option = el('option', '', msg('MUSIC_NO_PLAYER_TABS'));
        option.value = '';
        select.appendChild(option);
    }
    for (const tab of lastTabs) {
        const option = el('option', '', `${SOURCE_NAMES[tab.source] || tab.source} · ${tab.title}`);
        option.value = String(tab.id);
        select.appendChild(option);
    }
    const preferred = attachedTabId !== null && lastTabs.some(tab => tab.id === attachedTabId)
        ? String(attachedTabId)
        : previous;
    if (preferred && lastTabs.some(tab => String(tab.id) === preferred)) select.value = preferred;
    select.disabled = !lastTabs.length;

    const connect = $('musicConnectBtn');
    const connected = view.tab && String(attachedTabId) === select.value;
    connect.textContent = msg(connected ? 'MUSIC_BTN_DISCONNECT' : 'MUSIC_BTN_CONNECT');
    connect.disabled = !lastTabs.length && !view.tab;
    connect.dataset.mode = connected ? 'disconnect' : 'connect';

    const hint = $('musicTabHint');
    hint.textContent = view.tab
        ? msg('MUSIC_TAB_CONNECTED', { source: SOURCE_NAMES[view.tab.source] || view.tab.source })
        : msg('MUSIC_TAB_HINT');
}

function renderNowPlaying(view) {
    const playback = view.playback;
    const title = $('musicNowTitle');
    const meta = $('musicNowMeta');
    if (playback?.trackId && playback.title) {
        title.textContent = playback.artist ? `${playback.title} – ${playback.artist}` : playback.title;
        const phaseKey = {
            playing: 'MUSIC_PHASE_PLAYING',
            paused: 'MUSIC_PHASE_PAUSED',
            loading: 'MUSIC_PHASE_LOADING',
            stopped: 'MUSIC_PHASE_STOPPED'
        }[playback.phase] || 'MUSIC_PHASE_STOPPED';
        const parts = [msg(phaseKey), `${formatClock(playback.positionMs)} / ${formatClock(playback.durationMs)}`];
        if (playback.skipping) parts.push(msg('MUSIC_SKIPPING_HERE'));
        meta.textContent = parts.join(' · ');
    } else {
        title.textContent = msg('MUSIC_NOTHING_PLAYING');
        meta.textContent = '';
    }
    const listeners = (view.listeners || [])
        .map(listener => `${listener.self ? msg('MUSIC_BY_YOU') : listener.name}${listener.source ? ` (${SOURCE_NAMES[listener.source] || listener.source})` : ''}`);
    if (listeners.length) {
        meta.textContent = [meta.textContent, msg('MUSIC_LISTENERS', { names: listeners.join(', ') })].filter(Boolean).join('\n');
        meta.style.whiteSpace = 'pre-line';
    }

    const controller = view.isController;
    const playing = playback?.phase === 'playing' || playback?.phase === 'loading';
    $('musicPlayBtn').style.display = playing ? 'none' : '';
    $('musicPauseBtn').style.display = playing ? '' : 'none';
    for (const id of ['musicPlayBtn', 'musicPauseBtn', 'musicNextBtn']) {
        $(id).disabled = !controller;
        $(id).title = controller ? '' : msg('MUSIC_ERR_NOT_CONTROLLER');
    }
}

function renderSettings(view) {
    const settings = view.settings || {};
    $('musicShuffle').checked = Boolean(settings.shuffle);
    $('musicAutoDj').checked = Boolean(settings.autoDj);
    $('musicWhenEmpty').value = settings.whenEmpty === 'autoplay' ? 'autoplay' : 'stop';
    for (const id of ['musicShuffle', 'musicAutoDj', 'musicWhenEmpty']) $(id).disabled = !view.isController;
}

function render() {
    const view = lastView;
    const active = Boolean(view);
    $('musicInactive').style.display = active ? 'none' : '';
    $('musicActive').style.display = active ? '' : 'none';
    if (!active) return;

    renderTabPicker(view);
    renderNowPlaying(view);
    renderSettings(view);
    renderAlerts(view);

    $('musicAddCurrentBtn').disabled = !view.tab;
    $('musicAddPageBtn').disabled = !view.tab;
    $('musicAddLinkBtn').textContent = msg(view.isController ? 'MUSIC_BTN_ADD' : 'MUSIC_BTN_SUGGEST');
    $('musicClearBtn').style.display = view.isController && view.tracks.length ? '' : 'none';

    const suggestions = view.suggestions || [];
    $('musicSuggestionsWrap').style.display = suggestions.length ? '' : 'none';
    $('musicSuggestions').replaceChildren(...suggestions.map((track, index) => renderTrackRow(track, index, view, { suggestion: true })));
    $('musicQueue').replaceChildren(...view.tracks.map((track, index) => renderTrackRow(track, index, view)));
    if (view.pendingAdds > 0) {
        $('musicQueue').appendChild(el('div', 'music-item-note', msg('MUSIC_PENDING_ADDS', { count: view.pendingAdds })));
    }
}

async function refresh() {
    let response;
    try {
        response = await chrome.runtime.sendMessage({ type: 'MUSIC_GET' });
    } catch {
        response = null;
    }
    lastView = response?.ok ? response.view || null : null;
    lastTabs = response?.tabs || [];
    attachedTabId = response?.tabId ?? null;
    render();
}

async function withBusy(node, task) {
    node.disabled = true;
    try {
        return await task();
    } finally {
        node.disabled = false;
        refresh();
    }
}

function addedToast(result) {
    if (result?.ok && result.count) toast(msg('MUSIC_ADDED_COUNT', { count: result.count }), 'success');
}

function bind() {
    $('musicConnectBtn').addEventListener('click', event => withBusy(event.currentTarget, async () => {
        if (event.currentTarget.dataset.mode === 'disconnect') return command('disconnectTab');
        const tabId = Number($('musicTabSelect').value);
        if (!Number.isInteger(tabId)) return null;
        return command('connectTab', { tabId });
    }));
    $('musicPlayBtn').addEventListener('click', () => command('play'));
    $('musicPauseBtn').addEventListener('click', () => command('pause'));
    $('musicNextBtn').addEventListener('click', () => command('next'));
    // runCommand('settings') merges args.settings into the room's playback settings.
    $('musicShuffle').addEventListener('change', event => command('settings', { settings: { shuffle: event.target.checked } }));
    $('musicAutoDj').addEventListener('change', event => command('settings', { settings: { autoDj: event.target.checked } }));
    $('musicWhenEmpty').addEventListener('change', event => command('settings', { settings: { whenEmpty: event.target.value } }));
    $('musicAddCurrentBtn').addEventListener('click', event => withBusy(event.currentTarget, async () => addedToast(await command('addCurrent'))));
    $('musicAddPageBtn').addEventListener('click', event => withBusy(event.currentTarget, async () => addedToast(await command('addPage'))));
    const addLink = () => withBusy($('musicAddLinkBtn'), async () => {
        const input = $('musicLinkInput');
        const url = input.value.trim();
        if (!url) return;
        const result = await command('addLink', { url });
        if (result?.ok) input.value = '';
        addedToast(result);
    });
    $('musicAddLinkBtn').addEventListener('click', addLink);
    $('musicLinkInput').addEventListener('keydown', event => {
        if (event.key === 'Enter') addLink();
    });
    $('musicClearBtn').addEventListener('click', () => command('clear'));

    chrome.runtime.onMessage.addListener(message => {
        if (message?.type !== 'MUSIC_UPDATE') return;
        lastView = message.view || null;
        render();
    });
    // Positions move while the popup is open; the background pushes only on changes.
    setInterval(() => {
        if ($('tab-music')?.classList.contains('active')) refresh();
    }, 1000);
}

if (typeof document !== 'undefined' && $('tab-music')) {
    bind();
    refresh();
}

export const __test = { formatClock, matchNote, trackNote, reasonText };
