// Music Sync tab relay: runs in the content-script world of the music tab and
// passes commands from the background to the page bridge (music-players.js,
// MAIN world) and the bridge's player events back to the background.
(() => {
    if (window.__koalaMusicTabRelay) return;
    window.__koalaMusicTabRelay = true;
    const TAG = '__koalaMusic';
    const pending = new Map();
    let counter = 0;

    window.addEventListener('message', message => {
        if (message.source !== window || message.origin !== window.location.origin) return;
        const data = message.data;
        if (!data || typeof data !== 'object') return;
        if (data[TAG] === 'reply' && pending.has(data.id)) {
            const resolve = pending.get(data.id);
            pending.delete(data.id);
            resolve(data.result);
        } else if (data[TAG] === 'event') {
            chrome.runtime.sendMessage({ type: 'MUSIC_TAB_EVENT', event: data.event }).catch(() => {});
        }
    });

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.type !== 'MUSIC_TAB_COMMAND') return false;
        counter += 1;
        const id = `m${counter}`;
        // Spotify search and loading can take a few seconds each.
        const timer = setTimeout(() => {
            pending.delete(id);
            sendResponse({ ok: false, reason: 'timeout' });
        }, 25000);
        pending.set(id, result => {
            clearTimeout(timer);
            sendResponse(result);
        });
        window.postMessage({
            [TAG]: 'command',
            id,
            command: message.command,
            args: Array.isArray(message.args) ? message.args : []
        }, window.location.origin);
        return true;
    });
})();
