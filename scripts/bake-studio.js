'use strict';
// Offline only. Pack menu glyphs, never inflate a whole TTF on the car for Studio.
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const root = path.join(__dirname,'..');
const app = path.join(root,'apps/id7_cockpit_plus');
const kit = path.join(root,'vendor/cauliflowermossgrape-idrive7-apps/kit/runtime');
const font = require(path.join(app,'bmw_font'));
const spec = require(path.join(app,'app.json'));
const menu = fs.readFileSync(path.join(app,'cockpit_menu.js'),'utf8');
let text = menu;
for (const lang of ['zh-CN','zh-TW']) {
    const dict = require(path.join(kit,'locales',lang+'.json'));
    for (const it of spec.settings) {
        if (menu.indexOf(it.key)<0) continue;
        for (const label of [it.label].concat((it.options||[]).map(o=>o[1]),Object.values(it.labels||{}))) {
            text += dict[label] || label;
        }
    }
    text += dict['Reading UDS...'] || '';
}
const chars = Array.from(new Set(text.match(/[^\x00-\x7f]/g))).sort().join('');
const load = file=>font.parseTtf(zlib.inflateSync(fs.readFileSync(path.join(app,file)).slice(12)));
const cjk = load(font.CJK_PACK_FILENAME);
const latin = load(font.LATIN_PACK_FILENAME);
const px = 36;
const out = font.bakeSizeAtlas(cjk,px,Array.from(chars).filter(c=>cjk.cmapLookup(c.charCodeAt(0))).join(''),0);
const base = font.bakeSizeAtlas(latin,px,Array.from({length:95},(_,i)=>String.fromCharCode(i+32)).join(''),0);
for (const [code,glyph] of Object.entries(base.glyphs)) {
    glyph[1] += out.atlasH;
    out.glyphs[code] = glyph;
}
out.atlasH += base.atlasH;
if (out.atlasH>2048 || !out.glyphs['阈'.charCodeAt(0)]) throw Error('Check Studio atlas dimensions and glyphs');
out.alpha = zlib.deflateSync(Buffer.concat([out.alpha,base.alpha]),{level:9}).toString('base64');
const cacheKey = require('crypto').createHash('sha256').update(JSON.stringify(out)).digest('hex').slice(0,12);
const dest = path.join(kit,'fonts/studio.json');
fs.writeFileSync(dest,JSON.stringify({cacheKey,sizes:[out]})+'\n');
console.log(chars.length, out.atlasW, out.atlasH, fs.statSync(dest).size);
