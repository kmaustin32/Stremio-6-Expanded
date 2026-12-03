(() => {
    'use strict';
    if (window !== window.top || location.origin !== 'https://web.stremio.com' || !window.chrome?.webview) return;
    window.addEventListener('keydown', event => {
        if (!/^#\/player(?:[/?]|$)/.test(location.hash) || event.altKey || event.metaKey ||
            event.isComposing) return;
        const key = event.code;
        const spacePause = key === 'Space' && !event.ctrlKey && !event.shiftKey;
        const field = event.target.closest?.('input, textarea, select, [contenteditable], [role="textbox"]');
        if (field && !(spacePause && field.matches('input[type="range"]'))) return;
        const action = spacePause ? 'toggle-pause' : event.ctrlKey ? (
            event.shiftKey ? (key === 'KeyC' ? 'detect' : null) :
                key === 'KeyB' ? 'blur' : key === 'Digit8' ? 'clear' :
                    /^Digit[1-7]$/.test(key) ? 'shader-' + key.at(-1) : null
        ) : !event.shiftKey && !document.querySelector('dialog[open]') &&
            ({KeyJ:'seek-back-10', KeyK:'toggle-pause', KeyL:'seek-forward-10'})[key];
        if (!action) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) window.chrome.webview.postMessage(JSON.stringify({id: 1, args: ['ezra-playback', action]}));
    }, true);
})();
