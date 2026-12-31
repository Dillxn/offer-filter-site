#!/usr/bin/env node
'use strict';
/*
 * Local Chromium checks for offerfilter.org:   node tools/test-launch-help.cjs
 *
 * Serves the site the way GitHub Pages does (directory index files, 404.html for missing paths) and checks:
 * no horizontal overflow at 360 and 1366 px, no console errors, every internal link and asset resolves, the
 * download button is labelled from assets/release.json, the install steps (every risk statement, and the 0.5.0
 * guide's words with none of the retired ones) and legal pages are present, the
 * feedback form's messages for 201/429/400/413/offline/network/timeout, the dialogs and their addresses
 * (#help, #feedback, ...), reduced motion (the 3D scenery still, nothing of the film loaded), the muted film loop's
 * 30 fps cap, and that a phone fetches one poster and one emblem image and no video or soundtrack before Play.
 *
 * It also checks dark mode (with the sky on System, a dark device gets the night sky; the reading pages switch palette,
 * with readable contrast), the iPhone visitor's path, and the film player's controls and captions button.
 * tools/test-site.cjs covers the live film, its player and the 3D scenery in depth.
 *
 * Release gates come last. The site may be deployed only when they pass: the legal pages carry no drafting notes,
 * the app's own privacy text names the same private contact as the site, and once assets/release.json is 0.5.0 or
 * later, the terms and privacy describe Autopilot and drop the retired area mode and 0.4.73 wording. A failed gate
 * fails the run with "NOT READY TO DEPLOY", after every other check has run and passed.
 *
 * Nothing leaves this machine: every request that is not to the local server is answered by a fake or aborted, so
 * the real feedback endpoint never receives anything. Needs Playwright with Chromium (set CHROMIUM_EXECUTABLE_PATH
 * to use a specific browser binary); WebGL is drawn by SwiftShader, as in tools/test-site.cjs, so no GPU is needed.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const FEEDBACK = 'https://nwglojlrzfbsibtoqjzc.supabase.co/functions/v1/offer-filter-feedback';
const APK = 'https://dash-offer-filter-build.onrender.com/OfferFilter.apk';
// The Download link: the feedback service's counted download link, which sends the browser on to APK.
const DOWNLOAD = FEEDBACK + '/download';
const CONTACT = 'privacy@offerfilter.org';
// The same notes tools/build-legal.py refuses (DRAFT_MARKERS there).
const DRAFT_MARKERS = /have a lawyer|not legal advice|no attorney review|draft of \d|not yet configured|to add before public release|\b(?:TODO|TBD|FIXME)\b/i;
const AUTOPILOT_VERSION_CODE = 80; // 0.5.0
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const PAGES = ['/', '/install/', '/privacy/', '/terms/', '/license/', '/404.html'];
const WIDTHS = [360, 1366];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.vtt': 'text/vtt', '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4a': 'audio/mp4', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.xml': 'application/xml', '.txt': 'text/plain', '.md': 'text/markdown', '.mp3': 'audio/mpeg',
};

function loadPlaywright() {
  try { return require('playwright'); } catch (error) {
    // A global install next to this Node (e.g. /usr/local/lib/node_modules/playwright).
    return require(path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'playwright'));
  }
}

function serve() {
  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400).end(); return; }
    let file = path.resolve(root, '.' + pathname);
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      if (!pathname.endsWith('/')) { res.writeHead(301, {Location: pathname + '/'}).end(); return; }
      file = path.join(file, 'index.html');
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, {'Content-Type': MIME['.html']}).end(fs.readFileSync(path.join(root, '404.html')));
      return;
    }
    const type = MIME[path.extname(file)] || 'application/octet-stream', size = fs.statSync(file).size;
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (!range) { res.writeHead(200, {'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes'}); fs.createReadStream(file).pipe(res); return; }
    const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
    res.writeHead(206, {'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes'});
    fs.createReadStream(file, {start, end}).pipe(res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function get(base, url) {
  return new Promise((resolve, reject) => {
    http.get(new URL(url, base), res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
}

// Every visible piece of text, inside the page or an open dialog, is at least 11 px.
const smallText = () => {
  const small = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!node.textContent.trim() || !element || element.closest('script,style,noscript,video,dialog:not([open])')) continue;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || getComputedStyle(element).visibility === 'hidden') continue;
    const size = parseFloat(getComputedStyle(element).fontSize);
    if (size < 11) small.push(`${size}px "${node.textContent.trim().slice(0, 40)}"`);
  }
  return small;
};

// Contrast of the reading pages' text against every background it sits on (the sky gradient's stops, the callout,
// the platform note, the primary button, the 0.5.0 tag). Colors come from the page's own CSS variables.
const readingContrast = () => {
  const probe = document.createElement('i');
  document.body.appendChild(probe);
  const rgb = value => {
    probe.style.color = '';
    probe.style.color = value;
    const [r, g, b] = getComputedStyle(probe).color.match(/[\d.]+/g).map(Number);
    return [r, g, b];
  };
  const lum = c => c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const x = lum(rgb(a)), y = lum(rgb(b)); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const css = getComputedStyle(document.documentElement);
  const v = name => css.getPropertyValue(name).trim();
  const out = {};
  const check = (name, fg, backgrounds) => { out[name] = +Math.min(...backgrounds.map(bg => ratio(fg, bg))).toFixed(2); };
  const sky = [v('--sky-top'), v('--sky-mid'), v('--sky-low')];
  check('text', v('--text'), [...sky, v('--sand')]);
  check('muted', v('--muted'), [...sky, v('--sand')]);
  check('links and headings', v('--ink'), [...sky, v('--sand'), v('--sage')]);
  check('button', v('--on-ink'), [v('--ink'), v('--ink-hover')]);
  check('note and tag', v('--ink'), [v('--sage')]);
  probe.remove();
  return out;
};

const release = JSON.parse(fs.readFileSync(path.join(root, 'assets/release.json'), 'utf8'));
const releaseSize = release.sizeBytes >= 1e6 ? (release.sizeBytes / 1e6).toFixed(1) + ' MB' : Math.round(release.sizeBytes / 1e3) + ' KB';
const results = [];
const pass = (name, detail) => { results.push(detail === undefined ? name : `${name}: ${detail}`); };
const gates = {passed: [], failed: []};
const gate = (name, ok, detail) => { (ok ? gates.passed : gates.failed).push(ok || !detail ? name : `${name}: ${detail}`); };

async function main() {
  const {chromium} = loadPlaywright();
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
    ...(process.env.CHROMIUM_EXECUTABLE_PATH ? {executablePath: process.env.CHROMIUM_EXECUTABLE_PATH} : {})});
  const escaped = [];

  // A context that cannot reach the internet. Pages see the feedback endpoint only through fakes set per test.
  async function context(options = {}) {
    const ctx = await browser.newContext(options);
    await ctx.route(url => !url.href.startsWith(base), route => {
      escaped.push(route.request().method() + ' ' + route.request().url());
      return route.abort('blockedbyclient');
    });
    return ctx;
  }
  function watch(page) {
    const errors = [];
    page.on('pageerror', error => errors.push('pageerror: ' + error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push('console: ' + message.text()); });
    return errors;
  }

  try {
    // 1. Every page: no overflow, no console errors, nothing external on load, every local reference resolves.
    const checkedUrls = new Map();
    for (const width of WIDTHS) {
      const ctx = await context({viewport: {width, height: 860}});
      for (const pathname of PAGES) {
        const page = await ctx.newPage();
        const errors = watch(page);
        const response = await page.goto(base + pathname, {waitUntil: 'networkidle'});
        assert.equal(response.status(), 200, pathname + ' status');
        await page.evaluate(() => document.fonts.ready);
        assert.deepEqual(await page.evaluate(smallText), [], `${pathname} at ${width}px has text under 11px`);
        const bounds = await page.evaluate(() => ({scroll: document.documentElement.scrollWidth, viewport: innerWidth}));
        assert(bounds.scroll <= bounds.viewport, `${pathname} at ${width}px overflows: ${JSON.stringify(bounds)}`);
        const refs = await page.evaluate(() => {
          const out = [];
          const add = (value, kind) => { if (value) out.push({value, kind}); };
          document.querySelectorAll('a[href]').forEach(a => add(a.getAttribute('href'), 'a'));
          document.querySelectorAll('link[href]').forEach(l => add(l.getAttribute('href'), 'link'));
          document.querySelectorAll('script[src],img[src],source[src],track[src]').forEach(e => add(e.getAttribute('src'), 'asset'));
          document.querySelectorAll('img[srcset],source[srcset]').forEach(e => e.getAttribute('srcset').split(',').forEach(s => add(s.trim().split(/\s+/)[0], 'asset')));
          document.querySelectorAll('video').forEach(v => { add(v.getAttribute('poster'), 'asset'); Object.values(v.dataset).forEach(d => add(d, 'asset')); });
          document.querySelectorAll('meta[property^="og:"],meta[name^="twitter:"]').forEach(m => { if (/^https?:/.test(m.content)) add(m.content, 'meta'); });
          return out;
        });
        for (const {value, kind} of refs) {
          assert(!/^http:\/\//.test(value), `${pathname}: insecure link ${value}`);
          assert(!/dillxn\.github\.io|offer-filter-site\/(tree|blob)\/app-source/.test(value), `${pathname}: stale link ${value}`);
          if (value.startsWith('#')) {
            const name = value.slice(1);
            if (!name) continue;
            const exists = await page.evaluate(n => !!(document.getElementById(n) || document.getElementById(n + '-dialog')), name);
            assert(exists, `${pathname}: ${value} has no target`);
            continue;
          }
          let url = new URL(value, base + pathname);
          if (url.origin === 'https://offerfilter.org') url = new URL(url.pathname + url.search + url.hash, base);
          if (url.origin !== base) { assert(/^https:|^mailto:/.test(url.href), `${pathname}: ${value}`); continue; }
          if (kind === 'a' && url.hash) {
            const target = url.pathname;
            checkedUrls.set(url.pathname + url.hash, {target, hash: url.hash});
          }
          const key = url.pathname + url.search;
          if (!checkedUrls.has(key)) checkedUrls.set(key, await get(base, key));
          assert.equal(checkedUrls.get(key), 200, `${pathname}: ${value} → ${checkedUrls.get(key)}`);
        }
        assert.deepEqual(errors, [], `${pathname} at ${width}px errors`);
        await page.close();
      }
      await ctx.close();
    }
    // Hash links to other pages point at real targets (#help, #feedback, #this-website ...).
    const ctxHash = await context({viewport: {width: 1366, height: 860}});
    const hashPage = await ctxHash.newPage();
    for (const [key, entry] of checkedUrls) {
      if (typeof entry !== 'object') continue;
      await hashPage.goto(base + entry.target, {waitUntil: 'domcontentloaded'});
      const name = entry.hash.slice(1);
      const exists = await hashPage.evaluate(n => !!(document.getElementById(n) || document.getElementById(n + '-dialog')), name);
      assert(exists, `link ${key} has no target`);
    }
    await ctxHash.close();
    // CSS url()s, the sitemap and robots.txt resolve too; GitHub Pages' 404 page answers missing paths.
    for (const sheet of ['style.css', 'doc.css']) {
      const css = fs.readFileSync(path.join(root, sheet), 'utf8');
      for (const [, ref] of css.matchAll(/url\(([^)]+)\)/g)) {
        assert.equal(await get(base, '/' + ref.replace(/["']/g, '').split('?')[0]), 200, `${sheet}: ${ref}`);
      }
    }
    const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
    const listed = [...sitemap.matchAll(/<loc>https:\/\/offerfilter\.org([^<]*)<\/loc>/g)].map(m => m[1]);
    assert.deepEqual(listed, ['/', '/install/', '/changelog/', '/privacy/', '/terms/', '/license/']);
    for (const loc of listed) assert.equal(await get(base, loc), 200, 'sitemap ' + loc);
    assert.match(fs.readFileSync(path.join(root, 'robots.txt'), 'utf8'), /Sitemap: https:\/\/offerfilter\.org\/sitemap\.xml/);
    assert.equal(await get(base, '/no-such-page/'), 404);
    // The dialogs by day and by night (the sky set as the sky button would leave it); Help also at the narrow widths
    // the earlier help test covered.
    const DIALOGS = ['help', 'feedback', 'about', 'tip'];
    for (const [width, names] of [[320, ['help']], [WIDTHS[0], DIALOGS], [400, ['help']], [520, ['help']], [WIDTHS[1], DIALOGS]]) {
      for (const sky of ['DAY', 'NIGHT']) {
        const ctx = await context({viewport: {width, height: 760}});
        await ctx.addInitScript(mode => { try { localStorage.setItem('offerfilter.theme', mode); } catch (e) {} }, sky);
        const page = await ctx.newPage();
        const errors = watch(page);
        for (const name of names) {
          await page.goto(base + '/#' + name, {waitUntil: 'networkidle'});
          assert(await page.locator(`#${name}-dialog`).evaluate(d => d.open), name + ' opens');
          assert.equal(await page.evaluate(() => document.body.classList.contains('night')), sky === 'NIGHT', `#${name} at ${width}px: ${sky}`);
          assert.deepEqual(await page.evaluate(smallText), [], `#${name} at ${width}px (${sky}) has text under 11px`);
          const fit = await page.locator(`#${name}-dialog`).evaluate(d => ({scroll: d.scrollWidth, client: d.clientWidth, right: d.getBoundingClientRect().right, page: document.documentElement.scrollWidth}));
          assert(fit.scroll <= fit.client && fit.right <= width && fit.page <= width, `#${name} at ${width}px (${sky}) overflows: ${JSON.stringify(fit)}`);
        }
        assert.deepEqual(errors, [], `dialogs at ${width}px (${sky}) errors`);
        await ctx.close();
      }
    }
    pass('pages', `${PAGES.length} pages at ${WIDTHS.join(' and ')} px and the 4 dialogs at those widths (Help also at 320, 400 and 520 px), by day and night: no overflow, no text under 11px, no console errors, ${checkedUrls.size} local URLs resolve`);

    // 2. One cache-buster for every local asset reference.
    const tokens = new Set();
    for (const file of ['index.html', 'install/index.html', 'privacy/index.html', 'terms/index.html', 'license/index.html', '404.html', 'style.css', 'doc.css', 'install/install.js']) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      for (const [, ref, token] of text.matchAll(/(?:href|src|srcset|url\(|data-[\w-]+)=?["(]?([^"')\s]+\.(?:css|js|png|jpg|webp|avif|svg|woff2|mp4|webm|m4a|vtt))(?:\?v=([\w.-]+))?/g)) {
        if (/^https?:/.test(ref)) continue;
        assert(token, `${file}: ${ref} has no ?v= cache-buster`);
        tokens.add(token);
      }
    }
    // The scripts that load the film, its app views, the renderer and the scenery's worker carry the same version.
    for (const file of ['page.js', 'player.js', 'scene.js']) {
      const versions = [...fs.readFileSync(path.join(root, file), 'utf8').matchAll(/'\?v=([\w.-]+)'/g)].map(m => m[1]);
      assert(versions.length, `${file} names no ?v= version`);
      versions.forEach(token => tokens.add(token));
    }
    assert.equal(tokens.size, 1, 'cache-busters differ: ' + [...tokens].join(', '));
    pass('cache-busters', [...tokens][0]);

    // 3. Payload: a phone fetches one poster (AVIF), the 560 px emblem once, WOFF2 fonts only, never the 818 KB master,
    // and no video or soundtrack before Play (the muted loop is drawn live, on the page's own clock).
    for (const width of WIDTHS) {
      const ctx = await context({viewport: {width, height: 860}});
      const page = await ctx.newPage();
      const fetched = [];
      page.on('request', request => fetched.push(new URL(request.url()).pathname));
      await page.goto(base + '/', {waitUntil: 'networkidle'});
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForLoadState('networkidle');
      const count = re => fetched.filter(p => re.test(p)).length;
      assert.equal(count(/film-poster/), 1, `posters at ${width}px: ${fetched.filter(p => /poster/.test(p))}`);
      assert.equal(count(width <= 600 ? /film-poster-square\.avif$/ : /film-poster-wide\.avif$/), 1);
      assert.equal(count(/jesus-loves-you-emblem-560\.png$/), 1, 'emblem fetched once');
      assert.equal(count(/jesus-loves-you-emblem\.png$/), 0, 'emblem master not fetched');
      assert.equal(count(/\.ttf$/), 0, 'no TTF fonts');
      assert(count(/baloo2-latin\.woff2$/) === 1 && count(/atkinson-hyperlegible-latin\.woff2$/) === 1, 'WOFF2 fonts once each');
      assert.equal(count(/\.mp4$/), 0, 'film not fetched before play');
      assert.equal(count(/film-soundtrack/), 0, 'soundtrack not fetched before play');
      await ctx.close();
    }
    pass('payload', 'one AVIF poster per layout, one emblem image, WOFF2 fonts, no video or soundtrack until Play');

    // 4. The download: labelled from release.json, and a plain link that works without JavaScript.
    {
      const ctx = await context({viewport: {width: 360, height: 800}});
      const page = await ctx.newPage();
      await page.goto(base + '/install/', {waitUntil: 'networkidle'});
      const button = page.locator('#download-apk');
      const label = `Download Offer Filter ${release.versionName} · ${releaseSize}`;
      await page.waitForFunction(text => document.getElementById('download-apk').textContent.includes(text), label);
      assert.equal((await button.textContent()).replace('↓', '').trim(), label);
      assert.equal(await button.getAttribute('href'), DOWNLOAD, 'the counted link, never replaced by the direct one');
      assert.equal(release.apkUrl, APK);
      assert.equal(await page.locator('#download-sha').textContent(), release.sha256);
      assert.match(await page.locator('#download-meta').textContent(), new RegExp('Version ' + release.versionName.replace(/\./g, '\\.')));
      // At 360 px the version and size sit on their own line, whole, under "Download Offer Filter".
      const lines = await page.evaluate(() => {
        const [name, version] = document.querySelectorAll('#download-apk .download-text > span');
        const a = name.getBoundingClientRect(), b = version.getBoundingClientRect();
        return {nameBottom: a.bottom, versionTop: b.top, versionLines: Math.round(b.height / parseFloat(getComputedStyle(version).lineHeight))};
      });
      assert(lines.versionTop >= lines.nameBottom - 1, 'version on its own line: ' + JSON.stringify(lines));
      assert.equal(lines.versionLines, 1, 'version and size kept on one line: ' + JSON.stringify(lines));
      // While the published app is older than the guide's beta, the note sits right under the download facts.
      const upcoming = Number(await page.locator('#whats-new').getAttribute('data-version-code'));
      assert.equal(await page.locator('#beta-pending').isVisible(), release.versionCode < upcoming, 'pending-release note');
      assert.equal(await page.evaluate(() => document.getElementById('download-meta').nextElementSibling.id), 'beta-pending');
      if (release.versionCode < upcoming) {
        const note = await page.locator('#beta-pending').textContent();
        const upcomingName = await page.locator('#whats-new').getAttribute('data-version-name');
        assert(note.includes(release.versionName) && note.includes('New in ' + upcomingName), 'pending note: ' + note);
        const gap = await page.evaluate(() => document.getElementById('beta-pending').getBoundingClientRect().top - document.getElementById('download-apk').getBoundingClientRect().bottom);
        assert(gap < 200, 'pending note close to the button: ' + gap);
      }
      await ctx.close();
      // iPhone: no APK button (it can't be installed there), a way to send the page to an Android phone instead.
      const iphone = await context({viewport: {width: 390, height: 844}, userAgent: IPHONE_UA, isMobile: true, hasTouch: true});
      await iphone.grantPermissions(['clipboard-read', 'clipboard-write'], {origin: base});
      const ios = await iphone.newPage();
      await ios.addInitScript(() => { Object.defineProperty(navigator, 'share', {value: undefined}); });
      await ios.goto(base + '/install/', {waitUntil: 'networkidle'});
      assert(await ios.locator('#platform-note').isVisible(), 'iPhone note');
      assert.match(await ios.locator('#platform-note').textContent(), /isn’t available for iPhone or iPad/);
      assert(!(await ios.locator('#download-apk').isVisible()) && !(await ios.locator('#download-meta').isVisible()), 'no APK button on iPhone');
      await ios.click('#share-link');
      await ios.waitForFunction(() => document.getElementById('share-link').textContent === 'Link copied');
      assert.equal(await ios.evaluate(() => navigator.clipboard.readText()), 'https://offerfilter.org/install/');
      await iphone.close();
      const noJs = await context({viewport: {width: 360, height: 800}, javaScriptEnabled: false});
      const plain = await noJs.newPage();
      await plain.goto(base + '/', {waitUntil: 'load'});
      await plain.click('#download-open');
      await plain.waitForURL(base + '/install/');
      assert.equal(await plain.locator('#download-apk').getAttribute('href'), DOWNLOAD);
      assert.match(await plain.locator('#download-apk').textContent(), /Download Offer Filter/);
      await noJs.close();
      pass('download', `"${label}" → ${DOWNLOAD} (counted, then ${APK}), version on its own line; pending note under it; works without JavaScript; iPhone gets a link to share instead`);
    }

    // 5. Install steps, visible risk text, legal pages and the links to them.
    {
      const ctx = await context({viewport: {width: 360, height: 800}});
      const page = await ctx.newPage();
      await page.goto(base + '/install/', {waitUntil: 'networkidle'});
      const text = await page.locator('main').innerText();
      // Risk statements first: none of these may ever be dropped.
      for (const phrase of ['It’s a beta.', 'It can misread an offer, decline one you wanted', 'Check your Dasher history',
        'Declines can lower your acceptance rate.', 'best effort, not a promise', 'your rate rises only when you accept offers',
        'Nothing here guarantees a rate or any earnings', 'It’s independent.', 'DoorDash’s terms ban automated tools that read or collect data from its apps',
        'and Offer Filter is one',
        'DoorDash could limit or deactivate your account', 'It needs two Android permissions',
        'Accessibility, to read Dasher’s screen and tap Decline', 'notification access, to see Dasher’s offer alerts',
        'Peek, on by default', 'uses more battery', 'never wakes or unlocks', 'Set it up while parked.',
        'Don’t handle your phone while driving', 'File might be harmful', 'Download anyway', 'Play Protect', 'Scan app',
        'If Play Protect says the app is harmful', 'stop there', 'Never turn Play Protect off', 'Auto Blocker',
        'Settings → Security and privacy → Auto Blocker', 'Turning it off lowers that protection for every app',
        'I understand and accept', 'Auto-accept stays off unless you turn it on separately', 'acceptance rate', 'DoorDash',
        'driving', 'Autopilot can only stop declining', 'never auto-accepted']) {
        assert(text.includes(phrase), 'install page lacks the risk statement: ' + phrase);
      }
      // The guide: install, setup's own steps (0.6.26: screen reading, Android's block, background offers, alerts, the
      // map, the minimums), three minimums, Autopilot's question, driving layouts, Peek, the screen held during a dash,
      // paused, feedback, updates.
      for (const phrase of ['Allow from this source', 'Restricted setting', 'Allow restricted settings', 'App info',
        'App was denied access', 'Controlled by Restricted Setting', 'Settings → Accessibility → Installed apps',
        'New in 0.6.26', 'one step at a time', 'Turn on screen reading', 'Open Accessibility', 'Installed apps',
        'Downloaded apps', 'Open App info', 'Try the switch again', 'Now turn on screen reading',
        'Turn on background offers', 'Open notification access', 'Stuck? Send feedback', 'Restart screen reading',
        'Reconnect background offers', 'Map where offers pay best', 'Allow location', 'approximate location',
        'filtering doesn’t need it', 'Start with typical minimums', 'Start auto-decline', 'Set my own',
        '$2.00 per stop ($4.00 for a single order)', 'Offer Filter background offers', 'Allow alerts',
        'Allow Offer Filter to send you notifications?', 'Allow updates', 'Update ready · Allow updates',
        'Nothing asks for this until an update is ready', 'Update ready · Install now',
        'Already on 0.4.72?', 'Update ready: installs after your dash', 'install it over the old app',
        'may stop the install right here', 'open OfferFilter.apk again (step 2)', 'Tap Updates to try again',
        'isn’t tried again by itself', 'may remind you once, with a notification', 'pay per stop',
        'the pickup included', 'pay per mile', 'pay per hour', 'max stops', 'Your rules are simpler now', 'Autopilot',
        'What matters more?', 'The first time you turn auto-decline on with the mascot', 'Pay first',
        'push for better pay, no acceptance-rate goal', 'Suggested and preselected', 'Protect my acceptance rate',
        '70% or more (a top tier)', '50% or more (a tier)', 'Long-press the Auto chip', 'from 10% to 150%',
        'check the Dasher app for your current requirements', 'Earn per Offer', 'Earn by Time', 'Dasher full screen',
        'Google Maps or Waze full screen', 'Peek', 'Tap the tab to come back to Offer Filter',
        // 0.6.34: the same tab on Offer Filter's home screen goes back to Dasher; one diagnostics switch.
        'The same tab, with Dasher’s icon', 'tap it to go back to Dasher', 'New in 0.6.34', 'One switch for diagnostics',
        'touch and hold the tab', 'No more split screen', 'New in 0.6.33',
        'Back to map', 'Tap the mascot',
        // 0.6.35: paused, offers are read and scored with nothing tapped; Decline after 10 seconds.
        'still reads each offer on Dasher’s screen and shows its score beside the tab', 'outlined in red when it would decline',
        'turn off Offer Filter in Android’s Accessibility settings', 'New in 0.6.35', 'Scores while paused',
        'Decline after 10 seconds', 'a touch in that time keeps it yours',
        'Peek waits for Dasher’s offer', 'unlock within 40 seconds',
        'keeps your screen from timing out', 'the power button still turns the screen off', 'Peek pauses while your phone is locked',
        'Send anonymous feedback', 'feedback form', 'Android 15', 'New in 0.5.0', 'Share anonymous diagnostics',
        'sends masked diagnostics after each dash and with feedback you send', 'It starts off',
        'The screens you’re most likely to see',
        'next 24 offers',
        // 0.6.27: offers are scored by Area by default; Strict is a pick in the radar's middle.
        'Area by default', 'Area, the default from 0.6.27', 'to choose Strict again',
        // 0.6.28: a +$ offer with "orders completed" under it, and Dasher's add-on card, are read.
        '+$ offers and add-on cards read', 'shows “orders completed” under it', 'is read as an add-on to your route',
        // 0.6.29: each offer you accept yourself sets Autopilot's working minimums, up or down; saved minimums stay yours.
        'New in 0.6.29', 'Your accepts set Autopilot’s minimums', 'Autopilot never changes your saved minimums',
        'Accepts set Autopilot’s minimums', 'sets each minimum it could read up or down', 'short trips you accept can teach new highs',
        // 0.6.30: a busy offer's total is its whole pay, the +$ included; a full-screen offer's own lines are kept.
        'Busy offers read at Dasher’s total', 'Dasher’s total is the whole pay, the +$ included',
        'keep a full-screen offer’s own lines']) {
        assert(text.includes(phrase), 'install page lacks: ' + phrase);
      }
      // Retired in 0.5.0: per-minute and per-item rules, and the setup labels the homepage checklist replaced (Settings'
      // "Updates can't install" became the homepage's Allow updates step).
      for (const stale of ['items on shopping orders', 'items for shopping orders', 'Every screen your phone may show',
        'anonymous diagnostics is optional', 'pay per minute', 'pay per item', 'Updates can’t install', 'Screen reading is off',
        'Background offers are off', 'Alerts are blocked', 'combined area score', 'Keep the learning you choose',
        'updates will wait until it’s off again',
        // Retired in 0.6.21: Autopilot no longer grows your minimums.
        'Your minimums grow', 'Let my minimums grow', 'at most 10% at a time',
        // Retired in 0.6.26: the homepage's setup lines and their Fix, for setup's own page; minimum pay became pay per
        // stop in 0.6.12, and the goal chooser's tiers became opt-in in 0.6.18.
        'N more to set up', 'Turn on Offer Filter in Accessibility', 'Allow notification access',
        'Turn Offer Filter off and on in Accessibility', 'Reconnect notification access', 'within ten minutes',
        'Tap to start with typical minimums', 'Use these', '$4.00 per offer', 'no per-item or per-stop minimum',
        'Keep a top tier', 'Keep a tier', 'minimum pay',
        // Retired in 0.6.27: Strict is no longer the default.
        'Strict, the default',
        // Retired in 0.6.29: an accept sets Autopilot's working minimums instead of holding its bar at the accept's score.
        'Autopilot is the buffer', 'at least at its score',
        // Retired in 0.6.30: a +$ amount beside Dasher's total is part of it, never added to it.
        'pay plus the +$',
        // Retired in 0.6.33: split screen, the divider's moves and its hint.
        'Maps and Dasher in split screen', 'for planning while parked', 'drag the divider toward Offer Filter',
        // Retired in 0.6.34: the separate diagnostics choices, and the header's Open Dasher for the tab.
        'Attach masked diagnostics', 'Share anonymous diagnostics after each dash', 'Both start off', 'Open Dasher',
        // Retired in 0.6.35: a pause reading nothing of Dasher's screen, and its slim tab.
        'Paused means Offer Filter isn’t reading Dasher at all', 'resume from Offer Filter’s home screen',
        'the tab shrinks to a slim bar that takes no touches']) {
        assert(!text.includes(stale), 'install page still says: ' + stale);
      }
      assert(!/exact setup steps/.test(await page.locator('meta[property="og:description"]').getAttribute('content')), 'og:description overclaims');
      // "Before you install" names the two permissions and Peek before anyone installs.
      const before = await page.locator('#before-title + ul').innerText();
      assert(/Accessibility/.test(before) && /notification access/.test(before) && /Peek, on by default/.test(before), 'Before you install: permissions and Peek');
      const steps = await page.locator('ol.steps > li').count();
      assert(steps >= 17, 'install steps: ' + steps);
      // Numbering continues across the guide's sections (each list's start follows the previous list).
      const starts = await page.evaluate(() => [...document.querySelectorAll('ol.steps')].map(ol => [ol.start, ol.children.length]));
      starts.reduce((next, [start, length]) => { assert.equal(start, next, 'step numbering'); return start + length; }, 1);
      const risk = await page.locator('#before-title + ul li').first().evaluate(li => ({size: parseFloat(getComputedStyle(li).fontSize), opacity: getComputedStyle(li).opacity}));
      assert(risk.size >= 15 && risk.opacity === '1', 'risk text size ' + JSON.stringify(risk));
      for (const link of ['../terms/', '../privacy/', '../license/']) assert(await page.locator(`a[href="${link}"]`).count(), 'install page links ' + link);
      for (const [pathname, phrases] of [
        ['/terms/', ['terms of use', 'Acceptance-rate risk', 'No warranty']],
        ['/privacy/', ['This website', 'GitHub Pages', 'No cookies, no analytics', 'Supabase', 'Cloudflare', '90 days', 'Claude', 'ChatGPT/Codex', 'Cash App', 'Contact.', CONTACT]],
        ['/license/', ['MIT License', 'Permission is hereby granted', 'Dillxn/dasher-offer-filter']],
      ]) {
        await page.goto(base + pathname, {waitUntil: 'networkidle'});
        const body = await page.locator('main').innerText();
        for (const phrase of phrases) assert(body.toLowerCase().includes(phrase.toLowerCase()), `${pathname} lacks ${phrase}`);
        assert.equal(await page.locator('h1').count(), 1, pathname + ' h1');
      }
      await page.goto(base + '/', {waitUntil: 'networkidle'});
      for (const link of ['privacy/', 'terms/', 'license/']) {
        assert(await page.locator(`footer a[href="${link}"]`).count(), 'footer links ' + link);
        assert(await page.locator(`#help-dialog a[href="${link}"]`).count(), 'help links ' + link);
      }
      assert.equal(await page.locator('footer a[href="https://github.com/Dillxn/dasher-offer-filter"]').textContent(), 'Source code (MIT)');
      assert(await page.locator('#about-dialog a[href="https://github.com/Dillxn/dasher-offer-filter"]').count(), 'About source link');
      assert(await page.locator('#about-dialog a[href="https://github.com/Dillxn/offer-filter-site"]').count(), 'About website source');
      const copy = await page.evaluate(() => document.body.textContent);
      assert(!/GitHub account/i.test(copy), 'no GitHub-account copy');
      assert(copy.includes('No account needed'), 'No account needed');
      // The home page doesn't read release.json, so it says which version it describes: the 0.5.0 beta's three
      // minimums, Autopilot's question, the homepage setup steps, the driving layouts, Peek and paused.
      const about = await page.locator('#about-dialog').textContent();
      for (const phrase of ['Set three minimums', 'pay per mile', 'pay per hour', 'the most stops you’ll take',
        'New in 0.6', 'Autopilot', 'acceptance-rate goal', 'always yours to decide']) {
        assert(about.includes(phrase), 'About lacks: ' + phrase);
      }
      const help = await page.locator('#help-dialog').textContent();
      for (const phrase of ['Android 15+ · public beta', 'acceptance-rate and account risks', 'I understand and accept',
        'Restricted setting', 'App was denied access', 'Allow restricted settings', 'Follow setup, one step at a time',
        'Turn on screen reading', 'Turn on background offers', 'Allow alerts', 'Allow updates',
        'Start with typical minimums', 'Start auto-decline', 'Set my own', 'set three minimums', 'pay per stop',
        'pay per mile', 'pay per hour', 'max stops', 'What matters more?', 'Pay first (suggested)',
        'protect your acceptance rate', '70% or more (a top tier)', '50% or more (a tier)', 'Long-press',
        'Earn per Offer', 'Earn by Time',
        'Dasher full screen and Offer Filter’s tab', 'Google Maps or Waze full screen with Peek',
        'Tap the tab to come back to Offer Filter', 'the same tab there goes back to Dasher', 'Peek waits for Dasher',
        'unlock within 40 seconds', 'never woken or unlocked', 'the power button still turns it off',
        'In Offer Filter, tap the mascot on its home screen', 'still shows each offer’s score but taps nothing',
        'To stop it reading Dasher', 'turn off Auto-accept',
        'A beta, not a guarantee of reliability', 'best effort, not a promise', 'Never handle your phone while driving',
        'view and control your screen']) {
        assert(help.toLowerCase().includes(phrase.toLowerCase()), 'Help lacks: ' + phrase);
      }
      // Retired in 0.6.26: the homepage's setup lines and their Fix; minimum pay (0.6.12) and the tiers first (0.6.18).
      for (const stale of ['with Fix', 'Turn on Offer Filter in Accessibility', 'Allow notification access',
        'keep a top tier', 'acceptance rate 70% or more, suggested', 'minimum pay', 'Open Dasher',
        // Retired in 0.6.35: a pause no longer stops the reading.
        'doesn’t read Dasher at all']) {
        assert(!help.includes(stale), 'Help still says: ' + stale);
      }
      assert(!/items on shopping orders|items for shopping orders|pay per item|pay per minute|Updates can’t install|From 0\.5\.0:/.test(copy),
        'home page still has retired wording');
      // The home page says it's independent, in the footer, readable size.
      const independent = page.locator('footer .independent');
      assert.equal((await independent.textContent()).trim(), 'Offer Filter is independent and isn’t affiliated with DoorDash.');
      assert.equal(await independent.evaluate(el => getComputedStyle(el).fontSize), '13px');
      // One private address, for privacy, deletion and security only, on the Help dialog and every reading page.
      assert(await page.locator(`#help-dialog a[href="mailto:${CONTACT}"]`).count(), 'Help names the private contact');
      for (const pathname of ['/install/', '/privacy/', '/terms/', '/license/', '/404.html']) {
        await page.goto(base + pathname, {waitUntil: 'domcontentloaded'});
        assert.equal(await page.locator(`.site-footer .contact a[href="mailto:${CONTACT}"]`).count(), 1, pathname + ' footer contact');
        const mail = await page.evaluate(() => [...document.querySelectorAll('a[href^="mailto:"]')].map(a => a.getAttribute('href')));
        assert(mail.every(href => href === 'mailto:' + CONTACT), pathname + ' mail links: ' + mail);
      }
      await ctx.close();
      pass('content', `${steps} install steps, risk text at ${risk.size}px, terms/privacy/license present and linked; the guide (setup's own steps, three minimums, Autopilot's question, driving layouts, Peek, paused, updates) marked; independence line and private contact on every page`);
    }

    // 6. Feedback: each response maps to an honest message; text is kept on failure; nothing real is sent.
    {
      const ctx = await context({viewport: {width: 360, height: 800}});
      const page = await ctx.newPage();
      const errors = watch(page);
      await page.clock.install();
      let mode = 'none';
      const sent = [];
      const cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS'};
      await page.route(FEEDBACK, route => {
        const request = route.request();
        if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers: cors});
        sent.push(JSON.parse(request.postData()));
        if (mode === 'created') return route.fulfill({status: 201, headers: cors, contentType: 'application/json', body: '{"ok":true,"reference":"abcd1234"}'});
        if (mode === 'rate') return route.fulfill({status: 429, headers: cors, contentType: 'application/json', body: '{"ok":false,"error":"rate_limited"}'});
        if (mode === 'invalid') return route.fulfill({status: 400, headers: cors, contentType: 'application/json', body: '{"ok":false,"error":"invalid_feedback"}'});
        if (mode === 'large') return route.fulfill({status: 413, headers: cors, contentType: 'application/json', body: '{"ok":false,"error":"too_large"}'});
        if (mode === 'server') return route.fulfill({status: 502, headers: cors, contentType: 'application/json', body: '{"ok":false,"error":"temporarily_unavailable"}'});
        if (mode === 'network') return route.abort('internetdisconnected');
        if (mode === 'hang') return undefined; // never answers
        return route.abort('failed');
      });
      await page.goto(base + '/#feedback', {waitUntil: 'networkidle'});
      assert(await page.locator('#feedback-dialog').evaluate(d => d.open), '#feedback opens the form');
      const field = page.locator('#feedback-message'), status = page.locator('#feedback-status');
      const send = async () => { await page.click('#feedback-submit'); };
      const expectStatus = async text => { await page.waitForFunction(t => document.getElementById('feedback-status').textContent === t, text, {timeout: 5000}); };

      await field.fill('   \n\t  ');
      await send();
      await expectStatus('Please type a message first.');
      assert.equal(await field.getAttribute('aria-invalid'), 'true');
      assert.equal(sent.length, 0, 'whitespace is not sent');

      await field.fill('abc');
      assert.equal(await page.locator('#feedback-count').textContent(), '3 / 4,000');
      assert.equal(await field.getAttribute('aria-invalid'), null, 'typing clears the error');
      await field.fill('x'.repeat(3900));
      assert.equal(await page.locator('#feedback-count').textContent(), '3,900 / 4,000');
      assert(await page.locator('#feedback-count.near-limit').count(), 'counter warns near the limit');
      assert.equal(await field.getAttribute('maxlength'), '4000');

      const message = '  The pass chime played twice.  ';
      const cases = [
        ['rate', 'Too many messages from this connection. Your message is still here; try again in about 10 minutes.'],
        ['invalid', 'That message couldn’t be accepted. Shorten it and try again; your text is still here.'],
        ['large', 'That message couldn’t be accepted. Shorten it and try again; your text is still here.'],
        ['server', 'The feedback service isn’t available right now. Your message is still here; please try again later.'],
        ['network', 'Couldn’t reach the feedback service. Your message is still here; check your connection and try again.'],
      ];
      for (const [name, expected] of cases) {
        mode = name;
        await field.fill(message);
        await send();
        await expectStatus(expected);
        assert.equal(await field.inputValue(), message, name + ': message kept');
        assert.equal(await page.locator('#feedback-submit').isDisabled(), false, name + ': button usable again');
      }
      mode = 'hang';
      await send();
      await expectStatus('Sending…');
      assert(await page.locator('#feedback-submit').isDisabled(), 'button disabled while sending');
      await page.clock.runFor(15100);
      await expectStatus('No answer after 15 seconds. Your message is still here; try again when your signal is better.');
      assert.equal(await field.inputValue(), message, 'timeout: message kept');
      await ctx.setOffline(true);
      const before = sent.length;
      await send();
      await expectStatus('You’re offline. Your message is still here; send it when you have signal.');
      assert.equal(sent.length, before, 'offline: nothing attempted');
      await ctx.setOffline(false);
      mode = 'created';
      await page.selectOption('#feedback-category', 'bug');
      await send();
      await expectStatus('Sent · reference abcd1234. Thank you.');
      assert.equal(await field.inputValue(), '', 'sent: field cleared');
      assert.equal(await page.locator('#feedback-count').textContent(), '0 / 4,000');
      assert.deepEqual(sent[sent.length - 1], {kind: 'feedback', category: 'bug', message: message.trim(), appVersion: 'web', diagnosticsConsented: false});
      // The optional email: a bad one is pointed out and nothing goes; a good one is the message's last line.
      const reply = page.locator('#feedback-reply');
      await field.fill('Hello');
      await reply.fill('not an email');
      const unsent = sent.length;
      await send();
      await expectStatus('Check your email address, or leave it empty.');
      assert.equal(sent.length, unsent, 'bad email: nothing attempted');
      await reply.fill('dasher@example.com');
      await send();
      await expectStatus('Sent · reference abcd1234. Thank you.');
      assert.equal(sent[sent.length - 1].message, 'Hello\n\nReply to: dasher@example.com');
      assert.equal(await reply.inputValue(), '', 'sent: email cleared');
      const disclosure = await page.locator('#feedback-dialog').innerText();
      assert(disclosure.includes('AI assistants such as Anthropic’s Claude or OpenAI’s ChatGPT/Codex'), 'AI-review disclosure');
      assert(disclosure.includes('No account needed') && !/GitHub/.test(disclosure), 'accountless copy');
      // Choosing Privacy points to the private address ; other types restore the hint.
      const hint = page.locator('#feedback-hint');
      await page.selectOption('#feedback-category', 'privacy');
      assert(await page.locator(`#feedback-hint a[href="mailto:${CONTACT}"]`).count(), 'privacy hint names the contact');
      await page.selectOption('#feedback-category', 'general');
      assert.equal(await hint.textContent(), 'Your phone model and Android version help.');
      assert.deepEqual(errors.filter(e => !/net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|Failed to load resource/.test(e)), [], 'feedback page errors');
      await ctx.close();
      pass('feedback', `whitespace, counter, 201/429/400/413/502/network/timeout/offline mapped; ${sent.length} faked sends`);
    }

    // 7. Dialogs: labelled, keyboard reachable, follow the address; Feedback from Help returns to Help; Back closes.
    {
      const ctx = await context({viewport: {width: 1366, height: 860}});
      const page = await ctx.newPage();
      const errors = watch(page);
      await page.goto(base + '/', {waitUntil: 'networkidle'});
      const isOpen = id => page.locator('#' + id).evaluate(d => d.open);
      for (const id of ['tip-dialog', 'about-dialog', 'help-dialog', 'feedback-dialog']) {
        const label = await page.locator('#' + id).evaluate(d => document.getElementById(d.getAttribute('aria-labelledby'))?.textContent.trim());
        assert(label, id + ' is labelled');
      }
      for (const [opener, id] of [['#tip-open', 'tip-dialog'], ['#about-open', 'about-dialog']]) {
        await page.click(opener);
        assert(await isOpen(id), id + ' opens');
        assert.equal(await page.evaluate(() => location.hash), '#' + id.replace('-dialog', ''));
        await page.click(`#${id} [data-close]`);
        await page.waitForFunction(i => !document.getElementById(i).open && location.hash === '', id);
      }
      // Keyboard: Tab to Help, Enter opens it, Escape closes it and focus returns.
      await page.evaluate(() => document.getElementById('feedback-open').focus());
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'help-open', 'Help is reachable by Tab');
      await page.keyboard.press('Enter');
      assert(await isOpen('help-dialog'), 'Enter opens Help');
      assert.equal(await page.evaluate(() => location.hash), '#help');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => location.hash === '' && !document.getElementById('help-dialog').open);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'help-open', 'focus returns to Help');
      // Feedback from Help returns to Help.
      await page.click('#help-open');
      await page.click('#help-feedback-open');
      assert(await isOpen('feedback-dialog') && !(await isOpen('help-dialog')), 'Feedback replaces Help');
      assert.equal(await page.evaluate(() => location.hash), '#feedback');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('help-dialog').open);
      assert.equal(await page.evaluate(() => location.hash), '#help');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'help-feedback-open', 'focus back on Send feedback');
      await page.click('#help-dialog [data-close]');
      await page.waitForFunction(() => !document.querySelector('dialog[open]') && location.hash === '');
      // Back from #help closes it.
      await page.click('#help-open');
      assert(await isOpen('help-dialog'));
      await page.goBack();
      await page.waitForFunction(() => !document.getElementById('help-dialog').open);
      assert.equal(new URL(page.url()).hash, '');
      // A deep link opens its dialog; closing it stays on the page. The film's muted loop, due while the dialog is open
      // (every reading page links to /#help and /#feedback), waits for it and begins once it closes. (From about:blank,
      // so the page loads afresh, as it does from another page: from / the browser would only change the hash.)
      await page.goto('about:blank');
      await page.goto(base + '/#help', {waitUntil: 'networkidle'});
      assert(await isOpen('help-dialog'), '#help deep link');
      const settled = (test, timeout) => page.waitForFunction(test, null, {timeout}).then(() => true, () => false);
      assert(await settled(() => window.offerFilm && offerFilm.quiet && offerFilm.paused, 30000), 'the muted loop comes due behind the dialog, and waits');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('help-dialog').open && location.hash === '');
      assert.equal(await page.evaluate(() => location.href), base + '/');
      assert(await settled(() => offerFilm.quiet && !offerFilm.paused, 10000), 'the muted loop begins once the dialog closes');
      // The film's player: its controls stay off the poster (and its "Not affiliated with DoorDash" line) and off the
      // muted loop, come up when the film plays with sound, with a Captions button, and leave again at its end, where
      // the closing frame shows that line. Without JavaScript the <noscript> video keeps its own controls.
      assert.match(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), /<noscript><video controls /, 'controls without JavaScript');
      const controls = page.locator('#film-controls');
      assert(await controls.isHidden(), 'no player controls over the poster or the muted loop');
      await page.click('#film-play');
      await page.waitForFunction(() => !document.getElementById('film-controls').hidden && window.offerFilm && !offerFilm.paused && !offerFilm.quiet, null, {timeout: 20000});
      const captions = page.getByRole('button', {name: 'Captions', exact: true});
      assert.equal(await captions.count(), 1, 'the player has one Captions button');
      const pressed = await captions.getAttribute('aria-pressed');
      await captions.click();
      assert.notEqual(await captions.getAttribute('aria-pressed'), pressed, 'captions toggle');
      // The end offers a replay, which takes the focus the controls had, and the controls leave; then the muted loop
      // comes back. (Played from 20.3 s, as in tools/test-site.cjs: started at the very end, the film can finish before
      // its soundtrack's own "play" event arrives, and that late event starts it over.)
      await page.click('[data-act=toggle]');
      await page.evaluate(() => { const seek = document.getElementById('film-seek'); seek.value = 20.3; seek.dispatchEvent(new Event('input')); });
      await page.click('[data-act=toggle]');
      await page.waitForFunction(() => !document.getElementById('film-play').hidden && window.offerFilm.ended, null, {timeout: 10000});
      assert.equal(await page.locator('#film-play').textContent(), '▶Replay film');
      assert(await controls.isHidden(), 'the controls leave at the end, off the closing frame\'s "Not affiliated with DoorDash" line');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'film-play', 'Replay takes the focus the controls had');
      await page.waitForFunction(() => window.offerFilm.quiet && !offerFilm.paused && document.getElementById('film-controls').hidden, null, {timeout: 10000});
      assert.deepEqual(errors, [], 'dialog errors');
      await ctx.close();
      // Without WebGL the page plays the composed MP4 instead, its own controls likewise off the poster until it plays
      // and gone again at its end; a click on the picture plays it. (Events and play() are stood in for: Playwright's
      // Chromium has no H.264.)
      const flat = await context({viewport: {width: 1366, height: 860}});
      await flat.addInitScript(() => { delete window.WebGLRenderingContext; });
      const fallback = await flat.newPage();
      const fallbackErrors = watch(fallback);
      await fallback.goto(base + '/', {waitUntil: 'networkidle'});
      const video = fallback.locator('#film-stage video');
      assert.equal(await video.evaluate(v => v.controls), false, 'MP4: no controls over the poster');
      await video.evaluate(v => { v.play = () => { window.__played = true; return Promise.resolve(); }; });
      await video.click();
      assert(await fallback.evaluate(() => window.__played), 'MP4: a click on the picture plays it');
      await video.evaluate(v => v.dispatchEvent(new Event('play')));
      assert.equal(await video.evaluate(v => v.controls), true, 'MP4: controls while it plays');
      await video.evaluate(v => v.dispatchEvent(new Event('ended')));
      assert.equal(await video.evaluate(v => v.controls), false, 'MP4: controls leave at its end');
      assert.deepEqual(fallbackErrors, [], 'MP4 fallback errors');
      await flat.close();
      // Where WebGL turns out to be missing only when Play is pressed, the MP4 takes over and plays; if the browser
      // refuses to start it without a fresh tap, the play button comes back for one.
      const late = await context({viewport: {width: 1366, height: 860}, reducedMotion: 'reduce'});
      await late.addInitScript(() => {
        const getContext = HTMLCanvasElement.prototype.getContext, play = HTMLMediaElement.prototype.play;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) { return /webgl/.test(type) ? null : getContext.call(this, type, ...rest); };
        HTMLMediaElement.prototype.play = function () { return this.tagName === 'VIDEO' ? Promise.reject(new DOMException('refused', 'NotAllowedError')) : play.call(this); };
      });
      const handover = await late.newPage();
      const handoverErrors = watch(handover);
      await handover.goto(base + '/', {waitUntil: 'networkidle'});
      await handover.click('#film-play');
      await handover.waitForFunction(() => !!document.querySelector('#film-stage video'), null, {timeout: 20000});
      await handover.waitForFunction(() => !document.getElementById('film-play').hidden, null, {timeout: 5000}).catch(() => {});
      assert(await handover.locator('#film-play').isVisible(), 'MP4 refused at the hand-over: the play button comes back');
      assert.deepEqual(handoverErrors, [], 'hand-over errors');
      await late.close();
      pass('dialogs', 'labelled; Tab/Enter/Escape; #help/#feedback addresses; Feedback→Help; Back closes; player controls only while the film plays with sound (gone at its end), Captions button, Replay at the end; the MP4 fallback\'s controls likewise');
    }

    // 8. Motion: reduced motion keeps the 3D scenery still and the film a picture (nothing of it loads); otherwise the
    // scenery rides and the film loops muted at most ~30 frames a second; Pause motion rests both. The scenery is drawn
    // on the page's thread here (as browsers without OffscreenCanvas draw it), so its frames can be counted.
    {
      // A frame of either clears its WebGL canvas once: the scenery's is #landscape, the film's 3D layer is off the page.
      const countFrames = () => {
        delete HTMLCanvasElement.prototype.transferControlToOffscreen;
        window.__frames = {scenery: 0, film: 0};
        const clear = WebGLRenderingContext.prototype.clear;
        WebGLRenderingContext.prototype.clear = function (mask) {
          if (this.canvas && this.canvas.id === 'landscape') window.__frames.scenery++;
          else if (this.canvas && !this.canvas.isConnected) window.__frames.film++;
          return clear.call(this, mask);
        };
      };
      const measure = async page => {
        const start = await page.evaluate(() => ({...window.__frames}));
        await page.waitForTimeout(2000);
        const end = await page.evaluate(() => ({...window.__frames}));
        return {scenery: end.scenery - start.scenery, film: end.film - start.film};
      };
      const sceneryDrawn = page => page.waitForFunction(() => document.body.classList.contains('sky-3d'), null, {timeout: 20000});
      const reduced = await context({viewport: {width: 1366, height: 860}, reducedMotion: 'reduce'});
      await reduced.addInitScript(countFrames);
      const still = await reduced.newPage();
      await still.goto(base + '/', {waitUntil: 'networkidle'});
      await sceneryDrawn(still);
      assert.equal(await still.locator('#motion-toggle').textContent(), 'Resume motion');
      assert.equal(await still.locator('#motion-toggle').getAttribute('aria-pressed'), 'true');
      assert(await still.evaluate(() => document.body.classList.contains('motion-paused')));
      assert.equal(await still.locator('.atmosphere i').first().evaluate(i => getComputedStyle(i).animationName), 'none');
      const stillFrames = await measure(still);
      assert.deepEqual(stillFrames, {scenery: 0, film: 0}, 'reduced motion: scenery and film still');
      const held = await still.evaluate(() => ({film: !!window.OfferFilm, paused: window.offerFilm.paused, button: document.querySelector('#film-play b').textContent}));
      assert(!held.film && held.paused && held.button === 'Play film', 'reduced motion: the film stays a picture, nothing of it loaded ' + JSON.stringify(held));
      await reduced.close();
      const moving = await context({viewport: {width: 1366, height: 860}, reducedMotion: 'no-preference'});
      await moving.addInitScript(countFrames);
      const page = await moving.newPage();
      await page.goto(base + '/', {waitUntil: 'networkidle'});
      await sceneryDrawn(page);
      await page.waitForFunction(() => window.offerFilm && offerFilm.quiet && !offerFilm.paused, null, {timeout: 30000});
      const frames = await measure(page);
      assert(frames.scenery >= 4, `the scenery rides: ${frames.scenery} frames in 2 s`);
      assert(frames.film >= 1 && frames.film <= 66, `the muted loop at about 30 fps or less: ${frames.film} frames in 2 s`);
      await page.click('#motion-toggle');
      assert.deepEqual(await measure(page), {scenery: 0, film: 0}, 'Pause motion rests the scenery and the loop');
      await moving.close();
      pass('motion', `reduced motion: 0 scenery and 0 film frames, nothing of the film loaded; running: scenery ${frames.scenery} and muted loop ${frames.film} frames in 2 s (loop cap 66); Pause motion: 0`);
    }

    // 9. Dark mode: with the sky on System (the sky button cycles Day, Night, System and Auto, as the app's does), a dark
    // device gets the night sky from the first paint and the browser's bars follow; the reading pages switch palette
    // and keep readable contrast.
    {
      const dark = await context({viewport: {width: 360, height: 800}, colorScheme: 'dark'});
      await dark.addInitScript(() => { try { if (!localStorage.getItem('offerfilter.theme')) localStorage.setItem('offerfilter.theme', 'SYSTEM'); } catch (e) {} });
      const page = await dark.newPage();
      const errors = watch(page);
      await page.goto(base + '/', {waitUntil: 'networkidle'});
      assert(await page.evaluate(() => document.body.classList.contains('night')), 'System sky on a dark device: night');
      assert.match(await page.locator('#sky-toggle').getAttribute('aria-label'), /^Sky: System, night, follows this device\./);
      assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#102032');
      const shot = await page.screenshot({clip: {x: 0, y: 0, width: 8, height: 8}});
      const skyTop = await page.evaluate(async png => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + png;
        await image.decode();
        const canvas = Object.assign(document.createElement('canvas'), {width: 8, height: 8}), g = canvas.getContext('2d');
        g.drawImage(image, 0, 0);
        return [...g.getImageData(4, 4, 1, 1).data];
      }, shot.toString('base64'));
      assert(skyTop[0] < 60 && skyTop[1] < 70 && skyTop[2] < 90, 'night sky from the start: ' + skyTop);
      for (let taps = 0; taps < 3 && (await page.evaluate(() => document.getElementById('sky-toggle').dataset.mode)) !== 'DAY'; taps++) await page.click('#sky-toggle');
      assert(!(await page.evaluate(() => document.body.classList.contains('night'))), 'the sky button still switches to day');
      assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#efe9db', 'the browser\'s bars follow the sky');
      const contrast = {};
      for (const scheme of ['dark', 'light']) {
        await page.emulateMedia({colorScheme: scheme});
        await page.goto(base + '/install/', {waitUntil: 'networkidle'});
        contrast[scheme] = await page.evaluate(readingContrast);
        for (const [name, value] of Object.entries(contrast[scheme])) assert(value >= 4.5, `${scheme} ${name} contrast ${value}`);
        const filter = await page.locator('.signature img').evaluate(img => getComputedStyle(img).filter);
        assert.equal(filter !== 'none', scheme === 'dark', `${scheme}: signature ${filter}`);
      }
      assert.deepEqual(errors, [], 'dark mode errors');
      await dark.close();
      pass('dark mode', `System sky: night on a dark device, theme colour following; reading pages at least ${Math.min(...Object.values(contrast.dark))}:1 dark, ${Math.min(...Object.values(contrast.light))}:1 light`);
    }

    // Release gates: what must be true of the published texts before this site is deployed.
    {
      const ctx = await context({viewport: {width: 1366, height: 860}});
      const page = await ctx.newPage();
      const text = {};
      for (const pathname of ['/terms/', '/privacy/']) {
        await page.goto(base + pathname, {waitUntil: 'domcontentloaded'});
        text[pathname] = await page.locator('main').innerText();
        const notes = text[pathname].split('\n').filter(line => DRAFT_MARKERS.test(line));
        gate(`${pathname} carries no drafting notes`, notes.length === 0, notes.map(line => line.slice(0, 160)).join(' | '));
      }
      const appPrivacy = await page.evaluate(() => {
        const range = document.createRange();
        range.setStartBefore(document.querySelector('main').firstChild);
        range.setEndBefore(document.getElementById('this-website'));
        return range.toString();
      });
      gate(`the app's privacy text names ${CONTACT}, the site's private contact`, appPrivacy.includes(CONTACT),
        `PRIVACY.md in the app repository doesn't mention ${CONTACT}`);
      if (release.versionCode >= AUTOPILOT_VERSION_CODE) {
        for (const pathname of ['/terms/', '/privacy/']) {
          const stale = ['compensating', '0.4.73'].filter(word => text[pathname].includes(word));
          gate(`${pathname} describes Autopilot (release.json is ${release.versionName})`, text[pathname].includes('Autopilot'), 'no mention of Autopilot');
          gate(`${pathname} drops retired wording`, stale.length === 0, 'still says: ' + stale.join(', '));
        }
      } else {
        gate(`Autopilot wording in the terms and privacy (checked once release.json is 0.5.0 or later; it is ${release.versionName})`, true);
      }
      await ctx.close();
    }

    assert.deepEqual(escaped, [], 'requests left the local server');
    console.log(JSON.stringify({checkedAt: new Date().toISOString(), scope: 'Local Chromium against a local GitHub Pages-like server; not a phone or live-domain test', release: `${release.versionName} (${release.versionCode})`, passed: results, releaseGates: gates}, null, 2));
    if (gates.failed.length) {
      console.error(`\nNOT READY TO DEPLOY: every site check passed, but ${gates.failed.length} release gate(s) failed:\n` +
        gates.failed.map(failure => '  - ' + failure).join('\n'));
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
