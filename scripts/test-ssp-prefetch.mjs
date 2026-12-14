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
 * Checks SSP prefetch (src/main/common/sspPrefetch.ts) and the SSP creative cache
 * (src/main/common/sspCreatives.ts). Run with:
 *
 *     node scripts/test-ssp-prefetch.mjs
 *
 * A standalone script, not a unit test in a framework. It builds the modules under test with
 * esbuild (already present via Vite) so the real source is exercised, drives prefetch with a
 * virtual clock and a fake fetcher, and runs the cache against a temporary folder.
 * Exits non-zero on failure.
 */
/* eslint-env es2020 */
import {build} from 'esbuild';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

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

try {
  await build({
    entryPoints: {
      sspPrefetch: fileURLToPath(new URL('../src/main/common/sspPrefetch.ts', import.meta.url)),
      sspCreatives: fileURLToPath(new URL('../src/main/common/sspCreatives.ts', import.meta.url)),
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outdir: outDir,
    outExtension: {'.js': '.mjs'},
    logLevel: 'silent',
  });
  const prefetch = await import(pathToFileURL(join(outDir, 'sspPrefetch.mjs')).href);
  const creatives = await import(pathToFileURL(join(outDir, 'sspCreatives.mjs')).href);
  const {parsePrefetchSpec, parsePrefetchResponse, SspPrefetch} = prefetch;
  const {creativeFileName, candidateFileNames, SspCreativeCache, setRequiredFilesDownloading} = creatives;

  section('Prefetch URL');
  {
    const base = 'https://test-exchange.xibo-adspace.com/test/prefetch';
    check('a plain URL lists creative URLs', parsePrefetchSpec(base),
      {url: base, urlProp: null, idProp: null});
    check('url||urlProp||idProp', parsePrefetchSpec(base + '||url||creativeId'),
      {url: base, urlProp: 'url', idProp: 'creativeId'});
    check('a fourth part (the MIME type the Windows player reads) is accepted and ignored',
      parsePrefetchSpec(base + '||url||creativeId||mimeType'),
      {url: base, urlProp: 'url', idProp: 'creativeId'});
    check('the CreativeId property is optional', parsePrefetchSpec(base + '||url'),
      {url: base, urlProp: 'url', idProp: null});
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
      [{url: 'https://c.test/a.jpg', creativeId: null},
        {url: 'https://c.test/b.mp4', creativeId: null}]);
    check('an already parsed body is accepted', parsePrefetchResponse(['https://c.test/a.jpg'], plain).length, 1);
    check('not JSON gives nothing', parsePrefetchResponse('<html>oops</html>', plain), []);
    check('not an array gives nothing', parsePrefetchResponse('{"url":"https://c.test/a.jpg"}', objects), []);
    check('null gives nothing', parsePrefetchResponse('null', objects), []);
    check('entries missing the URL property, or not http, are skipped',
      parsePrefetchResponse([{creativeId: 1}, {url: 5}, {url: 'javascript:alert(1)'}, null, 'https://c.test/s.jpg',
        {url: 'https://c.test/ok.jpg'}], objects),
      [{url: 'https://c.test/ok.jpg', creativeId: null}]);
    check('a number CreativeId is kept as text', parsePrefetchResponse([{url: 'https://c.test/a.jpg', creativeId: 42}],
      objects)[0].creativeId, '42');
    check('duplicates are taken once',
      parsePrefetchResponse([{url: 'https://c.test/a.jpg', creativeId: '1'}, {url: 'https://c.test/a.jpg', creativeId: '1'}],
        objects).length, 1);
    const huge = Array.from({length: 5000}, (_, i) => `https://c.test/${i}.jpg`);
    check('a huge list is cut to 100', parsePrefetchResponse(huge, plain).length, 100);
  }

  section('File names');
  {
    const url = 'https://cdn.test/path/Signage-Ad.jpg?sig=abc';
    check('CreativeId scheme', creativeFileName({fileScheme: 'creativeId', url, creativeId: 'landscape-1'}),
      'axe_landscape-1');
    check('a video named by CreativeId gets no extension',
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
    check('an ad looks for its own name, then the file name',
      candidateFileNames({fileScheme: 'creativeId', url: 'https://cdn.test/v/clip.mp4', creativeId: '9'}),
      ['axe_9', 'axe_clip.mp4']);
    check('a fileName ad has one name',
      candidateFileNames({fileScheme: 'fileName', url: 'https://cdn.test/v/clip.mp4', creativeId: '9'}),
      ['axe_clip.mp4']);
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

    // Asleep for three days. Both are seen again just before, so neither is dropped.
    subject.add('https://a.test/p', 'creativeId');
    subject.add('https://b.test/p||url||id', 'fileName');
    now += 3 * DAY;
    subject.tick();
    subject.tick();
    await flush();
    check('after a long sleep each is called once, not once per day missed', calls.length, 6);

    // a is seen again, b is not.
    now += 3 * DAY;
    subject.add('https://a.test/p', 'creativeId');
    now += 4 * DAY + 1;
    subject.add('https://a.test/p', 'creativeId');
    subject.tick();
    check('a URL not seen for 7 days is dropped', subject.urls, ['https://a.test/p']);

    const before = calls.length;
    subject.add('not a url');
    await flush();
    check('an unusable URL is not held or called', [subject.urls.length, calls.length], [1, before]);

    for (let i = 0; i < 30; i++) {
      now += 1;
      subject.add(`https://many.test/${i}`);
    }
    await flush();
    check('no more than 20 URLs are held', subject.urls.length, 20);
    check('the least recently seen are dropped first', subject.urls.includes('https://a.test/p'), false);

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

    const cache = new SspCreativeCache(() => libraryDir, async (url, tempPath) => {
      downloads.push(url);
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
    check('find returns the first name on disk', cache.find(['axe_a.mp4', 'axe_a', 'axe_x']), 'axe_a');
    check('find returns null when none is', cache.find(['axe_nope']), null);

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
    check('having cleared every creative trying',
      readdirSync(libraryDir).filter((n) => n.startsWith('axe_')), []);
  }
} finally {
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
