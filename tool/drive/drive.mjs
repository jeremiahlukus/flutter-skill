#!/usr/bin/env node
// drive — walk a running Flutter debug app from the shell, through its VM service.
//
// The app must have the flutter_skill bridge registered (our apps do it in
// tool/main_dev.dart) and be started with its output kept:
//
//   flutter run -t tool/main_dev.dart --vm-service-port=50123 \
//     --disable-service-auth-codes > /tmp/run.log 2>&1 &
//   DRIVE_LOG=/tmp/run.log node drive.mjs dump , tap 'Sign in' , shot after.png
//
// The address comes from DRIVE_URI (ws://...), or the last "VM Service ... available
// at" line of the log named by --log or DRIVE_LOG. Commands are chained with a lone ",":
//
//   dump [regex]            visible, top-most texts with their centre: "x,y text"
//   texts [regex]           the same as JSON, for a program
//   tap <regex> [nth]       tap the nth (1-based) visible text matching the regex
//   key <ValueKey>          tap the widget whose key is that string
//   at <x> <y>              tap at a point
//   dtap <regex> [gapMs]    two taps back to back
//   mtap <regex> <n> [nth]  n taps sent in the same instant
//   ftap <regex|x y> [n]    n complete taps (down and up) inside one frame: the break test
//   multi <x> <y> <n>       n same-instant taps at a point
//   type <text>             set the focused field's text
//   submit                  the focused field's keyboard action (done, next, search)
//   back                    pop, like the system Back
//   swipe x1 y1 x2 y2 [ms]  drag
//   see <regex> / seeup <regex>   scroll down / up until the text is on screen
//   go <route> / push <route>     GoRouter.go / push (apps on go_router only)
//   shot <file.png>         the app's own picture of the screen, saved to the file
//   simshot <file.png> [device]   the simulator's picture, with the system's bars
//   wait <ms>               sleep
//   ext <name> k=v ...      any bridge extension, raw
//   eval <lib-uri-part> <expr>    a Dart expression in that library
//
// A step that cannot be done (text not found, no app) prints one line and the run
// stops there with exit 1; steps after it are not run.
//
// What is typed wins over the environment: --log alone drops a DRIVE_URI left from
// another app. A call the app does not answer in 30 seconds ends the run;
// DRIVE_TIMEOUT_MS changes that.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export class DriveError extends Error {}

/** Splits the command line into commands at each lone "," argument. */
export function splitCommands(argv) {
  const groups = [];
  let cur = [];
  for (const a of argv) {
    if (a === ',') { if (cur.length) groups.push(cur); cur = []; } else cur.push(a);
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/**
 * Takes --log <file> and --uri <ws> off the front; the rest are commands. What is typed
 * wins over the environment: --log alone drops a DRIVE_URI left over from another app.
 */
export function parseArgs(argv, env = {}) {
  const opts = { log: env.DRIVE_LOG || null, uri: env.DRIVE_URI || null };
  const rest = [...argv];
  const typed = new Set();
  while (rest.length && (rest[0] === '--log' || rest[0] === '--uri')) {
    const flag = rest.shift();
    const value = rest.shift();
    if (!value) throw new DriveError(`${flag} needs a value`);
    opts[flag.slice(2)] = value;
    typed.add(flag.slice(2));
  }
  if (typed.has('log') && !typed.has('uri')) opts.uri = null;
  return { ...opts, commands: splitCommands(rest) };
}

/** The websocket address of the last VM service a `flutter run` log announced. */
export function uriFromLog(text) {
  const all = [...text.matchAll(/(?:VM Service|Dart VM Service|Observatory)[^\n]*?(https?:\/\/[^\s/]+(?:\/[^\s/]+)*\/?)/g)];
  if (!all.length) return null;
  return toWs(all[all.length - 1][1]);
}

/** http://127.0.0.1:50123/abc=/ -> ws://127.0.0.1:50123/abc=/ws */
export function toWs(address) {
  if (/^wss?:\/\//.test(address)) return address;
  const base = address.replace(/^http/, 'ws').replace(/\/+$/, '');
  return base.endsWith('/ws') ? base : `${base}/ws`;
}

export function resolveUri({ uri, log }, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  if (uri) return toWs(uri);
  if (!log) throw new DriveError('no app to talk to: set DRIVE_LOG to the flutter run log, or DRIVE_URI to the VM service address');
  let text;
  try { text = readFile(log); } catch { throw new DriveError(`cannot read the run log ${log}`); }
  const found = uriFromLog(text);
  if (!found) throw new DriveError(`no VM service address in ${log} yet: is the app still starting, or did the build fail?`);
  return found;
}

/** Icon fonts draw private-use characters: not text anyone can read. */
export const isGlyph = (t) => /^[\u{E000}-\u{F8FF}\u{F0000}-\u{10FFFF}]+$/u.test(t);

/** "120,340 Sign in" lines -> [{x, y, t}] with icon glyphs left out. */
export function parseDump(s) {
  return s.split('\n').filter(Boolean).map((l) => {
    const sp = l.indexOf(' ');
    const [x, y] = l.slice(0, sp).split(',').map(Number);
    return { x, y, t: l.slice(sp + 1) };
  }).filter((o) => Number.isFinite(o.x) && Number.isFinite(o.y) && !isGlyph(o.t));
}

export function matching(items, re, nth = 1) {
  let rx;
  try { rx = new RegExp(re); } catch { throw new DriveError(`not a regular expression: ${re}`); }
  const hits = items.filter((o) => rx.test(o.t));
  if (hits.length < nth) throw new DriveError(`NOT FOUND /${re}/ #${nth} (${hits.length} on screen)`);
  return hits[nth - 1];
}

/** A Dart string literal for a value typed on the command line. */
export const dartString = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$').replace(/\n/g, '\\n')}'`;

const BRIDGE = 'flutter_skill/flutter_skill.dart';
// Switches, checkboxes, sliders and tooltips are told by the name of their class, not
// by `is`: an app on material_ui has its own Switch and Tooltip classes, which are not
// the ones this library imports. A class of the app's own with one of those names but
// no value or message is passed over, not an error. CupertinoSwitch counts as a switch:
// our apps use it.
const DUMP = `(() { final out = <String>[]; final b = WidgetsBinding.instance; final vid = b.platformDispatcher.views.first.viewId;
 void add(Element e, String t) { final ro = e.renderObject; if (ro is RenderBox && ro.attached && ro.hasSize) { final c = ro.localToGlobal(ro.size.center(Offset.zero)); final r = HitTestResult(); b.hitTestInView(r, c, vid); if (r.path.any((p) => p.target == ro)) out.add(c.dx.round().toString() + ',' + c.dy.round().toString() + ' ' + t.replaceAll('\\n', ' / ')); } }
 void visit(Element e) { final w = e.widget; if (w is Offstage && w.offstage) return;
  if (w is Text) { final t = w.data ?? w.textSpan?.toPlainText() ?? ''; if (t.trim().isNotEmpty) add(e, t); return; }
  if (w is EditableText) { add(e, 'EDIT[' + w.controller.text + ']' + (w.focusNode.hasFocus ? '*' : '')); return; }
  final kind = w.runtimeType.toString(); final dynamic dw = w;
  String? val() { try { return dw.value.toString(); } catch (_) { return null; } }
  String? tip() { try { return dw.message?.toString(); } catch (_) { return null; } }
  if ((w is Switch || kind == 'Switch' || kind == 'CupertinoSwitch') && val() != null) add(e, 'SWITCH[' + val()! + ']');
  if ((w is Checkbox || kind == 'Checkbox') && val() != null) add(e, 'CHECK[' + val()! + ']');
  if ((w is Slider || kind == 'Slider') && val() != null) add(e, 'SLIDER[' + val()! + ']');
  if ((w is Tooltip || kind == 'Tooltip') && tip() != null) add(e, 'TIP[' + tip()! + ']');
  e.visitChildren(visit); }
 visit(b.rootElement!); return out.join('\\n'); })()`;
// The last widget with the key that a tap at its centre would reach: a key is often
// mounted twice (a route under the one on top, a tab kept alive), and the first in the
// tree is the one nobody can see. 'hidden' when the key is there but nothing reaches it.
const KEY_CENTRE = (k) => `(() { String? at; var found = false; final b = WidgetsBinding.instance; final vid = b.platformDispatcher.views.first.viewId; void v(Element e) { final w = e.widget; if (w is Offstage && w.offstage) return; final key = w.key; if (key is ValueKey && key.value.toString() == ${dartString(k)}) { found = true; final ro = e.renderObject; if (ro is RenderBox && ro.attached && ro.hasSize) { final c = ro.localToGlobal(ro.size.center(Offset.zero)); final r = HitTestResult(); b.hitTestInView(r, c, vid); if (r.path.any((p) => p.target == ro)) at = c.dx.round().toString() + ',' + c.dy.round().toString(); } } e.visitChildren(v); } v(b.rootElement!); return at ?? (found ? 'hidden' : 'none'); })()`;
// While a list is still moving Flutter lets no touch through to what is in it, so a dump
// taken then shows almost nothing: ask whether anything is scrolling and wait for it.
const SCROLLING = `(() { var moving = false; void v(Element e) { if (e is StatefulElement && e.state is ScrollableState && (e.state as ScrollableState).position.isScrollingNotifier.value) moving = true; e.visitChildren(v); } v(WidgetsBinding.instance.rootElement!); return moving ? 'yes' : 'no'; })()`;
const SUBMIT = `(() { EditableTextState? s; void v(Element e) { if (e is StatefulElement && e.state is EditableTextState && (e.state as EditableTextState).widget.focusNode.hasFocus) s = e.state as EditableTextState; e.visitChildren(v); } v(WidgetsBinding.instance.rootElement!); if (s == null) return 'none'; s!.performAction(s!.widget.textInputAction ?? TextInputAction.done); return 'submitted'; })()`;
const FTAP = (x, y, n) => `(() { final b = WidgetsBinding.instance; for (var i = 0; i < ${n}; i++) { b.handlePointerEvent(PointerDownEvent(pointer: 9000 + i, position: const Offset(${x}, ${y}))); b.handlePointerEvent(PointerUpEvent(pointer: 9000 + i, position: const Offset(${x}, ${y}))); } return 'ok'; })()`;
const NAV = (verb, route) => `(() { Element? nav; void v(Element e) { if (nav != null) return; if (e.widget is Navigator) { nav = e; return; } e.visitChildren(v); } v(WidgetsBinding.instance.rootElement!); GoRouter.of(nav!).${verb}(${dartString(route)}); return 'ok'; })()`;

const CALL_TIMEOUT_MS = Number(process.env.DRIVE_TIMEOUT_MS) || 30000;
const STILL_STEP_MS = Number(process.env.DRIVE_STILL_STEP_MS) || 150;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (v, what) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new DriveError(`${what} needs a whole number of 1 or more, not "${v}"`); return n; };
/** The words of a refusal: the bridge sends message, or error as words or as {message}. */
export const reason = (r) => r.message ?? (typeof r.error === 'string' ? r.error : r.error?.message) ?? JSON.stringify(r).slice(0, 200);
const isNumber = (s) => /^[0-9.]+$/.test(String(s));

async function connect(uri) {
  if (typeof WebSocket === 'undefined') throw new DriveError('this Node has no WebSocket: use Node 22 or later');
  const ws = new WebSocket(uri);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const r = JSON.parse(e.data);
    const p = pending.get(r.id);
    if (!p) return;
    pending.delete(r.id);
    clearTimeout(p.timer);
    if (r.error) p.rej(new DriveError(`the app refused ${p.method}: ${JSON.stringify(r.error).slice(0, 400)}`)); else p.res(r.result);
  };
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new DriveError(`cannot connect to ${uri}: is the app still running?`));
  });
  // An app that stops or never answers ends the run with one line, not a hang.
  let gone = null;
  const lost = (why) => { gone = why; for (const p of pending.values()) { clearTimeout(p.timer); p.rej(new DriveError(why)); } pending.clear(); };
  ws.onclose = () => lost('the app went away in the middle of the run');
  ws.onerror = () => lost('the connection to the app failed in the middle of the run');
  const call = (method, params = {}) => new Promise((res, rej) => {
    if (gone) { rej(new DriveError(gone)); return; }
    const i = String(++id);
    const timer = setTimeout(() => { pending.delete(i); rej(new DriveError(`the app did not answer ${method} in ${CALL_TIMEOUT_MS / 1000} seconds: is it paused or stopped?`)); }, CALL_TIMEOUT_MS);
    pending.set(i, { res, rej, method, timer });
    try { ws.send(JSON.stringify({ jsonrpc: '2.0', id: i, method, params })); } catch { clearTimeout(timer); pending.delete(i); rej(new DriveError('the app went away in the middle of the run')); }
  });
  const vm = await call('getVM');
  let iso = null;
  let libs = [];
  for (const i of vm.isolates) {
    const d = await call('getIsolate', { isolateId: i.id });
    if ((d.extensionRPCs || []).some((x) => x.includes('flutter_skill'))) { iso = i.id; libs = d.libraries; }
  }
  if (!iso) { ws.close(); throw new DriveError('the app is running without the flutter_skill bridge: start it with -t tool/main_dev.dart'); }
  const ext = (name, args = {}) => call(`ext.flutter.flutter_skill.${name}`, { isolateId: iso, ...args });
  const evalIn = async (part, expression) => {
    const lib = libs.find((l) => l.uri.includes(part));
    if (!lib) throw new DriveError(`the app has no library matching "${part}"`);
    const r = await call('evaluate', { isolateId: iso, targetId: lib.id, expression: expression.replace(/\n/g, ' ') });
    if (r.type === 'ErrorRef' || r.type === '@Error') throw new DriveError(`eval failed: ${(r.message || JSON.stringify(r)).slice(0, 600)}`);
    if (r.valueAsStringIsTruncated) return (await call('getObject', { isolateId: iso, objectId: r.id })).valueAsString;
    return r.valueAsString ?? r.kind;
  };
  return { ext, evalIn, close: () => ws.close() };
}

export async function run(commands, app, out = console.log) {
  const dump = async () => parseDump(await app.evalIn(BRIDGE, DUMP));
  const tapAt = (x, y) => app.ext('tapAt', { x: String(x), y: String(y) });
  const still = async () => {
    for (let i = 0; i < 40; i++) { await sleep(STILL_STEP_MS); if (await app.evalIn(BRIDGE, SCROLLING) !== 'yes') return; }
    out('something is still scrolling after the wait (a page that scrolls by itself?): going on, so the next dump may be short');
  };
  const line = (o) => `${o.x},${o.y} ${o.t}`;
  // The bridge draws a mark over the app where it taps ("Tapping") and leaves it there:
  // switch it off before a picture. An older bridge without the switch is left alone.
  const clean = async () => { try { await app.ext('disableIndicators', {}); await sleep(300); } catch { /* no switch */ } };
  for (const [c, ...a] of commands) {
    if (c === 'dump' || c === 'texts') {
      const d = await dump();
      const f = a[0] ? d.filter((o) => new RegExp(a[0]).test(o.t)) : d;
      out(c === 'texts' ? JSON.stringify(f) : f.map(line).join('\n'));
    } else if (c === 'tap') {
      const o = matching(await dump(), a[0], count(a[1] || 1, 'tap'));
      await tapAt(o.x, o.y); out(`tapped "${o.t}" @${o.x},${o.y}`); await sleep(700);
    } else if (c === 'key') {
      const at = await app.evalIn(BRIDGE, KEY_CENTRE(a[0]));
      if (at === 'none') throw new DriveError(`NOT FOUND key ${a[0]}`);
      if (at === 'hidden') throw new DriveError(`NOT FOUND key ${a[0]}: it is in the app but not where a tap reaches (under another page, scrolled away, or its centre takes no touch: then tap a text in it, or use at)`);
      const [x, y] = at.split(',').map(Number);
      await tapAt(x, y); out(`tapped key ${a[0]} @${x},${y}`); await sleep(700);
    } else if (c === 'at') {
      await tapAt(a[0], a[1]); out(`tapped @${a[0]},${a[1]}`); await sleep(600);
    } else if (c === 'dtap') {
      const o = matching(await dump(), a[0]);
      const first = tapAt(o.x, o.y); await sleep(Number(a[1] || 150));
      await Promise.allSettled([first, tapAt(o.x, o.y)]);
      out(`double-tapped "${o.t}" @${o.x},${o.y}`); await sleep(1200);
    } else if (c === 'mtap') {
      const o = matching(await dump(), a[0], count(a[2] || 1, 'mtap'));
      await Promise.all(Array.from({ length: count(a[1], 'mtap') }, () => tapAt(o.x, o.y)));
      out(`multi-tapped x${a[1]} "${o.t}" @${o.x},${o.y}`); await sleep(1200);
    } else if (c === 'multi') {
      await Promise.all(Array.from({ length: count(a[2], 'multi') }, () => tapAt(a[0], a[1])));
      out(`multi-tapped x${a[2]} @${a[0]},${a[1]}`); await sleep(1200);
    } else if (c === 'ftap') {
      const point = isNumber(a[0]);
      const o = point ? { x: Number(a[0]), y: Number(a[1]), t: 'point' } : matching(await dump(), a[0]);
      const n = Number(point ? a[2] : a[1]) || 3;
      await app.evalIn(BRIDGE, FTAP(o.x, o.y, n));
      out(`ftap x${n} (complete taps, one frame) "${o.t}" @${o.x},${o.y}`); await sleep(1500);
    } else if (c === 'type') {
      const r = await app.ext('enterText', { text: a.join(' ') });
      if (r.success === false) throw new DriveError(`type: the app refused: ${reason(r)}`);
      out(`typed: ${r.method || JSON.stringify(r).slice(0, 200)}`); await sleep(300);
    } else if (c === 'submit') {
      if (await app.evalIn(BRIDGE, SUBMIT) === 'none') throw new DriveError('submit: no field has the focus');
      out('submitted'); await sleep(400);
    } else if (c === 'back') {
      const r = await app.ext('goBack');
      if (r.success === false) throw new DriveError(`back: ${reason(r)}`);
      out(`back: ${r.message ?? JSON.stringify(r).slice(0, 200)}`); await sleep(700);
    } else if (c === 'swipe') {
      await app.ext('swipeCoordinates', { startX: a[0], startY: a[1], endX: a[2], endY: a[3], duration: a[4] || '300' });
      out(`swiped ${a[0]},${a[1]} to ${a[2]},${a[3]}`); await still();
    } else if (c === 'see' || c === 'seeup') {
      const rx = new RegExp(a[0]);
      const [from, to] = c === 'see' ? ['620', '300'] : ['300', '620'];
      // Seen means clear of the bars (110 to 760). At the end of a list a text may never
      // get there: when a swipe moves nothing, anywhere a tap reaches counts.
      let seen = false;
      let before = null;
      for (let i = 0; i < 14 && !seen; i++) {
        const d = await dump();
        const now = JSON.stringify(d);
        seen = d.some((o) => rx.test(o.t) && (now === before || (o.y > 110 && o.y < 760)));
        if (seen || now === before) break;
        before = now;
        await app.ext('swipeCoordinates', { startX: '200', startY: from, endX: '200', endY: to, duration: '600' }); await still();
      }
      if (!seen) throw new DriveError(`NOT SEEN /${a[0]}/ after scrolling to the end, or 14 swipes`);
      out(`on screen: /${a[0]}/`);
    } else if (c === 'go' || c === 'push') {
      await app.evalIn('go_router/src/router.dart', NAV(c, a[0])); out(`${c} ${a[0]}`); await sleep(1200);
    } else if (c === 'shot') {
      if (!a[0]) throw new DriveError('shot needs a file name');
      await clean();
      const r = await app.ext('screenshot', {});
      if (!r.image) throw new DriveError('the app returned no picture');
      fs.writeFileSync(a[0], Buffer.from(r.image, 'base64'));
      out(`shot ${a[0]} ${r.imageWidth}x${r.imageHeight} (logical ${r.logicalWidth}x${r.logicalHeight})`);
    } else if (c === 'simshot') {
      if (!a[0]) throw new DriveError('simshot needs a file name');
      await clean();
      execFileSync('xcrun', ['simctl', 'io', bootedDevice(a[1]), 'screenshot', a[0]], { stdio: 'pipe' });
      out(`simshot ${a[0]}`);
    } else if (c === 'wait') {
      await sleep(Number(a[0]));
    } else if (c === 'ext') {
      const p = Object.fromEntries(a.slice(1).map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
      out(JSON.stringify(await app.ext(a[0], p)).slice(0, 3000));
    } else if (c === 'eval') {
      out(await app.evalIn(a[0], a[1]));
    } else {
      throw new DriveError(`unknown command ${c}`);
    }
  }
}

/** The simulator to picture: the one named, or the only one booted. */
export function bootedDevice(named, list = () => execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8' })) {
  if (named) return named;
  const booted = Object.values(JSON.parse(list()).devices).flat().filter((d) => d.state === 'Booted');
  if (booted.length === 1) return booted[0].udid;
  throw new DriveError(booted.length ? `${booted.length} simulators are booted: name the one to picture (simshot <file> <device id>)` : 'no simulator is booted');
}

async function main(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    const src = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n');
    console.log(src.slice(1, src.findIndex((l) => l.startsWith('import '))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  let app = null;
  try {
    const args = parseArgs(argv, process.env);
    if (!args.commands.length) throw new DriveError('no command given');
    app = await connect(resolveUri(args));
    await run(args.commands, app);
    return 0;
  } catch (e) {
    console.log(e instanceof DriveError ? e.message : `ERROR ${e.message}`);
    return 1;
  } finally {
    if (app) app.close();
  }
}

// Through a link (~/.claude/skills/drive is one) the path typed is not this file's own:
// compare the real paths, or the driver runs and does nothing.
export const isMain = (typed, self = import.meta.url) => { try { return Boolean(typed) && pathToFileURL(fs.realpathSync(typed)).href === self; } catch { return false; } };

if (isMain(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
