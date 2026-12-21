/*
 * Copyright (c) 2026 Xibo Signage Ltd
 *
 * Xibo - Digital Signage - https://xibosignage.com
 *
 * This file is part of Xibo.
 *
 * Xibo is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * any later version.
 *
 * Xibo is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with Xibo.  If not, see <http://www.gnu.org/licenses/>.
 */
/**
 * Checks SSP prefetch (src/main/common/sspPrefetch.ts), the SSP creative cache
 * (src/main/common/sspCreatives.ts), the download limits in src/main/common/fileManager.ts and
 * the creative lookup in src/main/common/ssp.ts. Run with:
 *
 *     node scripts/test-ssp-prefetch.mjs
 *
 * A standalone script, not a unit test in a framework. It builds the modules under test with
 * esbuild (already present via Vite) so the real source is exercised, drives prefetch with a
 * virtual clock and a fake fetcher, and runs the cache against a temporary folder and downloads
 * against a local HTTP server. Electron, SQLite and the player's config are stubbed out, since
 * fileManager.ts and ssp.ts reach them at import.
 * Exits non-zero on failure.
 */
/* eslint-env es2020 */
import {build} from 'esbuild';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';

const outDir = mkdtempSync(join(tmpdir(), 'xibo-ssp-prefetch-'));
const libraryDir = join(outDir, 'library');
mkdirSync(libraryDir);

let passed = 0;
const failures = [];

/**
 * Records a check, passed when actual and expected serialise the same.
 * @param {string} name
 * @param {*} actual
 * @param {*} expected
 */
function check(name, actual, expected) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed++;
  } else {
    failures.push(
      `  FAIL  ${name}\n          expected: ${JSON.stringify(expected)}\n          actual:   ${JSON.stringify(actual)}`,
    );
  }
}

/**
 * Prints a section heading.
 * @param {string} title
 */
function section(title) {
  process.stdout.write(title + '\n');
}

/**
 * Lets pending promise callbacks run.
 * @return {Promise<void>}
 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// The modules log as they go; keep the output to the results.
const quiet = () => undefined;
console.debug = quiet;
console.info = quiet;
console.warn = quiet;
console.error = quiet;
const log = console.log;
console.log = quiet;

// What https://test-exchange.xibo-adspace.com/test/prefetch returned on 14 Dec 2026, as sent.
const cdn = 'https:\\/\\/adspace-assets.fra1.cdn.digitaloceanspaces.com\\/';
const testExchangeResponse = '[' + [
  ['rtb\\/Signage-Ad-Landscape.jpg', 'landscape-1'],
  ['self-promotion\\/Landscape_Image.jpg', 'landscape-2'],
  ['rtb\\/Signage-Ad-Portrait.jpg', 'portrait-1'],
  ['self-promotion\\/Portrait_Image.jpg', 'portrait-2'],
].map(([path, id]) => `{"url":"${cdn}${path}","creativeId":"${id}"}`).join(',') + ']';

// Stand-ins for what fileManager.ts and ssp.ts reach at import: Electron, SQLite, the config.
const stubs = {
  electron: 'export const app = {};',
  cheerio: 'export {};',
  'dotenv/config': '',
  './fileStore': 'export class FileStore { getAll() { return []; } }',
  './state': 'export class State {}',
  '../config/config': `export class Config { getSetting() { return ${JSON.stringify(libraryDir)}; } }`,
  '../express': 'export const port = 9696;',
};
const stubPlugin = {
  name: 'stubs',
  setup(b) {
    const escape = (path) => path.replace(/[./]/g, (c) => '\\' + c);
    const filter = new RegExp('^(' + Object.keys(stubs).map(escape).join('|') + ')$');
    b.onResolve({filter}, (args) => ({path: args.path, namespace: 'stub'}));
    b.onLoad({filter: /.*/, namespace: 'stub'}, (args) => ({contents: stubs[args.path], loader: 'js'}));
  },
};

// A wrapper pointing at an InLine ad, for an ad spot that resolves straight away.
const vastWrapper = (tagUri) => `<VAST version="3.0"><Ad id="w1"><Wrapper>
  <VASTAdTagURI>${tagUri}</VASTAdTagURI>
</Wrapper></Ad></VAST>`;
const vastInline = `<VAST version="3.0"><Ad id="i1"><InLine>
  <AdTitle>Test ad</AdTitle>
  <Creatives><Creative id="creative-1"><Linear>
    <Duration>00:00:10</Duration>
    <MediaFiles><MediaFile type="video/mp4" width="1920" height="1080">https://cdn.test/creative.mp4</MediaFile></MediaFiles>
  </Linear></Creative></Creatives>
</InLine></Ad></VAST>`;
const vastRequests = [];

// A local server for the download limits and the VAST requests.
const server = createServer((req, res) => {
  if (req.url.startsWith('/vast')) {
    vastRequests.push(req.url);
  }
  if (req.url === '/vast-spot') {
    res.writeHead(200, {'Content-Type': 'text/xml'});
    res.end(vastWrapper(origin + '/vast-inline'));
  } else if (req.url === '/vast-inline') {
    res.writeHead(200, {'Content-Type': 'text/xml'});
    res.end(vastInline);
  } else if (req.url === '/small') {
    res.writeHead(200, {'Content-Length': 10});
    res.end('0123456789');
  } else if (req.url === '/big-length') {
    res.writeHead(200, {'Content-Length': 1000});
    res.end('x'.repeat(1000));
  } else if (req.url === '/big-chunked') {
    // No Content-Length, so only counting the bytes can stop it.
    res.writeHead(200);
    for (let i = 0; i < 10; i++) res.write('x'.repeat(100));
    res.end();
  } else if (req.url === '/slow') {
    // A byte every 50 ms, never ending: the 15 s idle timeout never fires.
    res.writeHead(200);
    const timer = setInterval(() => res.write('x'), 50);
    res.on('close', () => clearInterval(timer));
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

/**
 * The message a promise rejects with, or 'resolved'.
 * @param {Promise} promise
 * @return {Promise<string>}
 */
const rejection = (promise) => promise.then(() => 'resolved', (e) => e.message);

try {
  await build({
    entryPoints: {
      sspPrefetch: fileURLToPath(new URL('../src/main/common/sspPrefetch.ts', import.meta.url)),
      sspCreatives: fileURLToPath(new URL('../src/main/common/sspCreatives.ts', import.meta.url)),
      fileManager: fileURLToPath(new URL('../src/main/common/fileManager.ts', import.meta.url)),
      ssp: fileURLToPath(new URL('../src/main/common/ssp.ts', import.meta.url)),
      sspAd: fileURLToPath(new URL('../src/main/xmds/response/schedule/sspAd.ts', import.meta.url)),
    },
    bundle: true,
    // One copy of each module, so the cache's state is shared between the entry points.
    splitting: true,
    format: 'esm',
    platform: 'node',
    outdir: outDir,
    outExtension: {'.js': '.mjs'},
    // Bundled CommonJS packages (axios's dependencies) call require.
    banner: {js: 'import {createRequire as __createRequire} from "module"; const require = __createRequire(import.meta.url);'},
    plugins: [stubPlugin],
    logLevel: 'silent',
  });
  const load = (name) => import(pathToFileURL(join(outDir, name + '.mjs')).href);
  const prefetch = await load('sspPrefetch');
  const creatives = await load('sspCreatives');
  const {downloadToFile, purgeAll} = await load('fileManager');
  const {default: Ssp} = await load('ssp');
  const {SspAd} = await load('sspAd');
  const {parsePrefetchSpec, parsePrefetchResponse, SspPrefetch} = prefetch;
  const {creativeFileName, SspCreativeCache, setRequiredFilesDownloading} = creatives;

  section('Prefetch URL');
  {
    const base = 'https://test-exchange.xibo-adspace.com/test/prefetch';
    check('a plain URL lists creative URLs', parsePrefetchSpec(base),
      {url: base, urlProp: null, idProp: null, mimeProp: null});
    check('url||urlProp||idProp', parsePrefetchSpec(base + '||url||creativeId'),
      {url: base, urlProp: 'url', idProp: 'creativeId', mimeProp: null});
    check('a fourth part is the MIME type property, as in the Windows player',
      parsePrefetchSpec(base + '||url||creativeId||mimeType'),
      {url: base, urlProp: 'url', idProp: 'creativeId', mimeProp: 'mimeType'});
    check('the CreativeId property is optional', parsePrefetchSpec(base + '||url'),
      {url: base, urlProp: 'url', idProp: null, mimeProp: null});
    check('|| without a URL property is refused', parsePrefetchSpec(base + '||||id'), null);
    check('not a URL is refused', parsePrefetchSpec('not a url'), null);
    check('not http is refused', parsePrefetchSpec('file:///etc/passwd'), null);
    check('empty is refused', parsePrefetchSpec(''), null);
  }

  section('Prefetch response');
  {
    const objects = parsePrefetchSpec('https://x.test/p||url||creativeId');
    const plain = parsePrefetchSpec('https://x.test/p');

    check('the test exchange response gives four creatives with their IDs',
      parsePrefetchResponse(testExchangeResponse, objects).map((c) => c.creativeId),
      ['landscape-1', 'landscape-2', 'portrait-1', 'portrait-2']);
    check('and their URLs', parsePrefetchResponse(testExchangeResponse, objects)[0].url,
      'https://adspace-assets.fra1.cdn.digitaloceanspaces.com/rtb/Signage-Ad-Landscape.jpg');
    check('objects for a plain URL are skipped', parsePrefetchResponse(testExchangeResponse, plain), []);
    check('a list of URLs', parsePrefetchResponse('["https://c.test/a.jpg","https://c.test/b.mp4"]', plain),
      [{url: 'https://c.test/a.jpg', creativeId: null, mimeType: null},
        {url: 'https://c.test/b.mp4', creativeId: null, mimeType: null}]);
    check('an already parsed body is accepted', parsePrefetchResponse(['https://c.test/a.jpg'], plain).length, 1);
    check('not JSON gives nothing', parsePrefetchResponse('<html>oops</html>', plain), []);
    check('not an array gives nothing', parsePrefetchResponse('{"url":"https://c.test/a.jpg"}', objects), []);
    check('null gives nothing', parsePrefetchResponse('null', objects), []);
    check('entries missing the URL property, or not http, are skipped',
      parsePrefetchResponse([{creativeId: 1}, {url: 5}, {url: 'javascript:alert(1)'}, null, 'https://c.test/s.jpg',
        {url: 'https://c.test/ok.jpg'}], objects),
      [{url: 'https://c.test/ok.jpg', creativeId: null, mimeType: null}]);
    check('a number CreativeId is kept as text', parsePrefetchResponse([{url: 'https://c.test/a.jpg', creativeId: 42}],
      objects)[0].creativeId, '42');
    check('duplicates are taken once',
      parsePrefetchResponse([{url: 'https://c.test/a.jpg', creativeId: '1'}, {url: 'https://c.test/a.jpg', creativeId: '1'}],
        objects).length, 1);
    const withMime = parsePrefetchSpec('https://x.test/p||url||creativeId||mimeType');
    check('the MIME type is read when the fourth part names it',
      parsePrefetchResponse([{url: 'https://c.test/v', creativeId: 'v1', mimeType: 'video/mp4'},
        {url: 'https://c.test/i', creativeId: 'i1'}], withMime).map((c) => c.mimeType),
      ['video/mp4', null]);
    const huge = Array.from({length: 5000}, (_, i) => `https://c.test/${i}.jpg`);
    check('a huge list is cut to 100', parsePrefetchResponse(huge, plain).length, 100);
  }

  section('File names');
  {
    const url = 'https://cdn.test/path/Signage-Ad.jpg?sig=abc';
    check('CreativeId scheme', creativeFileName({fileScheme: 'creativeId', url, creativeId: 'landscape-1'}),
      'axe_landscape-1');
    check('a video/mp4 ad named by CreativeId gets .mp4, as in the Windows player',
      creativeFileName({fileScheme: 'creativeId', url: 'https://cdn.test/v/clip', creativeId: '123', mimeType: 'video/mp4'}),
      'axe_123.mp4');
    check('and video/webm gets .webm',
      creativeFileName({fileScheme: 'creativeId', url: 'https://cdn.test/v/clip', creativeId: '123', mimeType: 'video/webm'}),
      'axe_123.webm');
    check('an image ad is unchanged',
      creativeFileName({fileScheme: 'creativeId', url, creativeId: 'landscape-1', mimeType: 'image/jpeg'}),
      'axe_landscape-1');
    check('a video name that already has an extension keeps it',
      creativeFileName({fileScheme: 'fileName', url: 'https://cdn.test/v/clip.mp4', creativeId: '1', mimeType: 'video/mp4'}),
      'axe_clip.mp4');
    check('a video without a known MIME type is unchanged',
      creativeFileName({fileScheme: 'creativeId', url: 'https://cdn.test/v/clip.mp4', creativeId: '123'}), 'axe_123');
    check('fileName scheme uses the last part of the URL, without the query',
      creativeFileName({fileScheme: 'fileName', url, creativeId: '123'}), 'axe_Signage-Ad.jpg');
    check('no CreativeId falls back to the last part of the URL',
      creativeFileName({fileScheme: 'creativeId', url, creativeId: null}), 'axe_Signage-Ad.jpg');
    check('the parser\'s "none" counts as no CreativeId',
      creativeFileName({fileScheme: 'creativeId', url, creativeId: 'none'}), 'axe_Signage-Ad.jpg');
    check('a CreativeId cannot leave the library',
      creativeFileName({fileScheme: 'creativeId', url, creativeId: '../../etc/passwd'}), 'axe___.._etc_passwd');
    check('nothing to name it by', creativeFileName({fileScheme: 'fileName', url: 'https://cdn.test/'}), null);
  }

  section('Prefetch calls');
  {
    let now = 0;
    const calls = [];
    const received = [];
    const responses = {
      'https://a.test/p': '["https://c.test/a1.jpg"]',
      'https://b.test/p': '[{"url":"https://c.test/b1.jpg","id":"b1"}]',
    };
    const subject = new SspPrefetch(
      async (url) => {
        calls.push([url, now]);
        if (!(url in responses)) throw new Error('404');
        return responses[url];
      },
      (list, scheme) => received.push([list.map((c) => c.url), scheme]),
      () => now,
    );

    subject.add('https://a.test/p', 'creativeId');
    await flush();
    check('called when first received', calls, [['https://a.test/p', 0]]);
    check('its creatives and file scheme are handed on', received, [[['https://c.test/a1.jpg'], 'creativeId']]);

    for (let i = 0; i < 50; i++) {
      now += 60_000;
      subject.add('https://a.test/p', 'creativeId');
    }
    await flush();
    check('not called again for every ad that carries it', calls.length, 1);

    subject.add('https://b.test/p||url||id', 'fileName');
    await flush();
    check('a different URL is added alongside and called', [subject.urls.length, calls.length], [2, 2]);
    check('with its own scheme', received[1], [['https://c.test/b1.jpg'], 'fileName']);

    now = 23 * HOUR;
    subject.tick();
    await flush();
    check('not called again within 24 hours', calls.length, 2);

    now = DAY;
    subject.tick();
    await flush();
    check('called again 24 hours after it was first called', calls.slice(2).map((c) => c[0]), ['https://a.test/p']);

    now = DAY + 50 * 60_000 + 1;
    subject.add('https://b.test/p||url||id', 'fileName');
    subject.tick();
    await flush();
    check('each URL has its own 24 hours', calls.slice(3).map((c) => c[0]), ['https://b.test/p']);

    // Asleep for three days.
    now += 3 * DAY;
    subject.tick();
    subject.tick();
    await flush();
    check('after a long sleep each is called once, not once per day missed', calls.length, 6);

    // As in the Windows player, a URL is kept however long it is since an ad carried it.
    now += 10 * DAY;
    subject.tick();
    await flush();
    check('a URL no ad has carried for days is kept, and still called every 24 hours',
      [subject.urls.length, calls.length], [2, 8]);

    const before = calls.length;
    subject.add('not a url');
    await flush();
    check('an unusable URL is not held or called', [subject.urls.length, calls.length], [2, before]);

    for (let i = 0; i < 30; i++) {
      subject.add(`https://many.test/${i}`);
    }
    await flush();
    check('no more than 20 URLs are held', subject.urls.length, 20);
    check('the first added are dropped first', [subject.urls[0], subject.urls[19]],
      ['https://many.test/10', 'https://many.test/29']);
    check('each new one was called once', calls.length, before + 30);

    subject.clear();
    check('clear forgets them all', subject.urls.length, 0);
  }

  section('Creative cache');
  {
    let now = Date.UTC(2026, 11, 14);
    let free = 10 * 1024 ** 3;
    const total = 100 * 1024 ** 3;
    const downloads = [];
    const failUrls = new Set();

    const limitsSeen = [];
    const cache = new SspCreativeCache(() => libraryDir, async (url, tempPath, limits) => {
      downloads.push(url);
      limitsSeen.push(limits);
      if (failUrls.has(url)) {
        writeFileSync(tempPath, 'partial');
        throw new Error('connection reset');
      }
      writeFileSync(tempPath, 'creative from ' + url);
    }, {
      now: () => now,
      diskSpace: async () => ({free, total}),
      waitMs: 5,
    });

    check('queued', cache.enqueue('https://c.test/a.jpg', 'axe_a'), true);
    check('the same name is not queued twice', cache.enqueue('https://c.test/a.jpg', 'axe_a'), false);
    await cache.run();
    check('downloaded once', downloads, ['https://c.test/a.jpg']);
    check('saved under its name', existsSync(join(libraryDir, 'axe_a')), true);
    check('its last-used time is now', statSync(join(libraryDir, 'axe_a')).mtimeMs, now);
    check('one already on disk is not downloaded again', cache.enqueue('https://c.test/a.jpg', 'axe_a'), false);
    check('has says whether it is on disk', [cache.has('axe_a'), cache.has('axe_nope')], [true, false]);
    check('downloaded with a 500 MB cap and a 30 minute deadline', limitsSeen[0],
      {maxBytes: 500 * 1024 * 1024, timeoutMs: 30 * 60 * 1000});

    failUrls.add('https://c.test/bad.mp4');
    cache.enqueue('https://c.test/bad.mp4', 'axe_bad.mp4');
    await cache.run();
    check('a failed download leaves nothing behind',
      readdirSync(libraryDir).filter((n) => n.startsWith('axe_bad')), []);
    check('and can be queued again', cache.enqueue('https://c.test/bad.mp4', 'axe_bad.mp4'), true);
    await cache.run();
    failUrls.clear();

    setRequiredFilesDownloading(true);
    cache.enqueue('https://c.test/wait.jpg', 'axe_wait');
    await new Promise((resolve) => setTimeout(resolve, 30));
    check('waits while CMS files are downloading', existsSync(join(libraryDir, 'axe_wait')), false);
    setRequiredFilesDownloading(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await cache.run();
    check('then downloads', existsSync(join(libraryDir, 'axe_wait')), true);

    // Retention: a week after last use.
    writeFileSync(join(libraryDir, 'axe_old'), 'x');
    writeFileSync(join(libraryDir, 'notmine.jpg'), 'x');
    const eightDaysAgo = new Date(now - 8 * DAY);
    utimesSync(join(libraryDir, 'axe_old'), eightDaysAgo, eightDaysAgo);
    utimesSync(join(libraryDir, 'notmine.jpg'), eightDaysAgo, eightDaysAgo);
    utimesSync(join(libraryDir, 'axe_wait'), new Date(now - 6 * DAY), new Date(now - 6 * DAY));
    check('a creative not used for a week is deleted', cache.sweep(), ['axe_old']);
    check('other library files are left alone', existsSync(join(libraryDir, 'notmine.jpg')), true);
    cache.touch('axe_wait');
    now += 2 * DAY;
    check('using a creative restarts its week', cache.sweep(), []);

    // Partial downloads: one left by a crash goes after a week, one still downloading stays.
    writeFileSync(join(libraryDir, 'axe_crashed.1234.part'), 'x');
    writeFileSync(join(libraryDir, 'axe_downloading.5678.part'), 'x');
    utimesSync(join(libraryDir, 'axe_crashed.1234.part'), eightDaysAgo, eightDaysAgo);
    utimesSync(join(libraryDir, 'axe_downloading.5678.part'), new Date(now), new Date(now));
    check('an old partial download is deleted', cache.sweep(), ['axe_crashed.1234.part']);
    check('a fresh one is left alone', existsSync(join(libraryDir, 'axe_downloading.5678.part')), true);

    // Low space: least recently used first, until there is enough.
    writeFileSync(join(libraryDir, 'axe_l1'), 'x');
    writeFileSync(join(libraryDir, 'axe_l2'), 'x');
    utimesSync(join(libraryDir, 'axe_l1'), new Date(now - 3 * DAY), new Date(now - 3 * DAY));
    utimesSync(join(libraryDir, 'axe_l2'), new Date(now - 2 * DAY), new Date(now - 2 * DAY));
    const needed = Math.max(creatives.MIN_FREE_BYTES, total * creatives.MIN_FREE_RATIO);
    free = needed - 1;
    const spaceLow = new SspCreativeCache(() => libraryDir, async () => undefined, {
      now: () => now,
      diskSpace: async () => {
        // Each creative deleted frees a little; one is enough here.
        const left = readdirSync(libraryDir).filter((n) => n.startsWith('axe_')).length;
        return {free: left < before ? needed : free, total};
      },
    });
    const before = readdirSync(libraryDir).filter((n) => n.startsWith('axe_')).length;
    check('frees space when low', await spaceLow.freeSpace(), true);
    check('by deleting the least recently used creative first', existsSync(join(libraryDir, 'axe_l1')), false);
    check('and stops when there is enough', existsSync(join(libraryDir, 'axe_l2')), true);

    const full = new SspCreativeCache(() => libraryDir, async (url) => downloads.push(url), {
      now: () => now,
      diskSpace: async () => ({free: 0, total}),
    });
    const downloadsBefore = downloads.length;
    full.enqueue('https://c.test/nospace.jpg', 'axe_nospace');
    await full.run();
    check('does not download when space cannot be freed', downloads.length, downloadsBefore);
    check('having cleared every creative trying, but not a partial download',
      readdirSync(libraryDir).filter((n) => n.startsWith('axe_')), ['axe_downloading.5678.part']);

    writeFileSync(join(libraryDir, 'axe_x'), 'x');
    await purgeAll();
    check('a purge all deletes every creative',
      readdirSync(libraryDir).filter((n) => n.startsWith('axe_')), []);
    check('and nothing else', existsSync(join(libraryDir, 'notmine.jpg')), true);
  }

  section('Download limits');
  {
    const temp = join(outDir, 'download.part');
    check('no limits: as before', (await downloadToFile(origin + '/big-chunked', temp)).size, 1000);
    check('within the limits',
      (await downloadToFile(origin + '/small', temp, {maxBytes: 100, timeoutMs: 5000})).size, 10);
    check('Content-Length over the cap is refused up front',
      await rejection(downloadToFile(origin + '/big-length', temp, {maxBytes: 100})),
      'File is 1000 bytes, more than the 100 allowed');
    check('without Content-Length it stops once past the cap',
      await rejection(downloadToFile(origin + '/big-chunked', temp, {maxBytes: 100})),
      'File is more than the 100 bytes allowed');
    const started = Date.now();
    check('a download still going at the deadline is stopped',
      await rejection(downloadToFile(origin + '/slow', temp, {timeoutMs: 300})),
      'Download did not finish within 300 ms');
    check('at the deadline, not later', Date.now() - started < 5000, true);
    rmSync(temp, {force: true});

    // Through the cache, with a small cap: nothing is saved and the partial file is removed.
    const capped = new SspCreativeCache(() => libraryDir,
      (url, tempPath, limits) => downloadToFile(url, tempPath, {...limits, maxBytes: 100}), {
        diskSpace: async () => ({free: 100 * 1024 ** 3, total: 100 * 1024 ** 3}),
      });
    capped.enqueue(origin + '/big-chunked', 'axe_toobig');
    await capped.run();
    check('a creative over the cap is not saved and leaves no partial file',
      readdirSync(libraryDir).filter((n) => n.startsWith('axe_toobig')), []);
  }

  section('Creative lookup at play time');
  {
    const ssp = new Ssp({getSetting: () => libraryDir});
    ssp.creatives = new SspCreativeCache(() => libraryDir, async (url, tempPath) => {
      writeFileSync(tempPath, 'creative from ' + url);
    }, {diskSpace: async () => ({free: 100 * 1024 ** 3, total: 100 * 1024 ** 3})});

    const ad = (props) => Object.assign(new SspAd(), {isWrapperResolved: true}, props);

    // Ad A has no CreativeId, so it is saved under its URL's file name.
    const adA = ad({url: 'https://cdn-a.test/1/video.mp4', creativeId: ''});
    ssp.cacheCreative(adA);
    await ssp.creatives.run();
    check('ad A is saved as axe_video.mp4', existsSync(join(libraryDir, 'axe_video.mp4')), true);
    check('and plays from disk', ssp.playableUrl(adA), 'http://localhost:9696/files/axe_video.mp4');

    // Ad B has a CreativeId and a URL with the same file name. It must not get ad A's creative.
    const adB = ad({url: 'https://cdn-b.test/2/video.mp4', creativeId: 'adB'});
    check('ad B does not play ad A\'s axe_video.mp4, it streams', ssp.playableUrl(adB),
      'https://cdn-b.test/2/video.mp4');
    await ssp.creatives.run();
    check('while its own creative downloads as axe_adB', existsSync(join(libraryDir, 'axe_adB')), true);
    check('which it plays next time', ssp.playableUrl(adB), 'http://localhost:9696/files/axe_adB');

    // A video prefetched with a MIME type is saved under the name the ad looks for when it plays.
    const spec = parsePrefetchSpec('https://x.test/p||url||creativeId||mimeType');
    ssp.prefetchCreatives(parsePrefetchResponse(
      [{url: 'https://cdn.test/v/landscape?sig=abc', creativeId: 'landscape-1', mimeType: 'video/mp4'}], spec),
    'creativeId');
    await ssp.creatives.run();
    check('a prefetched video/mp4 is saved as axe_landscape-1.mp4',
      existsSync(join(libraryDir, 'axe_landscape-1.mp4')), true);
    const video = ad({url: 'https://cdn.test/v/landscape?sig=abc', creativeId: 'landscape-1', type: 'video/mp4'});
    const videoUrl = ssp.playableUrl(video);
    check('and the video ad plays that file', videoUrl, 'http://localhost:9696/files/axe_landscape-1.mp4');
    // XLR's getFileExt (Generators.ts) takes what follows the last dot of the uri, and VideoMedia
    // only plays mp4, webm or wmv.
    check('so the layout renderer accepts its extension', videoUrl.split('.').pop(), 'mp4');

    const image = ad({url: 'https://cdn.test/i/banner', creativeId: 'banner-1', type: 'image/jpeg'});
    ssp.cacheCreative(image);
    await ssp.creatives.run();
    check('an image ad is saved and played without an extension', ssp.playableUrl(image),
      'http://localhost:9696/files/axe_banner-1');

    // Turning SSP off still clears creatives not used for a week.
    const old = new Date(Date.now() - 8 * DAY);
    utimesSync(join(libraryDir, 'axe_video.mp4'), old, old);
    await ssp.configure(false, '', null);
    check('with SSP off, creatives not used for a week are cleared on register',
      [existsSync(join(libraryDir, 'axe_video.mp4')), existsSync(join(libraryDir, 'axe_adB'))], [false, true]);
  }

  // electron-player#288: the immediate re-request used wrapperAdTagUri, which was never set.
  section('A wrapper resolved straight away');
  {
    const ssp = new Ssp({getSetting: () => libraryDir, state: {width: 1920, height: 1080}});
    const spot = Object.assign(new SspAd(), {url: origin + '/vast-spot'});
    vastRequests.length = 0;

    const ads = await ssp.request(spot.url, spot);

    check('requests the wrapper\'s VASTAdTagURI, not an empty URL', vastRequests, ['/vast-spot', '/vast-inline']);
    check('keeps the VASTAdTagURI', spot.wrapperAdTagUri, origin + '/vast-inline');
    check('returns the resolved ad once', ads.length, 1);
    check('resolved to the creative', ads[0]?.url, 'https://cdn.test/creative.mp4');
  }
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(outDir, {recursive: true, force: true});
}

console.log = log;
console.log('');
if (failures.length > 0) {
  console.log(failures.join('\n'));
  console.log(`\n${failures.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`All ${passed} checks passed`);
