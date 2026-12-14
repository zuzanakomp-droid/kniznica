/*
 * Sprostredkovateľ pre Knižnicu: podľa ISBN nájde knihu na Martinus.sk a Databazeknih.cz
 * a vráti jej údaje ako JSON. Beží zadarmo na Cloudflare Workers.
 *
 * Volanie:  https://<tvoj-worker>.workers.dev/?isbn=9788081599835
 * Odpoveď:  { isbn, nazov, autori[], povodny, rok1, preklad, vyd, rokv, strany, jazyk, seria, zaner, img, zdroje[] }
 *
 * Do Martinusu ani Databáze knih sa posiela len ISBN hľadanej knihy, nič iné.
 */

// Odkiaľ smie stránka volať (tvoja knižnica na GitHub Pages; localhost na skúšanie).
const ALLOWED = [/^https:\/\/[a-z0-9-]+\.github\.io$/i, /^http:\/\/localhost(:\d+)?$/];

const UA = 'Mozilla/5.0 (compatible; kniznica-isbn/1.0)';

const decode = s => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
const strip = s => decode(String(s || '').replace(/<[^>]+>/g, ' '));
const pick = (s, re) => { const m = re.exec(s); return m ? decode(m[1]) : ''; };
const ldjson = html => {
  const out = [];
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { const d = JSON.parse(m[1]); (Array.isArray(d) ? d : [d]).forEach(x => out.push(x)); } catch (e) { /* nevadí */ }
  }
  return out;
};
const isBook = x => [].concat(x['@type'] || []).includes('Book');
const digits = s => String(s || '').replace(/[^0-9X]/gi, '');

const get = async (url, ms = 9000) => {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'sk,cs;q=0.8' }, redirect: 'follow', signal: c.signal });
    return r.ok ? { url: r.url, html: await r.text() } : null;
  } catch (e) { return null; } finally { clearTimeout(t); }
};

/* riadky typu <dt>Nadpis</dt><dd>hodnota</dd> → { Nadpis: 'hodnota' } */
const rows = html => {
  const o = {};
  for (const m of String(html || '').matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)) { const k = strip(m[1]); if (k && !(k in o)) o[k] = strip(m[2]); }
  return o;
};
const LANG = [['sloven', 'sk'], ['česk', 'cs'], ['češt', 'cs'], ['angl', 'en'], ['nem', 'de'], ['něm', 'de'], ['poľ', 'pl'], ['pol', 'pl'], ['maď', 'hu'], ['franc', 'fr'], ['rus', 'ru'], ['špan', 'es'], ['španěl', 'es'], ['tal', 'it']];
const langCode = s => { s = String(s || '').toLowerCase(); const f = LANG.find(([k]) => s.startsWith(k)); return f ? f[1] : ''; };
const year = s => pick(String(s || ''), /(\d{4})/);

/* ---------- Martinus.sk ---------- */
export const parseMartinus = (html, isbn) => {
  const book = ldjson(html).find(isBook);
  if (!book || digits(book.isbn) !== isbn) return null;
  const crumbs = ldjson(html).find(x => x['@type'] === 'BreadcrumbList');
  const items = (crumbs && crumbs.itemListElement) || [];
  const r = rows(html);
  const seriesKey = Object.keys(r).find(k => /diel série$/.test(k));
  const authors = pick(html, /<ul class="product-detail__author[^"]*" title="([^"]*)"/);
  return {
    nazov: decode(book.name),
    autori: authors ? authors.split(/\s*,\s*/) : [],
    povodny: r['Originálny názov'] || '',
    preklad: r['Preklad'] || '',
    vyd: decode(book.publisher && book.publisher.name),
    rokv: year(r['Dátum vydania']) || year(r['Rok vydania']),
    strany: digits(book.numberOfPages) || digits(r['Počet strán']),
    jazyk: r['Jazyk'] || '', lang: langCode(r['Jazyk']),
    seria: seriesKey ? r[seriesKey] + ' ' + seriesKey.replace(/\..*/, '') : '',
    zaner: items.length > 1 ? decode(items[items.length - 1].item.name) : '',
    img: book.image || ''
  };
};
const martinus = async isbn => {
  const s = await get(`https://www.martinus.sk/search?q=${isbn}`);
  if (!s) return null;
  const link = pick(s.html, /href="(\/\d+-[^"]+\/kniha)"/);
  if (!link) return null;
  const p = await get('https://www.martinus.sk' + link);
  if (!p) return null;
  const d = parseMartinus(p.html, isbn);
  if (d) d.url = 'https://www.martinus.sk' + link;
  return d;
};

/* ---------- Databazeknih.cz ---------- */
export const parseDbk = (html, more, isbn) => {
  const book = ldjson(html).find(isBook);
  if (!book || digits(book.isbn) !== isbn) return null;
  const r = rows(more);
  const om = /^(.*?),\s*(\d{4})$/.exec(r['Originální název'] || '');
  return {
    nazov: decode(book.name),
    autori: [].concat(book.author || []).map(a => decode(a.name)),
    povodny: om ? om[1] : (r['Originální název'] || ''),
    rok1: om ? om[2] : '',
    preklad: r['Překlad'] || '',
    vyd: decode(([].concat(book.publisher || [])[0] || {}).name),
    rokv: pick(html, /<br \/>\s*(\d{4})\s*<span class='pozn'>/),
    strany: digits(r['Počet stran']),
    jazyk: r['Jazyk vydání'] || '', lang: langCode(r['Jazyk vydání']),
    seria: pick(html, /href='\/serie\/[^']*' title='([^']*)'/),
    zaner: [...html.matchAll(/<a href='\/zanry\/[^']*'>([^<]*)<\/a>/g)].map(m => decode(m[1])).join(', '),
    img: decode(book.image || '')
  };
};
const dbk = async isbn => {
  const s = await get(`https://www.databazeknih.cz/search?q=${isbn}`);
  if (!s) return null;
  const id = pick(s.url, /-(\d+)(?:\?|$)/);
  if (!id) return null;
  const more = await get(`https://www.databazeknih.cz/book-detail-more-info/${id}`);
  const d = parseDbk(s.html, more ? more.html : '', isbn);
  if (d) d.url = s.url;
  return d;
};

/* ---------- spojenie: Martinus má prednosť (slovenské vydanie), Databáze knih doplní zvyšok ---------- */
export const merge = (isbn, m, d) => {
  const out = { isbn, zdroje: [] };
  for (const [name, src] of [['Martinus', m], ['Databáze knih', d]]) {
    if (!src) continue;
    out.zdroje.push({ nazov: name, url: src.url });
    for (const [k, v] of Object.entries(src)) {
      if (k === 'url') continue;
      const empty = out[k] === undefined || out[k] === '' || (Array.isArray(out[k]) && !out[k].length);
      if (empty && v && !(Array.isArray(v) && !v.length)) out[k] = v;
    }
  }
  return out;
};

export default {
  async fetch(req) {
    const origin = req.headers.get('Origin') || '';
    const cors = ALLOWED.some(r => r.test(origin)) ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET' } });
    const isbn = digits(new URL(req.url).searchParams.get('isbn'));
    if (!/^97[89]\d{10}$/.test(isbn)) return Response.json({ chyba: 'Pošli ISBN-13, napr. ?isbn=9788081599835' }, { status: 400, headers: cors });
    const [m, d] = await Promise.all([martinus(isbn), dbk(isbn)]);
    return Response.json(merge(isbn, m, d), { headers: { ...cors, 'Cache-Control': 'public, max-age=86400' } });
  }
};
