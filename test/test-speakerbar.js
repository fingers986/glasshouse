/**
 * test/test-speakerbar.js - an ARC receiver's volume as the volume bar: levels
 * are handed on only while switched on and while the sound goes out over ARC,
 * leaving ARC or switching off clears the level, and stopping lets go of the
 * CEC log and the sound output's subscription
 *
 * Strict ES5: runs on node 0.12.
 */
var assert = require('assert');
var speakerBar = require('../server/lib/speakerbar');

console.log('Running test-speakerbar.js ...');

var subs = [];
function FakeSub(uri, payload, appId, handlers) {
  this.uri = uri; this.payload = payload; this.handlers = handlers; this.running = false;
  subs.push(this);
}
FakeSub.prototype.start = function () { this.running = true; };
FakeSub.prototype.stop = function () { this.running = false; };

var cec = {
  following: false,
  onLevel: null,
  start: function (opts) { this.following = true; this.onLevel = opts.onLevel; return true; },
  stop: function () { this.following = false; }
};

var levels = [];
var muted = [];
var waits = [];
var on = true;
function start() {
  subs = []; levels = []; muted = []; waits = []; on = true;
  speakerBar.init({ cecVolume: cec, subscription: FakeSub, setLevel: function (l, m, tv, waitArc) { if (waitArc) waits.push([l, m, tv]); else { levels.push(l); muted.push(m); } }, enabled: function () { return on; } });
  speakerBar.refresh();
}
function output(value) { subs[subs.length - 1].handlers.message({ returnValue: true, settings: { soundOutput: value } }); }
function report(level, muted) { cec.onLevel({ level: level, muted: !!muted }); }

var steps = [];
function step(name, fn) { steps.push({ name: name, fn: fn }); }

step('switched on, it follows the CEC log and the sound output', function () {
  start();
  assert.strictEqual(cec.following, true);
  assert.strictEqual(subs.length, 1);
  assert.strictEqual(subs[0].uri, 'com.webos.service.settings/getSystemSettings');
  assert.deepEqual(subs[0].payload, { category: 'sound', keys: ['soundOutput'], subscribe: true });
  assert.strictEqual(subs[0].running, true);
  speakerBar.refresh();
  assert.strictEqual(subs.length, 1, 'a second refresh starts nothing more');
});

step('reports are handed on only over ARC or eARC, including mute with no known level', function () {
  start();
  report(20);
  assert.deepEqual(levels, [], 'not before the output is known');
  output('external_arc');
  report(null, false);
  assert.deepEqual(levels, [], 'an unknown report during wake is not a confirmed level or mute');
  report(21);
  report(22, true);
  report(null, true);
  report(null, false);
  output('external_arc_sound_mode_sync');
  report(23);
  assert.deepEqual(levels, [21, 22, null, null, 23]);
  assert.deepEqual(muted, [false, true, true, false, false]);
  assert.deepEqual(waits, [[-1, false, undefined]], 'ARC aliases do not start another wait on the same route');
});

step('leaving ARC clears the level, and nothing is handed on until ARC is back', function () {
  start();
  output('external_arc');
  report(30);
  output('external_optical');
  report(31);
  output('bt_soundbar');
  output('tv_speaker');
  assert.deepEqual(levels, [30, -1, -1, -1], 'cleared at each output that is not ARC, so a level kept from before a restart is too');
  output('external_arc');
  report(32);
  assert.deepEqual(levels.slice(-1), [32]);
  assert.deepEqual(waits, [[-1, false, undefined], [-1, false, undefined]], 're-entering ARC starts a fresh wait');
});

step('an answer without the output, or a closed subscription, hands nothing on', function () {
  start();
  output('external_arc');
  subs[0].handlers.message({ returnValue: false });
  report(40);
  subs[0].handlers.close();
  report(41);
  assert.deepEqual(levels, [40, -1], 'a refusal changes nothing; a closed route feed clears ARC state and rejects late reports');
});

step('switched off, it stops following and clears the level; on again, it starts again', function () {
  start();
  output('external_arc');
  on = false;
  speakerBar.refresh();
  assert.strictEqual(cec.following, false);
  assert.strictEqual(subs[0].running, false);
  assert.deepEqual(levels, [-1]);
  speakerBar.refresh();
  assert.deepEqual(levels, [-1], 'cleared once, not at every refresh while off');
  on = true;
  speakerBar.refresh();
  assert.strictEqual(cec.following, true);
  assert.strictEqual(subs.length, 2);
});

step('off from the start, nothing is followed or written', function () {
  subs = []; levels = []; on = false;
  speakerBar.init({ cecVolume: cec, subscription: FakeSub, setLevel: function (l) { levels.push(l); }, enabled: function () { return on; } });
  cec.following = false;
  speakerBar.refresh();
  assert.strictEqual(cec.following, false);
  assert.strictEqual(subs.length, 0);
  assert.deepEqual(levels, []);
});

step('shutdown, at the server\'s stop, lets go of both and clears the level', function () {
  start();
  output('external_arc');
  report(30);
  speakerBar.shutdown();
  assert.strictEqual(cec.following, false);
  assert.strictEqual(subs[0].running, false);
  assert.deepEqual(levels, [30, -1], 'a filter left running gives LG\'s bar back');
  speakerBar.shutdown();
  assert.deepEqual(levels, [30, -1], 'once only');
});

step('shutdown with the setting off writes nothing', function () {
  subs = []; levels = []; on = false;
  speakerBar.init({ cecVolume: cec, subscription: FakeSub, setLevel: function (l) { levels.push(l); }, enabled: function () { return on; } });
  speakerBar.refresh();
  speakerBar.shutdown();
  assert.deepEqual(levels, []);
});

step('TV-managed Dial uses only confirmed changes, with ARC switched off independently', function () {
  var events = [], arcEnabled = true, dialEnabled = true;
  subs = [];
  speakerBar.init({ cecVolume: cec, subscription: FakeSub,
    setLevel: function (l, m, tv, waitArc) { if (!waitArc) events.push([l, m, tv]); },
    enabled: function () { return arcEnabled; }, dial: function () { return dialEnabled; } });
  speakerBar.refresh();
  var settings = subs[0].handlers;
  function out(key) { settings.message({ returnValue: true, settings: { soundOutput: key } }); }
  function vol(handler, key, n, mute, adjustable) {
    handler.message({ returnValue: true, volumeStatus: { soundOutput: key, volume: n, muteStatus: !!mute, adjustVolume: adjustable } });
  }
  out('external_arc');
  assert.strictEqual(subs.length, 1, 'ARC does not read TV master volume');
  report(20); report(22); report(null, true);
  assert.deepEqual(events, [[20, false, undefined], [22, false, undefined], [null, true, undefined]]);
  arcEnabled = false;
  speakerBar.refresh();
  report(24);
  assert.strictEqual(events[events.length - 1][0], -1, 'ARC off does not accept CEC or TV volume');
  out('tv_speaker');
  var master = subs[1].handlers;
  vol(master, 'external_arc', 77, false, true);
  assert.strictEqual(events[events.length - 1][0], -1, 'a late report from the old output is ignored');
  vol(master, 'internal', 9, false, true);
  assert.deepEqual(events[events.length - 1], [9, false, { label: 'TV', draw: false }], 'seeds without showing');
  out('tv_speaker');
  vol(master, 'internal', 11, false, true);
  assert.deepEqual(events[events.length - 1], [11, false, { label: 'TV', draw: true }]);
  vol(master, 'internal', 11, true, true);
  assert.deepEqual(events[events.length - 1], [11, true, { label: 'TV', draw: true }]);
  out('bt_soundbar');
  assert.strictEqual(subs[1].running, false);
  vol(master, 'internal', 20, false, true);
  assert.strictEqual(events[events.length - 1][0], -1, 'changing route clears the old Dial and stops old reports');
  var bt = subs[2].handlers;
  vol(bt, 'bt_soundbar', 25, false, true);
  vol(bt, 'bt_soundbar', 26, false, true);
  assert.deepEqual(events[events.length - 1], [26, false, { label: 'BLUETOOTH', draw: true }]);
  bt.message({ returnValue: true, volumeStatus: { maxVolume: 32, muteStatus: true } });
  assert.deepEqual(events[events.length - 1], [26, true, { label: 'BLUETOOTH', draw: true, max: 32 }], 'partial updates keep the confirmed level and carry the route maximum');
  out('external_arc');
  assert.strictEqual(events[events.length - 1][0], -1, 'returning to ARC clears the Bluetooth label and value');
  out('external_optical');
  var optical = subs[3].handlers;
  vol(optical, 'ext_speaker_optical', 10, false, false);
  assert.strictEqual(events[events.length - 1][0], -1, 'an optical placeholder does not draw');
  out('headphone');
  subs[4].handlers.message({ returnValue: false, errorText: 'Unknown method' });
  assert.strictEqual(subs[5].uri, 'com.webos.audio/getVolume');
  subs[5].handlers.message({ returnValue: true, scenario: 'mastervolume_headphone', volume: 8, muted: false });
  subs[5].handlers.message({ returnValue: true, scenario: 'mastervolume_headphone', volume: 9, muted: false });
  assert.deepEqual(events[events.length - 1], [9, false, { label: 'HEADPHONES', draw: true }]);
  dialEnabled = false;
  speakerBar.refresh();
  assert.strictEqual(events[events.length - 1][0], -1, 'original style releases the TV-managed Dial');
  assert.strictEqual(subs[5].running, false);
});

steps.forEach(function (s) { s.fn(); console.log('  ✓ ' + s.name); });
console.log('test-speakerbar.js passed');
