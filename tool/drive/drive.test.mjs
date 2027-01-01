import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DriveError, bootedDevice, dartString, isGlyph, matching, parseArgs, parseDump,
  resolveUri, run, splitCommands, toWs, uriFromLog,
} from './drive.mjs';

const script = fileURLToPath(new URL('./drive.mjs', import.meta.url));

test('commands are split at each lone comma and empty ones are dropped', () => {
  assert.deepEqual(splitCommands(['dump', ',', 'tap', 'Sign in', '2', ',', ',', 'back']),
    [['dump'], ['tap', 'Sign in', '2'], ['back']]);
  assert.deepEqual(splitCommands(['type', 'a,b']), [['type', 'a,b']]);
  assert.deepEqual(splitCommands([]), []);
});

test('--log and --uri come before the commands and win over the environment', () => {
  const a = parseArgs(['--log', '/tmp/x.log', 'dump'], { DRIVE_LOG: '/tmp/env.log', DRIVE_URI: 'ws://h/ws' });
  assert.equal(a.log, '/tmp/x.log');
  assert.equal(a.uri, null, 'an address left in the environment must not beat a log that was typed');
  assert.equal(parseArgs(['--uri', 'ws://typed/ws', 'dump'], { DRIVE_URI: 'ws://h/ws' }).uri, 'ws://typed/ws');
  assert.equal(parseArgs(['dump'], { DRIVE_URI: 'ws://h/ws' }).uri, 'ws://h/ws');
  assert.deepEqual(a.commands, [['dump']]);
  assert.throws(() => parseArgs(['--uri']), DriveError);
});

test('the address is the last one a run log announced, as a websocket', () => {
  const log = [
    'Launching tool/main_dev.dart on iPhone SE in debug mode...',
    'A Dart VM Service on iPhone SE is available at: http://127.0.0.1:50123/first=/',
    'Performing hot restart...',
    'A Dart VM Service on iPhone SE is available at: http://127.0.0.1:50999/second=/',
    'The Flutter DevTools debugger and profiler is available at: http://127.0.0.1:9101?uri=http://127.0.0.1:50999/second=/',
  ].join('\n');
  assert.equal(uriFromLog(log), 'ws://127.0.0.1:50999/second=/ws');
  assert.equal(uriFromLog('Xcode build done.\n'), null);
});

test('an address with no auth code, or already a websocket, is left usable', () => {
  assert.equal(toWs('http://127.0.0.1:50123/'), 'ws://127.0.0.1:50123/ws');
  assert.equal(toWs('http://127.0.0.1:50123'), 'ws://127.0.0.1:50123/ws');
  assert.equal(toWs('ws://127.0.0.1:50123/abc=/ws'), 'ws://127.0.0.1:50123/abc=/ws');
});

test('a missing log, an unreadable one and one with no address each say so plainly', () => {
  assert.throws(() => resolveUri({ uri: null, log: null }), /no app to talk to/);
  assert.throws(() => resolveUri({ uri: null, log: '/nope' }, () => { throw new Error('ENOENT'); }), /cannot read the run log \/nope/);
  assert.throws(() => resolveUri({ uri: null, log: '/x' }, () => 'Running pod install...'), /no VM service address/);
  assert.equal(resolveUri({ uri: 'http://h:1/', log: '/x' }), 'ws://h:1/ws');
});

test('a dump becomes points and texts, without icon glyphs or broken lines', () => {
  const d = parseDump('120,340 Sign in\n10,20 \u{E5CD}\n200,400 EDIT[a b]*\nnonsense\n');
  assert.deepEqual(d, [{ x: 120, y: 340, t: 'Sign in' }, { x: 200, y: 400, t: 'EDIT[a b]*' }]);
  assert.equal(isGlyph('\u{E5CD}'), true);
  assert.equal(isGlyph('OK'), false);
});

test('the nth match is found, and a miss names the pattern and the count', () => {
  const items = [{ x: 1, y: 1, t: 'Save' }, { x: 2, y: 2, t: 'Save draft' }];
  assert.equal(matching(items, 'Save', 2).t, 'Save draft');
  assert.throws(() => matching(items, '^Delete$'), /NOT FOUND \/\^Delete\$\/ #1 \(0 on screen\)/);
  assert.throws(() => matching(items, 'Save', 3), /#3 \(2 on screen\)/);
  assert.throws(() => matching(items, '('), /not a regular expression/);
});

test('typed values cannot break out of the Dart string they are put in', () => {
  assert.equal(dartString("it's"), "'it\\'s'");
  assert.equal(dartString('a$b\\c'), "'a\\$b\\\\c'");
});

test('a run taps what it found, stops at the first step that cannot be done', async () => {
  const calls = [];
  const app = {
    evalIn: async () => '100,200 Sign in\n100,300 Help',
    ext: async (name, args) => { calls.push([name, args]); return { message: 'ok' }; },
  };
  const said = [];
  await assert.rejects(run([['tap', 'Help'], ['tap', 'Missing'], ['back']], app, (s) => said.push(s)), /NOT FOUND \/Missing\//);
  assert.deepEqual(calls, [['tapAt', { x: '100', y: '300' }]]);
  assert.deepEqual(said, ['tapped "Help" @100,300']);
  await assert.rejects(run([['fly']], app, () => {}), /unknown command fly/);
});

test('a widget is tapped by its key at the centre the app reports', async () => {
  const calls = [];
  const app = {
    evalIn: async (lib, expr) => (expr.includes("'save_button'") ? '55,66' : 'none'),
    ext: async (name, args) => { calls.push([name, args]); return {}; },
  };
  await run([['key', 'save_button']], app, () => {});
  assert.deepEqual(calls, [['tapAt', { x: '55', y: '66' }]]);
  await assert.rejects(run([['key', 'absent']], app, () => {}), /NOT FOUND key absent/);
  const under = { evalIn: async () => 'hidden', ext: async (name) => { calls.push([name]); return {}; } };
  await assert.rejects(run([['key', 'save_button']], under, () => {}), /NOT FOUND key save_button: it is in the app but not where a tap reaches/);
  assert.equal(calls.length, 1, 'a key under another page is not tapped');
});

test('a step the app refuses stops the run', async () => {
  const said = [];
  const refuses = { evalIn: async () => '100,200 Delete account', ext: async () => ({ success: false, message: 'Cannot go back' }) };
  await assert.rejects(run([['back'], ['tap', 'Delete']], refuses, (s) => said.push(s)), /back: Cannot go back/);
  await assert.rejects(run([['type', 'hello'], ['tap', 'Delete']], refuses, (s) => said.push(s)), /type: the app refused/);
  assert.deepEqual(said, []);
  const bridge = { evalIn: async () => '', ext: async () => ({ success: false, error: { code: 'x', message: 'No field to type in' } }) };
  await assert.rejects(run([['type', 'hello']], bridge, () => {}), /type: the app refused: No field to type in/);
});

test('a count that is not a whole number of one or more is refused', async () => {
  const app = { evalIn: async () => '100,200 Delete', ext: async () => ({}) };
  await assert.rejects(run([['tap', 'Delete', '0']], app, () => {}), /tap needs a whole number/);
  await assert.rejects(run([['mtap', 'Delete']], app, () => {}), /mtap needs a whole number/);
});

test('texts is the dump as JSON', async () => {
  const said = [];
  await run([['texts', 'Help']], { evalIn: async () => '100,200 Sign in\n100,300 Help' }, (s) => said.push(s));
  assert.deepEqual(JSON.parse(said[0]), [{ x: 100, y: 300, t: 'Help' }]);
});

test('a picture is taken with the tap mark switched off first', async () => {
  const calls = [];
  const app = { ext: async (name) => { calls.push(name); return name === 'screenshot' ? { image: 'AAAA' } : {}; } };
  const file = `${process.env.TMPDIR || '/tmp'}/drive-test-shot.png`;
  await run([['shot', file]], app, () => {});
  assert.deepEqual(calls, ['disableIndicators', 'screenshot']);
  fs.rmSync(file, { force: true });
});

test('the simulator pictured is the one named or the only one booted', () => {
  const list = (n) => () => JSON.stringify({ devices: { 'iOS 26': Array.from({ length: n }, (_, i) => ({ udid: `U${i}`, state: 'Booted' })) } });
  assert.equal(bootedDevice('ABC', list(3)), 'ABC');
  assert.equal(bootedDevice(undefined, list(1)), 'U0');
  assert.throws(() => bootedDevice(undefined, list(2)), /2 simulators are booted/);
  assert.throws(() => bootedDevice(undefined, list(0)), /no simulator is booted/);
});

test('from the shell: no app is one plain line and exit 1, never a stack trace', () => {
  const env = { ...process.env, DRIVE_LOG: '', DRIVE_URI: '' };
  const none = spawnSync(process.execPath, [script, 'dump'], { env, encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stdout.trim(), /^no app to talk to/);
  assert.equal(none.stdout.trim().split('\n').length, 1);
  assert.equal(none.stderr, '');
  const dead = spawnSync(process.execPath, [script, '--uri', 'ws://127.0.0.1:9/ws', 'dump'], { env, encoding: 'utf8' });
  assert.equal(dead.status, 1);
  assert.match(dead.stdout.trim(), /^cannot connect to ws:\/\/127\.0\.0\.1:9\/ws/);
  assert.match(execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' }), /key <ValueKey>/);
});

test('see stops at the end of a list and takes a text near the bars there', async () => {
  const swipes = [];
  // The list does not move: the text stays at y 774, under the 760 line.
  const app = { evalIn: async (lib, expr) => (expr.includes('ScrollableState') ? 'no' : '200,300 Terms\n200,774 Licenses'), ext: async (name) => { swipes.push(name); return {}; } };
  const said = [];
  await run([['see', '^Licenses$']], app, (s) => said.push(s));
  assert.deepEqual(said, ['on screen: /^Licenses$/']);
  assert.equal(swipes.length, 1, 'one swipe to learn the list is at its end');
  swipes.length = 0;
  await assert.rejects(run([['see', '^Absent$']], app, () => {}), /NOT SEEN \/\^Absent\$\//);
  assert.equal(swipes.length, 1, 'a text that is not there stops at the end of the list, not after 14 swipes');
});

test('a swipe and a see wait until nothing is scrolling before the next dump', async () => {
  for (const first of [['swipe', '200', '600', '200', '300'], ['see', '^Below$']]) {
    const order = [];
    let asked = 0;
    let moved = false;
    const app = {
      evalIn: async (lib, expr) => {
        if (expr.includes('ScrollableState')) { asked += 1; order.push(asked < 3 ? 'moving' : 'still'); return asked < 3 ? 'yes' : 'no'; }
        order.push('dump');
        return moved ? '200,300 Below' : '200,300 Above';
      },
      ext: async () => { moved = true; order.push('swipe'); return {}; },
    };
    await run([first, ['dump']], app, () => {});
    const after = order.slice(order.indexOf('swipe') + 1);
    assert.deepEqual(after.slice(0, 4), ['moving', 'moving', 'still', 'dump'], first[0]);
  }
});

test('a page that never stops scrolling is said, and the run goes on', async () => {
  const said = [];
  const app = { evalIn: async (lib, expr) => (expr.includes('ScrollableState') ? 'yes' : '1,1 x'), ext: async () => ({}) };
  await run([['swipe', '1', '2', '3', '4']], app, (s) => said.push(s));
  assert.match(said[1], /still scrolling/);
});

test('the driver runs when it is started through a link', () => {
  const link = `${process.env.TMPDIR || '/tmp'}/drive-link-${process.pid}.mjs`;
  fs.rmSync(link, { force: true });
  fs.symlinkSync(fileURLToPath(new URL('./drive.mjs', import.meta.url)), link);
  try {
    const r = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8' });
    assert.match(r.stdout, /dump/);
  } finally { fs.rmSync(link, { force: true }); }
});
