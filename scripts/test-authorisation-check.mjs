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
 * Checks the authorisation check (src/main/xmds/authorisationCheck.ts). Run with:
 *
 *     node scripts/test-authorisation-check.mjs
 *
 * A standalone script, not a unit test in a framework. It exists because a display waiting for
 * authorisation gets no XMR key from the CMS, so until it registers again XMR rejects it as
 * "Invalid key" and Collect Now does nothing (#282). Without the check the next registration was
 * the next collection, up to five minutes later. Exits non-zero on failure.
 *
 * It builds the module under test with esbuild (already present via Vite) so the real source is
 * exercised rather than a copy of it, and drives it with a virtual clock.
 */
/* eslint-env es2020 */
import {build} from 'esbuild';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const outDir = mkdtempSync(join(tmpdir(), 'xibo-authorisationcheck-'));
const outFile = join(outDir, 'authorisationCheck.mjs');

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
  console.log(`\n${title}`);
}

// A virtual clock in place of setInterval / clearInterval, so minutes pass instantly.
let now = 0;
let nextId = 1;
const timers = new Map();
globalThis.setInterval = (fn, ms) => {
  const id = nextId++;
  timers.set(id, {fn, ms, due: now + ms});
  return id;
};
globalThis.clearInterval = (id) => timers.delete(id);
console.debug = () => {};

/**
 * Runs the timers due up to the given virtual time, in order.
 * @param {number} time
 */
function advanceTo(time) {
  for (;;) {
    let next = null;
    for (const [id, timer] of timers) {
      if (timer.due <= time && (next === null || timer.due < next.timer.due)) {
        next = {id, timer};
      }
    }
    if (next === null) break;
    now = next.timer.due;
    next.timer.due += next.timer.ms;
    next.timer.fn();
  }
  now = time;
}

/** Resets the virtual clock and its timers. */
function reset() {
  now = 0;
  timers.clear();
}

/**
 * The player's collection as Xmds.collectOnce() runs it, against a CMS that authorises the
 * display at authorisedAt.
 * @param {Function|null} AuthorisationCheck The class under test, or null for the player without it
 * @param {Object} options
 * @return {Object} When the player first had an XMR key (or null), its registrations, and
 *     whether the check is still running
 */
function simulate(AuthorisationCheck, {authorisedAt, collectIntervalMs = 300_000, until = 600_000}) {
  reset();
  let xmrKeyAt = null;
  const registrations = [];

  const collect = () => {
    // RegisterDisplay: WAITING (status 2) with no settings until authorised, then READY
    // (status 0) with xmrCmsKey.
    const status = now >= authorisedAt ? 0 : 2;
    registrations.push(now);
    if (status === 0 && xmrKeyAt === null) {
      xmrKeyAt = now;
    }
    authorisationCheck?.update(status);
  };
  const authorisationCheck = AuthorisationCheck ? new AuthorisationCheck(collect) : null;

  // Xmds.start(): the collection interval, then a collection straight away
  setInterval(collect, collectIntervalMs);
  collect();
  advanceTo(until);

  return {xmrKeyAt, registrations, isRunning: authorisationCheck?.isRunning ?? false};
}

try {
  await build({
    entryPoints: [fileURLToPath(new URL('../src/main/xmds/authorisationCheck.ts', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    outfile: outFile,
    logLevel: 'silent',
  });
  const {AuthorisationCheck, AUTHORISATION_CHECK_INTERVAL_MS} = await import(pathToFileURL(outFile).href);

  section('#282: authorised 10 seconds after registering, collection interval 5 minutes');
  {
    const before = simulate(null, {authorisedAt: 10_000});
    check('without the check the player gets its XMR key at the next collection',
      before.xmrKeyAt, 300_000);

    const after = simulate(AuthorisationCheck, {authorisedAt: 10_000});
    check('with the check the player gets its XMR key within a minute', after.xmrKeyAt, 60_000);
    check('the check stops once the display is authorised', after.isRunning, false);
    check('after that the player registers only at its collections',
      after.registrations, [0, 60_000, 300_000, 600_000]);
  }

  section('Waiting for longer');
  {
    const result = simulate(AuthorisationCheck, {authorisedAt: 150_000});
    check('checks every minute until authorised', result.registrations.slice(0, 4),
      [0, 60_000, 120_000, 180_000]);
    check('gets its XMR key at the first check after authorisation', result.xmrKeyAt, 180_000);
    check('then stops', result.isRunning, false);

    const never = simulate(AuthorisationCheck, {authorisedAt: Infinity, until: 300_000});
    check('keeps checking while never authorised', never.registrations,
      [0, 60_000, 120_000, 180_000, 240_000, 300_000, 300_000]);
    check('still running', never.isRunning, true);
  }

  section('Already authorised');
  {
    const result = simulate(AuthorisationCheck, {authorisedAt: 0});
    check('never starts the check', result.isRunning, false);
    check('registers only at its collections', result.registrations, [0, 300_000, 600_000]);
  }

  section('AuthorisationCheck');
  {
    reset();
    let calls = 0;
    const authorisationCheck = new AuthorisationCheck(() => calls++);
    check('interval is one minute', AUTHORISATION_CHECK_INTERVAL_MS, 60_000);
    authorisationCheck.update(1); // ADDED
    authorisationCheck.update(2); // WAITING
    check('one timer however many waiting replies', timers.size, 1);
    advanceTo(120_000);
    check('runs once a minute', calls, 2);
    authorisationCheck.update(0);
    check('authorised stops the timer', [authorisationCheck.isRunning, timers.size], [false, 0]);
    advanceTo(300_000);
    check('no more checks after authorisation', calls, 2);
    authorisationCheck.update(2);
    check('starts again if the display is de-authorised', authorisationCheck.isRunning, true);
    authorisationCheck.stop();
    check('stop clears the timer', timers.size, 0);
  }
} finally {
  rmSync(outDir, {recursive: true, force: true});
}

console.log('');
if (failures.length > 0) {
  console.log(failures.join('\n'));
  console.log(`\n${failures.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`All ${passed} checks passed`);
