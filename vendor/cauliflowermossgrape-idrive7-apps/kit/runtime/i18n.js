'use strict';
// Local display translation only. Never use this on signal names, IDs or stored settings.
const fs = require('fs');
const path = require('path');
const defaultLocale = require('./locale.json');
let dict = defaultLocale.strings || {};
const defaultLanguage = defaultLocale.language || 'en';
let systemLanguage = null;
let language = defaultLanguage;
let localizedValues = new Set(Object.values(dict));
const cache = new Map();
function getLanguage() { return language; }
function getSystemLanguage() { return systemLanguage; }

function normalizeLanguage(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'object') {
        const inner = raw.currentDisplayLanguage !== undefined ? raw.currentDisplayLanguage
            : (raw.language || raw.code || raw.locale || raw.name || raw.value);
        return inner !== undefined ? normalizeLanguage(inner) : null;
    }
    const s = String(raw).trim();
    if (!s || /^auto$/i.test(s) || /^c(\.|$)/i.test(s) || /^posix$/i.test(s)) return null;
    const low = s.toLowerCase().replace(/\..*$/, '').replace(/@.*$/, '');
    if (/^zh[-_]?tw\b|^zh[-_]?hk\b|^zh[-_]?mo\b|^zh[-_]?hant\b|chinese[_ -]?traditional|traditional[_ -]?chinese|^(?:chinesisch|kantonesisch)[_-]?traditionell$/.test(low)) {
        return 'zh-TW';
    }
    if (/^zh[-_]?cn\b|^zh[-_]?sg\b|^zh[-_]?hans\b|^zh$|chinese[_ -]?simplified|simplified[_ -]?chinese|^(?:chinesisch|kantonesisch)[_-]?simple$/.test(low)) {
        return 'zh-CN';
    }
    if (/^[a-z]{2}(?:[-_][a-z]{2})?$/.test(low) || /english|englisch|german|deutsch|french|franzoesisch|francais|spanish|spanisch|espanol|italian|italienisch|italiano|japanese|japanisch|korean|koreanisch|russian|russisch|dutch|niederlaendisch|flaemisch|polish|polnisch|portuguese|portugiesisch|swedish|schwedisch|norwegian|norwegisch|danish|daenisch|finnish|finnisch|czech|tschechisch|greek|griechisch|hungarian|ungarisch|romanian|rumaenisch|slovak|slowakisch|slovenian|slowenisch|ukrainian|ukrainisch|vietnamese|vietnamesisch|indonesian|indonesisch|hebrew|hebraeisch|turkish|tuerkisch|arabic|arabisch|thai/.test(low)) {
        return 'en';
    }
    return null;
}

function setSystemLanguage(raw) {
    const norm = normalizeLanguage(raw);
    systemLanguage = norm;
    return systemLanguage;
}
// Plural forms live in the locale catalogs: "fault|faults<TAB>ошибка|ошибки|ошибок".
// The key is the English text for 1 and for many, exactly as English shows it (both the same
// when English does not change, e.g. "items|items"). Without a row the English form is returned
// and the drawn line goes through t() as before, so catalogs without plural rows (zh-CN) render unchanged.
// The rule picks the form index; Node 8 on the car has no Intl.PluralRules.
const PLURAL_RULES = {
    en: (n) => (n === 1 ? 0 : 1),
    ru: (n) => { // one | few | many
        const mod100 = Math.abs(n) % 100, mod10 = mod100 % 10;
        if (mod100 >= 11 && mod100 <= 14) return 2;
        if (mod10 === 1) return 0;
        return mod10 >= 2 && mod10 <= 4 ? 1 : 2;
    },
    'zh-CN': () => 0,
    'zh-TW': () => 0,
};
function plural(n, one, other, lang) {
    const key = one + '|' + other, lng = lang || language;
    const translated = lng !== 'en' && Object.prototype.hasOwnProperty.call(dict, key) && (!lang || lang === language);
    if (!translated) return n === 1 ? one : other;
    const forms = dict[key].split('|'), rule = PLURAL_RULES[lng] || PLURAL_RULES.en;
    return forms[Math.min(rule(n), forms.length - 1)];
}
let folded = Object.create(null);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let phrases = [];
let pattern = /(?!)/;
function rebuildLookup(nextLang, nextDict) {
    language = nextLang || 'en';
    dict = nextDict || {};
    localizedValues = new Set(Object.values(dict));
    folded = Object.create(null);
    Object.keys(dict).forEach((key) => { folded[key.toLowerCase()] = dict[key]; });
    phrases = Object.keys(dict).filter((s) => s.length >= 4 && s.indexOf('|') < 0).sort((a, b) => b.length - a.length);
    pattern = phrases.length
        ? new RegExp('(^|[^A-Za-z0-9_./])(' + phrases.map(escape).join('|') + ')(?=$|[^A-Za-z0-9_./])', 'gi')
        : /(?!)/;
    cache.clear();
}
rebuildLookup(defaultLanguage, defaultLocale.strings || {});

function setLanguage(lang) {
    const target = (!lang || lang === 'auto') ? (systemLanguage || defaultLanguage) : String(lang);
    if (target === 'en') {
        rebuildLookup('en', {});
        return 'en';
    }
    if (target === defaultLanguage && defaultLocale.strings) {
        rebuildLookup(defaultLanguage, defaultLocale.strings);
        return defaultLanguage;
    }
    try {
        const locPath = path.join(__dirname, 'locales', target + '.json');
        if (fs.existsSync(locPath)) {
            const parsed = JSON.parse(fs.readFileSync(locPath, 'utf8'));
            rebuildLookup(target, parsed || {});
            return target;
        }
    } catch (e) { /* keep active locale on read failure */ }
    if (target !== language) {
        rebuildLookup(defaultLanguage, defaultLocale.strings || {});
    }
    return language;
}

function t(value) {
    const s = String(value == null ? '' : value);
    if (language === 'en') return s;
    if (!/[A-Za-z]/.test(s)) return s; // numeric telemetry / already translated labels: hot path
    if (s.trim() === 'rpm') return s; // preserve the physical unit; uppercase RPM headings may translate
    if (cache.has(s)) return cache.get(s);
    const key = s.trim();
    if (localizedValues.has(key)) return s;
    let out;
    if (Object.prototype.hasOwnProperty.call(dict, key)) {
        out = s.slice(0, s.indexOf(key)) + dict[key] + s.slice(s.indexOf(key) + key.length);
    } else if (Object.prototype.hasOwnProperty.call(folded, key.toLowerCase())) {
        out = s.slice(0, s.indexOf(key)) + folded[key.toLowerCase()] + s.slice(s.indexOf(key) + key.length);
    } else {
        // Short words need context: "min 70" is a minimum, "12 min" is minutes.
        out = (language === 'zh-CN' || language === 'zh-TW') ? s.replace(/\bmin(?=\s+-?\d)/g, '最小').replace(/\bmax(?=\s+-?\d)/g, '最大')
            .replace(/\bAVG(?=\s+[+-]?\d)/g, '平均').replace(/\bACC\b/g, '加速') :
            language === 'ru' ? s.replace(/\bmin(?=\s+-?\d)/g, 'мин.').replace(/\bmax(?=\s+-?\d)/g, 'макс.')
                .replace(/\bAVG(?=\s+[+-]?\d)/g, 'СРЕД.').replace(/\bACC\b/g, 'РАЗГОН') : s;
        out = out.replace(pattern, (_, before, word) => before + (dict[word] || folded[word.toLowerCase()]));
    }
    if (cache.size >= 2048) cache.clear();
    cache.set(s, out);
    return out;
}
module.exports = { t, plural, PLURAL_RULES, dict, getLanguage, setLanguage, normalizeLanguage, setSystemLanguage, getSystemLanguage };
