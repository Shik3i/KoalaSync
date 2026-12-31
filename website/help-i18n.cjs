/**
 * Builds localized static /help pages for all supported languages from the
 * canonical English source (website/help.html) and website/help-locales/*.json.
 */
const fs = require('fs');
const path = require('path');
const { load } = require('cheerio');

const LANG_OPTIONS = [
    { code: 'en', hreflang: 'en', ogLocale: 'en_US', label: '🇬🇧 English' },
    { code: 'de', hreflang: 'de', ogLocale: 'de_DE', label: '🇩🇪 Deutsch' },
    { code: 'fr', hreflang: 'fr', ogLocale: 'fr_FR', label: '🇫🇷 Français' },
    { code: 'es', hreflang: 'es', ogLocale: 'es_ES', label: '🇪🇸 Español' },
    { code: 'pt-BR', hreflang: 'pt-br', ogLocale: 'pt_BR', label: '🇧🇷 Português (Brasil)' },
    { code: 'ru', hreflang: 'ru', ogLocale: 'ru_RU', label: '🇷🇺 Русский' },
    { code: 'it', hreflang: 'it', ogLocale: 'it_IT', label: '🇮🇹 Italiano' },
    { code: 'pl', hreflang: 'pl', ogLocale: 'pl_PL', label: '🇵🇱 Polski' },
    { code: 'tr', hreflang: 'tr', ogLocale: 'tr_TR', label: '🇹🇷 Türkçe' },
    { code: 'nl', hreflang: 'nl', ogLocale: 'nl_NL', label: '🇳🇱 Nederlands' },
    { code: 'ja', hreflang: 'ja', ogLocale: 'ja_JP', label: '🇯🇵 日本語' },
    { code: 'ko', hreflang: 'ko', ogLocale: 'ko_KR', label: '🇰🇷 한국어' },
    { code: 'zh', hreflang: 'zh', ogLocale: 'zh_CN', label: '🇨🇳 中文' },
    { code: 'uk', hreflang: 'uk', ogLocale: 'uk_UA', label: '🇺🇦 Українська' },
    { code: 'pt', hreflang: 'pt', ogLocale: 'pt_PT', label: '🇵🇹 Português (Portugal)' }
];

const CHEVRON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="chevron-icon"><polyline points="6 9 12 15 18 9"/></svg>';

function buildHelpHreflangTags() {
    const tags = LANG_OPTIONS.map(({ code, hreflang }) => {
        const prefix = code === 'en' ? '' : `${code}/`;
        return `<link rel="alternate" hreflang="${hreflang}" href="https://sync.koalastuff.net/${prefix}help">`;
    });
    tags.push('<link rel="alternate" hreflang="x-default" href="https://sync.koalastuff.net/help">');
    return tags.join('\n    ');
}

function buildLangPicker(activeCode, ariaLabel) {
    const options = LANG_OPTIONS.map(({ code, label }) => {
        const selected = code === activeCode ? ' selected' : '';
        return `<option value="${code}"${selected}>${label}</option>`;
    }).join('');
    return `<div class="lang-select-container"><select class="lang-dropdown" aria-label="${escapeAttr(ariaLabel)}">${options}</select>${CHEVRON_SVG}</div>`;
}

function escapeAttr(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function rewriteRelativeHref(href, langCode, assetPrefix) {
    if (!href || /^(?:https?:|#|mailto:)/i.test(href)) return href;
    if (href === './' || href.startsWith('./#')) return href;
    if (href === 'help') return 'help';
    if (href === 'tutorial') return 'tutorial';
    if (href === 'privacy') return langCode === 'de' ? 'datenschutz' : `${assetPrefix}privacy`;
    if (href === 'privacy#extension-permissions') {
        // datenschutz-de.html does not define #extension-permissions yet; link
        // to the canonical English anchor so the link always lands on content.
        return `${assetPrefix}privacy#extension-permissions`;
    }
    if (href === 'errors' || href === 'site-access-help') return `${assetPrefix}${href}`;
    if (href === 'style.min.css' || href.startsWith('assets/')) return `${assetPrefix}${href}`;
    return href;
}

function rewriteSrcset(srcset, assetPrefix) {
    if (!srcset || !assetPrefix) return srcset;
    return srcset
        .split(',')
        .map(part => {
            const trimmed = part.trim();
            if (!trimmed) return trimmed;
            const pieces = trimmed.split(/\s+/);
            if (!/^(?:https?:|\/|\.\.\/)/i.test(pieces[0])) {
                pieces[0] = `${assetPrefix}${pieces[0]}`;
            }
            return pieces.join(' ');
        })
        .join(', ');
}

function renderLocalizedHelpHtml(baseHtml, langMeta, translation) {
    const { code, ogLocale } = langMeta;
    const isEn = code === 'en';
    const assetPrefix = isEn ? '' : '../';
    const langPrefix = isEn ? '' : `${code}/`;
    const canonicalUrl = `https://sync.koalastuff.net/${langPrefix}help`;

    const $ = load(baseHtml, { decodeEntities: false });
    $('html').attr('lang', code).attr('class', `lang-${code.toLowerCase()}`);

    // Replace hreflang alternates with the full 15-language + x-default cluster
    $('link[rel="alternate"][hreflang]').remove();
    const canonicalLink = $('link[rel="canonical"]').attr('href', canonicalUrl);
    canonicalLink.after(`\n    ${buildHelpHreflangTags()}`);

    // Update meta tags & OpenGraph/Twitter tags
    $('meta[property="og:url"]').attr('content', canonicalUrl);
    $('meta[property="og:locale"]').attr('content', ogLocale);

    // Rewrite stylesheet, favicon, and script prefixes
    $('link[href="style.min.css"]').attr('href', `${assetPrefix}style.min.css`);
    $('link[rel="icon"]').each((_, el) => {
        const href = $(el).attr('href');
        if (href && href.startsWith('assets/')) $(el).attr('href', `${assetPrefix}${href}`);
    });
    $('script[src]').each((_, el) => {
        const src = $(el).attr('src');
        if (src && !/^(?:https?:|\/|\.\.\/)/i.test(src)) $(el).attr('src', `${assetPrefix}${src}`);
    });
    $('img[src]').each((_, el) => {
        const src = $(el).attr('src');
        if (src && !/^(?:https?:|\/|\.\.\/)/i.test(src)) $(el).attr('src', `${assetPrefix}${src}`);
        const srcset = $(el).attr('srcset');
        if (srcset) $(el).attr('srcset', rewriteSrcset(srcset, assetPrefix));
    });

    if (translation) {
        $('title').text(translation.metaTitle);
        $('meta[name="description"]').attr('content', translation.metaDesc);
        $('meta[property="og:title"]').attr('content', translation.ogTitle);
        $('meta[property="og:description"]').attr('content', translation.ogDesc);
        $('meta[name="twitter:title"]').attr('content', translation.ogTitle);
        $('meta[name="twitter:description"]').attr('content', translation.ogDesc);

        $('.skip-link').text(translation.skipLink);
        $('nav .logo-area').attr('aria-label', translation.ariaHome);
        $('nav .nav-links').attr('aria-label', translation.ariaPrimaryNav);
        $('nav .nav-links a').eq(0).text(translation.navHome);
        $('nav .nav-links a').eq(1).text(translation.navPrivacy);
        $('#theme-toggle')
            .attr('aria-label', translation.ariaThemeToggle)
            .attr('title', translation.ariaThemeToggle);
        $('.hamburger').attr('aria-label', translation.ariaMenu);

        $('.support-status').text(translation.heroStatus);
        $('main h1').text(translation.h1);
        $('.support-lead').text(translation.heroLead);
        $('#start-title').text(translation.sectionTitle);

        $('.support-topic-group').each((i, el) => {
            const gData = translation.groups?.[i];
            if (!gData) return;
            const g = $(el);
            g.find('.support-topic-header h3').text(gData.title);
            g.find('.support-topic-header p').text(gData.desc);
            if (gData.ariaLabel) g.find('.support-topic-links').attr('aria-label', gData.ariaLabel);
            g.find('.support-topic-links a').each((j, a) => {
                const link = gData.links?.[j];
                if (!link) return;
                $(a).attr('href', link.href).text(link.text);
            });
        });

        $('details.support-anchor-section').each((_, el) => {
            const d = $(el);
            const id = d.attr('id');
            const sData = translation.sections?.[id];
            if (!sData) {
                throw new Error(`help-locales/${code}.json is missing section "${id}"`);
            }
            const sum = d.find('> summary');
            sum.find('.support-eyebrow').text(sData.eyebrow);
            sum.find('h2').text(sData.title);
            d.children().not('summary').remove();
            d.append(`\n            ${sData.bodyHtml}\n        `);
        });

        const bottomBtns = $('main > .support-actions a');
        bottomBtns.eq(0).text(translation.backHome);
        bottomBtns.eq(1).text(translation.privacyBtn);

        $('footer .footer-ram').text(translation.footerRam);
        $('footer .footer-copyright').html(`&copy; 2026 KoalaSync. ${escapeAttr(translation.footerCopy)}`);
        const footerLinks = $('footer .footer-links a');
        footerLinks.eq(0).text(translation.footerHome);
        footerLinks.eq(1).text(translation.footerHelp);
        footerLinks.eq(2).text(translation.footerPrivacy);
        footerLinks.eq(3).text(translation.footerLegal);
    }

    // Add Tutorial link in nav (matches tutorial.html) and language dropdown
    const tutorialLabel = translation?.navTutorial || 'Tutorial';
    const navLinks = $('nav .nav-links');
    if (navLinks.find('a[href="tutorial"]').length === 0) {
        navLinks.find('a').eq(0).after(`<a href="tutorial">${escapeAttr(tutorialLabel)}</a>`);
    }
    const langAria = translation?.ariaLangSelect || 'Select language';
    if ($('nav .lang-select-container').length === 0) {
        $('nav .nav-right .hamburger').before(buildLangPicker(code, langAria));
    }

    // Rewrite internal links inside <main>, <nav>, and <footer>
    $('a[href]').each((_, el) => {
        const href = $(el).attr('href');
        const nextHref = rewriteRelativeHref(href, code, assetPrefix);
        if (nextHref !== href) $(el).attr('href', nextHref);
    });

    // Update JSON-LD structured data to match this exact language & canonical URL
    const ldScript = $('script[type="application/ld+json"]');
    if (ldScript.length === 1) {
        const ld = JSON.parse(ldScript.html());
        const collection = ld['@graph'].find(item => Array.isArray(item['@type']) && item['@type'].includes('CollectionPage'));
        const breadcrumb = ld['@graph'].find(item => item['@type'] === 'BreadcrumbList');
        if (collection) {
            collection['@id'] = `${canonicalUrl}#webpage`;
            collection.url = canonicalUrl;
            collection.inLanguage = code;
            if (translation) {
                collection.name = translation.ogTitle;
                collection.headline = translation.headline;
                collection.description = translation.schemaDesc;
                collection.mainEntity = collection.mainEntity.map((q) => {
                    const matchEntry = Object.values(translation.sections || {}).find(s => s.faqAnswer && s.originalTitle === q.name);
                    return matchEntry
                        ? { '@type': 'Question', name: matchEntry.title, acceptedAnswer: { '@type': 'Answer', text: matchEntry.faqAnswer } }
                        : q;
                });
            }
        }
        if (breadcrumb) {
            breadcrumb['@id'] = `${canonicalUrl}#breadcrumb`;
            if (breadcrumb.itemListElement?.[1]) {
                breadcrumb.itemListElement[1].item = canonicalUrl;
                if (translation?.breadcrumbHelp) {
                    breadcrumb.itemListElement[1].name = translation.breadcrumbHelp;
                }
            }
        }
        ldScript.text(JSON.stringify(ld, null, 2).replace(/</g, '\\u003c'));
    }

    return $.html();
}

function buildLocalizedHelpPages(websiteDir, wwwDir) {
    const baseHtml = fs.readFileSync(path.join(websiteDir, 'help.html'), 'utf8');
    const localesDir = path.join(websiteDir, 'help-locales');
    const $base = load(baseHtml);
    const originalTitleById = {};
    $base('details.support-anchor-section').each((_, el) => {
        const d = $base(el);
        originalTitleById[d.attr('id')] = d.find('> summary h2').text().trim();
    });

    for (const langMeta of LANG_OPTIONS) {
        const isEn = langMeta.code === 'en';
        let translation = null;
        if (!isEn) {
            const locPath = path.join(localesDir, `${langMeta.code}.json`);
            if (!fs.existsSync(locPath)) {
                throw new Error(`Missing localized help file: ${locPath}`);
            }
            translation = JSON.parse(fs.readFileSync(locPath, 'utf8'));
            for (const [id, sData] of Object.entries(translation.sections || {})) {
                sData.originalTitle = originalTitleById[id];
            }
        }
        const outHtml = renderLocalizedHelpHtml(baseHtml, langMeta, translation);
        const dest = isEn
            ? path.join(wwwDir, 'help.html')
            : path.join(wwwDir, langMeta.code, 'help.html');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, outHtml, 'utf8');
        console.log(`  Built localized help: ${isEn ? 'help.html' : `${langMeta.code}/help.html`}`);
    }
}

module.exports = { LANG_OPTIONS, buildLocalizedHelpPages };
