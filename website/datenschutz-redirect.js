(function() {
    var savedLang = null;
    try {
        savedLang = localStorage.getItem('koala_lang');
    } catch (_) {
        savedLang = null;
    }
    var browserLang = (navigator.language || navigator.userLanguage || '').toLowerCase();
    var isDe = (savedLang === 'de') || (!savedLang && browserLang.indexOf('de') === 0);
    var path = window.location.pathname;
    var hasHtml = path.endsWith('.html');
    if (isDe) {
        window.location.replace(hasHtml ? 'de/datenschutz.html' : 'de/datenschutz');
    } else {
        window.location.replace(hasHtml ? 'privacy.html' : 'privacy');
    }
})();
