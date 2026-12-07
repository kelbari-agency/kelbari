// IndexNow on every production deploy, plus honest <lastmod> dates in the sitemap.
//
// onPostBuild (before the deploy):
//   1. Reads every URL in dist/sitemap.xml and fingerprints the page's real content
//      (title, meta description and <main>), ignoring script/style names that change on every build.
//   2. Compares the fingerprints with the previous production deploy (kept in Netlify's build cache).
//   3. Pages that changed (or are new) get today's date as <lastmod>; unchanged pages keep the date
//      they last changed. On the very first run, the dates the build wrote are kept as they are.
// onSuccess (after the deploy):
//   4. Sends the changed URLs to IndexNow (Bing, Yandex and others share submissions), and saves
//      the fingerprints for next time.
//
// It only runs for production deploys, never fails a build, and reports what it did in the
// deploy summary on Netlify. The key is the <32 hex characters>.txt file in public/.

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MANIFEST = '.indexnow/manifest.json';
const ENDPOINT = 'https://api.indexnow.org/indexnow';

let pending = null; // handed from onPostBuild to onSuccess

const today = () => new Date().toISOString().slice(0, 10);
const isProduction = () => process.env.CONTEXT === 'production';

function fingerprint(html) {
  const pick = (re) => (html.match(re) || [''])[0];
  const parts = [
    pick(/<title>[\s\S]*?<\/title>/i),
    pick(/<meta name="description"[^>]*>/i),
    pick(/<main[\s\S]*<\/main>/i) || html,
  ].join('\n');
  return createHash('sha256').update(parts).digest('hex');
}

function fileFor(publishDir, loc) {
  const path = new URL(loc).pathname;
  return join(publishDir, path.endsWith('/') ? `${path}index.html` : path);
}

async function findKey(publishDir) {
  for (const name of await readdir(publishDir)) {
    const m = name.match(/^([0-9a-f]{32})\.txt$/);
    if (m && (await readFile(join(publishDir, name), 'utf8')).trim() === m[1]) return m[1];
  }
  return null;
}

export const onPostBuild = async ({ constants, utils }) => {
  if (!isProduction()) return;
  try {
    const publishDir = constants.PUBLISH_DIR;
    const sitemapPath = join(publishDir, 'sitemap.xml');
    let sitemap = await readFile(sitemapPath, 'utf8');
    const locs = [...sitemap.matchAll(/<loc>(https?:\/\/[^<]+)<\/loc>/g)].map((m) => m[1]).filter((u) => !/\.(webp|jpe?g|png|gif|svg)$/i.test(u));

    const hadCache = await utils.cache.restore(MANIFEST);
    const previous = hadCache ? JSON.parse(await readFile(MANIFEST, 'utf8')) : {};
    const firstRun = !hadCache || !Object.keys(previous).length;

    const next = {};
    const changed = [];
    for (const loc of locs) {
      let html;
      try { html = await readFile(fileFor(publishDir, loc), 'utf8'); } catch { continue; }
      const hash = fingerprint(html);
      const before = previous[loc];
      if (firstRun) {
        const written = sitemap.match(new RegExp(`<loc>${loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</loc>\\s*<lastmod>([^<]+)</lastmod>`));
        next[loc] = { hash, lastmod: written ? written[1] : today() };
        changed.push(loc);
      } else if (!before || before.hash !== hash) {
        next[loc] = { hash, lastmod: today() };
        changed.push(loc);
      } else {
        next[loc] = before;
      }
    }

    // Write honest <lastmod> dates back into the sitemap.
    sitemap = sitemap.replace(/(<loc>(https?:\/\/[^<]+)<\/loc>\s*<lastmod>)([^<]+)(<\/lastmod>)/g,
      (m, a, loc, old, b) => (next[loc] ? `${a}${next[loc].lastmod}${b}` : m));
    await writeFile(sitemapPath, sitemap);

    pending = { publishDir, next, changed, firstRun, total: locs.length };
    console.log(`[indexnow] ${changed.length} of ${locs.length} pages changed${firstRun ? ' (first run: submitting all)' : ''}`);
  } catch (error) {
    pending = null;
    console.log(`[indexnow] skipped: ${error.message}`);
    utils.status.show({ title: 'IndexNow', summary: `Skipped: ${error.message}` });
  }
};

export const onSuccess = async ({ utils }) => {
  if (!isProduction() || !pending) return;
  const { publishDir, next, changed, firstRun, total } = pending;
  let summary;
  try {
    if (!changed.length) {
      summary = `No page content changed (${total} pages checked), so nothing was submitted.`;
    } else {
      const key = await findKey(publishDir);
      if (!key) throw new Error('no IndexNow key file (32 hex characters .txt) in the published site');
      const host = new URL(changed[0]).host;
      const body = { host, key, keyLocation: `https://${host}/${key}.txt`, urlList: changed };
      if (process.env.INDEXNOW_DRY_RUN) {
        summary = `Dry run: would submit ${changed.length} URL(s).`;
        console.log(JSON.stringify(body, null, 2));
      } else {
        const res = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
        if (res.status !== 200 && res.status !== 202) throw new Error(`IndexNow answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
        summary = `Submitted ${changed.length} of ${total} pages to IndexNow (HTTP ${res.status})${firstRun ? ', first run' : ''}: ${changed.map((u) => new URL(u).pathname).join(', ')}`;
      }
    }
    // Only remember this deploy's fingerprints once the deploy (and submission) succeeded.
    await mkdir(dirname(MANIFEST), { recursive: true });
    await writeFile(MANIFEST, JSON.stringify(next, null, 2));
    await utils.cache.save(MANIFEST);
  } catch (error) {
    summary = `Not submitted: ${error.message}`;
  }
  console.log(`[indexnow] ${summary}`);
  utils.status.show({ title: 'IndexNow', summary });
};
