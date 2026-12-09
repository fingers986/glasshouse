/**
 * test/test-levelbar.js - what the level bar of a Brightness key shows: the
 * panel's level from a subscription to the settings service's backlight, a
 * read of the settings service while that has not answered, the style kept
 * for two seconds, and the part of the key filter that opens the bar
 *
 * Strict ES5: runs on node 0.12.
 */
require('./fake-clock').install();
var assert = require('assert');
var vm = require('vm');
var levelBar = require('../server/lib/levelbar');

console.log('Running test-levelbar.js ...');

var reads = 0;
var panel = 40;
var style = 'lg';
var styleReads = 0;
var subs = [];

function FakeSub(uri, payload, appId, handlers) {
  this.uri = uri; this.payload = payload; this.handlers = handlers; this.running = false;
  subs.push(this);
}
FakeSub.prototype.start = function () { this.running = true; };
FakeSub.prototype.stop = function () { this.running = false; };

function luna(uri, payload, cb) {
  assert.strictEqual(uri, 'com.webos.service.settings/getSystemSettings');
  assert.deepEqual(payload, { category: 'picture', keys: ['backlight'] });
  reads++;
  process.nextTick(function () { cb({ returnValue: true, settings: { backlight: String(panel) } }); });
}

function start() {
  reads = 0; styleReads = 0; subs = [];
  levelBar.init({ luna: luna, subscription: FakeSub, idleMs: 40, readStyle: function () { styleReads++; return style; } });
}

var steps = [];
function step(name, fn) { steps.push({ name: name, fn: fn }); }
function next() {
  var s = steps.shift();
  if (!s) { console.log('test-levelbar.js passed'); return process.exit(0); }
  s.fn(function () { console.log('  ✓ ' + s.name); next(); });
}

step('with no luna to ask, the answer is that there is none', function (done) {
  levelBar.init({});
  levelBar.getBrightness(function (r) {
    assert.deepEqual(r, { ok: false });
    done();
  });
});

step('the first ask reads the settings service and starts a subscription to the backlight', function (done) {
  start();
  levelBar.getBrightness(function (r) {
    assert.deepEqual(r, { ok: true, level: 40, style: 'lg' });
    assert.strictEqual(reads, 1);
    assert.strictEqual(subs.length, 1);
    assert.strictEqual(subs[0].uri, 'com.webos.settingsservice/getSystemSettings');
    assert.deepEqual(subs[0].payload, { category: 'picture', keys: ['backlight'], subscribe: true });
    assert.ok(subs[0].running);
    done();
  });
});

step('once the subscription has answered, the level is its and no further read is made', function (done) {
  subs[0].handlers.message({ returnValue: true, subscribed: true, settings: { backlight: '55' } });
  levelBar.getBrightness(function (r) {
    assert.deepEqual(r, { ok: true, level: 55, style: 'lg' });
    assert.strictEqual(reads, 1);
    subs[0].handlers.message({ returnValue: true, settings: { backlight: '30' } });
    levelBar.getBrightness(function (r2) {
      assert.strictEqual(r2.level, 30, 'and it follows each change it is sent');
      assert.strictEqual(reads, 1);
      done();
    });
  });
});

step('an answer with no level, or a refusal, is not kept', function (done) {
  subs[0].handlers.message({ returnValue: false, errorText: 'Access denied' });
  levelBar.getBrightness(function (r) {
    assert.strictEqual(r.level, 40, 'the ask goes to the settings service again');
    assert.strictEqual(reads, 2);
    done();
  });
});

step('the style is read at most every two seconds, and again once it has changed', function (done) {
  start();
  levelBar.getBrightness(function () {
    levelBar.getBrightness(function () {
      assert.strictEqual(styleReads, 1, 'two asks, one read of the style');
      style = 'horizontal';
      levelBar.getBrightness(function (r) {
        assert.strictEqual(r.style, 'lg', 'the style kept is used for two seconds');
        levelBar.forgetStyle();
        levelBar.getBrightness(function (r2) {
          assert.strictEqual(r2.style, 'horizontal', 'a change of style is seen at once');
          setTimeout(function () {
            levelBar.getBrightness(function (r3) {
              assert.strictEqual(r3.style, 'horizontal');
              assert.ok(styleReads >= 2);
              style = 'lg';
              done();
            });
          }, 2500);
        });
      });
    });
  });
});

step('a closed subscription is not trusted, and with no asks for a while it is stopped and started again by the next', function (done) {
  start();
  levelBar.getBrightness(function () {
    subs[0].handlers.message({ returnValue: true, settings: { backlight: '70' } });
    subs[0].handlers.close();
    levelBar.getBrightness(function (r) {
      assert.strictEqual(r.level, 40, 'after it closes the ask is made of the settings service');
      assert.strictEqual(reads, 2);
      setTimeout(function () {
        assert.strictEqual(subs[0].running, false, 'stopped when no one has asked for a while');
        levelBar.getBrightness(function () {
          assert.strictEqual(subs.length, 2, 'the next ask starts another');
          assert.ok(subs[1].running);
          levelBar.stop();
          assert.strictEqual(subs[1].running, false, 'stop() ends it');
          done();
        });
      }, 100);
    });
  });
});

step('only the four styles are valid', function (done) {
  assert.ok(levelBar.isStyle('lg'));
  assert.ok(levelBar.isStyle('horizontal'));
  assert.ok(levelBar.isStyle('vertical'));
  assert.ok(levelBar.isStyle('none'));
  assert.ok(!levelBar.isStyle('diagonal'));
  assert.ok(!levelBar.isStyle(undefined));
  assert.deepEqual(levelBar.STYLES, ['lg', 'horizontal', 'vertical', 'none']);
  done();
});

step('the filter opens the bar\'s app once for each press, with the level and the style, and only where it is wanted', function (done) {
  var launched = [];
  var sandbox = { applicationManager: { launch: function (id, params) { launched.push({ id: id, params: JSON.parse(params) }); } } };
  // The two values it reads from the configd value, as the filter's own read places them.
  var value = { osd: true, osdStyle: 'horizontal' };
  var code = 'var value = ' + JSON.stringify(value) + ';\n' + levelBar.filterShow('com.example.bar') + '\n' +
    levelBar.filterConfig() + '\n' +
    'glasshouseBrightnessShow(60, 1); glasshouseBrightnessShow(70, 1); glasshouseBrightnessShow(80, 2);';
  vm.runInNewContext(code, sandbox);
  assert.deepEqual(launched.map(function (l) { return l.params.level; }), [60, 80], 'once for each press');
  assert.strictEqual(launched[0].id, 'com.example.bar');
  assert.deepEqual(launched[0].params, { glasshouse: 'osd', kind: 'brightness', level: 60, style: 'horizontal' });
  launched.length = 0;
  vm.runInNewContext('var value = {};\n' + levelBar.filterShow('com.example.bar') + '\n' + levelBar.filterConfig() + '\nglasshouseBrightnessShow(60, 1);', sandbox);
  assert.deepEqual(launched, [], 'nothing opens with no Brightness key set');
  launched.length = 0;
  vm.runInNewContext('var value = { osd: true, osdStyle: "diagonal" };\n' + levelBar.filterShow('com.example.bar') + '\n' + levelBar.filterConfig() + '\nglasshouseBrightnessShow(60, 1);', sandbox);
  assert.strictEqual(launched[0].params.style, 'lg', 'an unknown style is the LG-style one');
  launched.length = 0;
  vm.runInNewContext('var value = { osd: true, osdStyle: "vertical" };\n' + levelBar.filterShow('com.example.bar') + '\n' + levelBar.filterConfig() + '\nglasshouseBrightnessShow(60, 1);', sandbox);
  assert.strictEqual(launched[0].params.style, 'vertical', 'the upright pill is passed on');
  done();
});

step('the compositor\'s bar is only on the compositor while a Brightness key is set, in every style, and is taken off when none is', function (done) {
  var made = 0, destroyed = 0, launched = [];
  function bar() { made++; return { show: function () { return true; }, hide: function () {}, destroy: function () { destroyed++; }, volumeBar: null }; }
  var volumeBar = { restartClosingTimer: function () {}, closeView: function () {} };
  var view = { children: [volumeBar] };
  view.parent = { children: [view] };
  var sandbox = vm.createContext({
    console: console,
    applicationManager: { launch: function (id, params) { launched.push(JSON.parse(params).level); } },
    views: { starfishVolume: view },
    Qt: { createQmlObject: bar }
  });
  var setup = levelBar.filterShow('com.example.bar');
  var config = function (value) { return 'var value = ' + JSON.stringify(value) + ';\n' + levelBar.filterConfig(); };
  vm.runInContext(setup, sandbox);
  vm.runInContext(config({}), sandbox);
  assert.strictEqual(made, 0, 'nothing is made with no Brightness key set');
  vm.runInContext(config({ osd: true }), sandbox);
  assert.strictEqual(made, 1, 'made with a key set');
  vm.runInContext(config({ osd: true, osdStyle: 'horizontal' }), sandbox);
  vm.runInContext(config({ osd: true, osdStyle: 'vertical' }), sandbox);
  assert.strictEqual(made, 1, 'and only once, whatever the style: it draws them all');
  assert.strictEqual(destroyed, 0);
  vm.runInContext(config({}), sandbox);
  assert.strictEqual(destroyed, 1, 'taken off the compositor when the keys are cleared');
  vm.runInContext(config({ osd: true }), sandbox);
  assert.strictEqual(made, 2, 'made again when a key is set again');
  // A volume view without LG's volume bar still holds the bar: LG's pictures are left to the item, which draws the layout itself.
  made = 0; destroyed = 0; launched.length = 0;
  var other = { children: [{ children: [] }] };
  other.parent = { children: [other] };
  var sandbox2 = vm.createContext({
    console: console,
    applicationManager: { launch: function (id, params) { launched.push(JSON.parse(params).level); } },
    views: { starfishVolume: other },
    Qt: { createQmlObject: bar }
  });
  vm.runInContext(setup + '\n' + config({ osd: true }) + '\nglasshouseBrightnessShow(40, 1);', sandbox2);
  assert.strictEqual(made, 1);
  assert.deepEqual(launched, [], 'no app opens');
  // Where the QML cannot be made the app opens, once for each press, and the failure is not tried again.
  made = 0; launched.length = 0;
  var tried = 0;
  var sandbox3 = vm.createContext({
    console: { warn: function () {}, log: console.log },
    applicationManager: { launch: function (id, params) { launched.push(JSON.parse(params).level); } },
    views: { starfishVolume: view },
    Qt: { createQmlObject: function () { tried++; throw new Error('Cannot load library'); } }
  });
  vm.runInContext(setup + '\n' + config({ osd: true }) + '\nglasshouseBrightnessShow(40, 1); glasshouseBrightnessShow(50, 2);', sandbox3);
  assert.strictEqual(tried, 1, 'tried once');
  assert.deepEqual(launched, [40, 50], 'the app opens');
  done();
});

step('the QML keeps the brightness looks and waits for every one of LG\'s pictures', function (done) {
  var qml = levelBar.COMPOSITOR_BAR_QML;
  ['trackImage', 'fillImage', 'capTop', 'capBottom', 'arrowUp', 'arrowDown'].forEach(function (id) {
    assert.ok(new RegExp(id + '\\.status === Image\\.Ready').test(qml), id + ' is checked');
  });
  assert.ok(/property bool nativeLook: ready && volumeBar !== null/.test(qml), 'LG\'s pictures need LG\'s volume bar too');
  assert.ok(/style === "horizontal" \? "h" : style === "vertical" \? "v" : \(nativeLook \? "lg" : "lgdrawn"\)/.test(qml), 'the look is chosen by the style and by what loaded');
  assert.ok(/function show\(value, style, which, mute\)/.test(qml));
  assert.ok(/function giveWay\(done\)[\s\S]*?hold\.restart\(\)/.test(qml), 'giveWay keeps hold as a backstop if opened never arrives');
  assert.ok(!/\n\s*Image \{[^}]*visible: bar\.mode === "lgdrawn"/.test(qml), 'the drawn look uses no picture');
  done();
});

step('the QML selects Dial for ARC volume without changing any brightness style', function (done) {
  var qml = levelBar.COMPOSITOR_BAR_QML;
  var show = qml.slice(qml.indexOf('    function show('), qml.indexOf('    function hide('));
  var scope = vm.createContext({
    nativeLook: true, rightEdge: true, volumeBar: null, volumeMute: null,
    volumeStyle: 'dial', tvLevel: false, dialVolumeVisible: false, hideLgMute: function () {},
    arcMuteReply: { running: false, stop: function () {} }, stopArcMute: function () {},
    fade: { stop: function () {} }, hold: { restart: function () {} }
  });
  vm.runInContext(show, scope);
  // Node 0.10 only synchronizes sandbox writes when the call runs inside the VM.
  function showInside(value, style, kind, mute) {
    scope.args = [value, style, kind, mute];
    vm.runInContext('show.apply(null, args)', scope);
  }
  [null, 'lg', 'horizontal', 'vertical'].forEach(function (style) {
    showInside(34, style, 'volume');
    assert.strictEqual(scope.mode, 'dial', 'ARC volume does not use the brightness setting');
    assert.strictEqual(scope.level, 34);
  });
  showInside(-1, null, 'volume');
  assert.strictEqual(scope.level, 0);
  showInside(101, null, 'volume');
  assert.strictEqual(scope.level, 100);
  showInside(-1, null, 'volume', true);
  assert.strictEqual(scope.muted, true, 'Dial can show mute without a level');
  showInside(26, null, 'volume', false);
  assert.strictEqual(scope.muted, false, 'an unmuted report restores the number');
  assert.strictEqual(scope.level, 26);
  showInside(26, null, 'volume', true);
  [['lg', 'lg'], ['horizontal', 'h'], ['vertical', 'v']].forEach(function (pair) {
    showInside(50, pair[0]);
    assert.strictEqual(scope.mode, pair[1]);
    assert.strictEqual(scope.muted, false, 'brightness never uses the mute presentation');
  });
  scope.volumeStyle = 'original';
  showInside(22, null, 'volume');
  assert.strictEqual(scope.mode, 'lg', 'original ARC presentation keeps the confirmed level');
  assert.strictEqual(scope.level, 22);
  assert.strictEqual(scope.opacity, 1);
  scope.nativeLook = false;
  showInside(50, 'lg');
  assert.strictEqual(scope.mode, 'lgdrawn');
  assert.ok(/objectName: "glasshouseSpeakerDial"\s+visible: bar\.mode === "dial"/.test(qml));
  done();
});

step('the bar is drawn once for each level and no app is opened', function (done) {
  var launched = [], made = [], shown = [], destroyed = 0, ready = true;
  var volumeBar = { scale: 0, restartClosingTimer: function () {}, closeView: function () {} };
  var old = {
    objectName: levelBar.COMPOSITOR_BAR, volumeBar: volumeBar, lgHidden: true,
    hideLg: function (hide) { if (!hide) this.volumeBar.scale = 0.75; this.lgHidden = hide; },
    destroy: function () { assert.strictEqual(volumeBar.scale, 0.75); destroyed++; }
  };
  var volumeMute = { moveDirection: 'down', closeView: function () {} };
  var volumeView = { children: [{ children: [volumeMute] }, volumeBar] };
  var host = { children: [volumeView, old] };
  volumeView.parent = host;
  var sandbox = {
    console: console,
    applicationManager: { launch: function (id, params) { launched.push(JSON.parse(params).level); } },
    views: { starfishVolume: volumeView },
    Qt: { createQmlObject: function (qml, parent, name) {
      made.push({ qml: qml, parent: parent, name: name });
      return made[made.length - 1].bar = { show: function (level, style) { shown.push([level, style]); return ready; }, hide: function () {} };
    } }
  };
  var code = 'var value = { osd: true };\n' + levelBar.filterShow('com.example.bar') + '\n' + levelBar.filterConfig() + '\n' +
    'glasshouseBrightnessShow(60, 1); glasshouseBrightnessShow(70, 1); glasshouseBrightnessShow(80, 2);';
  vm.runInNewContext(code, sandbox);
  assert.strictEqual(made.length, 1, 'made once, ahead of the first press');
  assert.strictEqual(made[0].parent, host, 'beside the volume view');
  assert.strictEqual(destroyed, 1, 'one left by an earlier copy of the filter is taken off');
  assert.ok(/objectName: "glasshouseBrightnessBar"/.test(made[0].qml));
  assert.strictEqual(made[0].bar.volumeBar, volumeBar, 'told LG\'s volume bar, to close it early');
  assert.strictEqual(made[0].bar.volumeMute, volumeMute, 'and LG\'s mute icon, found under the positioner');
  assert.deepEqual(shown, [[60, 'lg'], [70, 'lg'], [80, 'lg']], 'every level, not once for each press, with the style');
  assert.deepEqual(launched, [], 'no app opened');
  // The pill styles go to the same item.
  shown.length = 0;
  vm.runInNewContext(code.replace('{ osd: true }', '{ osd: true, osdStyle: "vertical" }'), sandbox);
  assert.deepEqual(shown.map(function (x) { return x[1]; }), ['vertical', 'vertical', 'vertical']);
  assert.deepEqual(launched, []);
  // An item that cannot show the level leaves it to the app.
  ready = false; made.length = 0; shown.length = 0;
  vm.runInNewContext(code, sandbox);
  assert.deepEqual(launched, [60, 80], 'the app, once for each press');
  done();
});

step('an inactive filter restores the native volume bar even after the previous Dial item disappeared', function (done) {
  var volumeBar = { scale: 0, restartClosingTimer: function () {}, closeView: function () {} };
  var volumeView = { children: [volumeBar] };
  var orphan = { objectName: levelBar.COMPOSITOR_BAR, destroyed: false, volumeBar: volumeBar, lgHidden: true,
    hideLg: function () { this.lgHidden = false; }, destroy: function () { this.destroyed = true; } };
  volumeView.parent = { children: [volumeView, orphan] };
  var sandbox = vm.createContext({ views: { starfishVolume: volumeView } });
  var code = levelBar.filterShow('com.example.bar') + '\nvar value = {};\n' + levelBar.filterConfig();
  vm.runInContext(code, sandbox);
  assert.strictEqual(orphan.destroyed, true, 'a disabled fresh filter retires the old Dial');
  assert.strictEqual(volumeBar.scale, 1, 'an old filter that saved zero is repaired');
  volumeView.parent.children.pop();
  volumeBar.scale = 0;
  vm.runInContext('glasshouseDropBar()', sandbox);
  assert.strictEqual(volumeBar.scale, 1, 'the native bar is repaired even without an orphan to restore it');
  volumeBar.scale = 0.75;
  vm.runInContext('glasshouseDropBar()', sandbox);
  assert.strictEqual(volumeBar.scale, 0.75, 'a legitimate nonzero scale is untouched');
  done();
});

step('a speaker level is written to configd one at a time, only the latest waiting, and a non-number is refused', function (done) {
  var writes = [], answers = [];
  levelBar.init({ luna: function (uri, payload, cb) {
    assert.strictEqual(uri, 'com.webos.service.config/setConfigs');
    writes.push(payload.configs[levelBar.SPEAKER_KEY]);
    answers.push(cb);
  } });
  var results = [];
  levelBar.setSpeakerVolume('28', function (r) { results.push(r.ok); });
  levelBar.setSpeakerVolume(29.4, function (r) { results.push(r.ok); });
  levelBar.setSpeakerVolume('150', function (r) { results.push(r.ok); });
  levelBar.setSpeakerVolume('loud', function (r) { results.push(r.ok); });
  assert.deepEqual(results, [true, true, true, false]);
  assert.strictEqual(writes.length, 1, 'one write at a time');
  assert.strictEqual(writes[0].level, 28);
  assert.strictEqual(typeof writes[0].at, 'number');
  assert.strictEqual(writes[0].muted, false);
  answers[0]({ returnValue: true });
  assert.strictEqual(writes.length, 2, 'the latest level follows once the first is answered');
  assert.strictEqual(writes[1].level, 100, '29 was passed over, 150 is held to 100');
  answers[1]({ returnValue: true });
  assert.strictEqual(writes.length, 2, 'nothing more waits');
  levelBar.setSpeakerVolume(-5);
  assert.strictEqual(writes[2].level, -1, 'below 0 clears it');
  answers[2]({ returnValue: true });
  levelBar.setSpeakerVolume({ level: null, muted: true });
  assert.strictEqual(writes[3].level, null, 'unknown is not converted to zero');
  assert.strictEqual(writes[3].muted, true, 'the configd report keeps mute');
  answers[3]({ returnValue: true });
  levelBar.init({});
  levelBar.setSpeakerVolume(10, function (r) { assert.strictEqual(r.ok, false, 'no luna, no write'); done(); });
});

step('switched on, the filter draws a speaker level written just now, keeps an old one without drawing it, and makes the bar with no Brightness key set', function (done) {
  var shown = [], made = 0, subscribed = [];
  var volumeBar = { restartClosingTimer: function () {}, closeView: function () {} };
  var volumeView = { children: [volumeBar] };
  volumeView.parent = { children: [volumeView] };
  var sandbox = vm.createContext({
    console: console,
    JSON: JSON,
    Date: Date,
    applicationManager: { launch: function () { throw new Error('no app for a speaker level'); } },
    lunaCall: { subscribe: function (service, method, params, fn) { subscribed.push(JSON.parse(params).configNames); } },
    views: { starfishVolume: volumeView },
    Qt: { createQmlObject: function () { made++; return { show: function (level, style, which, mute) { shown.push([level, style, which, mute]); return true; } }; } }
  });
  var key = levelBar.SPEAKER_KEY;
  var payload = function (level, at, muted) { var c = {}; c[key] = { level: level, at: at, muted: muted }; return JSON.stringify({ configs: c }); };
  vm.runInContext(levelBar.filterShow('com.example.bar') + '\nvar value = { speakerBar: true };\n' + levelBar.filterConfig() + '\nfunction init() {\n' + levelBar.filterInit() + '\n}\ninit();', sandbox);
  assert.deepEqual(subscribed, [[key]], 'init subscribes to the speaker level');
  assert.strictEqual(made, 0, 'nothing made before a level arrives');
  sandbox.p = payload(30, Date.now() - levelBar.SPEAKER_FRESH_MS - 1000);
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  assert.strictEqual(made, 1, 'the bar is made for a speaker level');
  assert.deepEqual(shown, [], 'an old level is kept, not drawn');
  assert.strictEqual(vm.runInContext('glasshouseOsdBar.speakerLevel', sandbox), 30);
  assert.strictEqual(vm.runInContext('glasshouseOsdBar.volumeBar', sandbox), volumeBar, 'told LG\'s volume bar, whose exterior says the sound goes out over ARC');
  sandbox.p = payload(28, Date.now());
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  assert.deepEqual(shown, [[28, null, 'volume', false]], 'a level written just now is drawn as a volume, not a brightness style');
  sandbox.p = payload(null, Date.now(), true);
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  assert.deepEqual(shown[1], [-1, null, 'volume', true], 'a mute-only report still draws the Dial');
  assert.strictEqual(vm.runInContext('glasshouseOsdBar.speakerMuted', sandbox), true);
  vm.runInContext('var value = { speakerBar: true };\n' + levelBar.filterConfig(), sandbox);
  assert.strictEqual(vm.runInContext('glasshouseOsdBar', sandbox) !== null, true, 'a mute-only report keeps the bar without brightness keys');
  sandbox.p = payload(30, Date.now(), false);
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  assert.deepEqual(shown[shown.length - 1], [30, null, 'volume', false], 'unmute draws the new confirmed level');
  var before = shown.length;
  vm.runInContext('glasshouseSpeakerChanged("not json"); glasshouseSpeakerChanged({ configs: {} });', sandbox);
  assert.strictEqual(shown.length, before, 'a bad payload draws nothing');
  done();
});

step('switched off or cleared, the filter forgets the level and gives LG\'s bar back; a level read before the switch is used once it is on', function (done) {
  var made = [];
  var volumeBar = { scale: 1, restartClosingTimer: function () {}, closeView: function () {} };
  var volumeView = { children: [volumeBar] };
  volumeView.parent = { children: [volumeView] };
  var sandbox = vm.createContext({
    console: { warn: function () {}, log: console.log }, JSON: JSON, Date: Date,
    applicationManager: { launch: function () {} },
    lunaCall: { subscribe: function () {} },
    views: { starfishVolume: volumeView },
    Qt: { createQmlObject: function () {
      var bar = { hidden: 0, lgHidden: false, destroyed: 0, speakerLevel: -1, show: function () { return true; },
        hideLg: function (h) {
          if (!h && bar.lgHidden) { bar.hidden++; volumeBar.scale = 1; }
          bar.lgHidden = h;
        }, destroy: function () { bar.destroyed++; } };
      made.push(bar);
      return bar;
    } }
  });
  var key = levelBar.SPEAKER_KEY;
  var payload = function (level, at) { var c = {}; c[key] = { level: level, at: at }; return JSON.stringify({ configs: c }); };
  var config = function (value) { return 'var value = ' + JSON.stringify(value) + ';\n' + levelBar.filterConfig(); };
  vm.runInContext(levelBar.filterShow('com.example.bar'), sandbox);
  sandbox.p = payload(30, Date.now());
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  assert.strictEqual(made.length, 0, 'switched off (or not yet told), a level makes nothing');
  vm.runInContext(config({ speakerBar: true }), sandbox);
  assert.strictEqual(made.length, 1, 'the level read before the switch is used once it is on');
  assert.strictEqual(made[0].speakerLevel, 30);
  made[0].kind = 'brightness';
  made[0].lgHidden = true;
  volumeBar.scale = 0;
  sandbox.p = payload(-1, Date.now());
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  assert.strictEqual(made[0].speakerLevel, -1, 'a cleared level (sound no longer over ARC) gives LG\'s bar back');
  assert.strictEqual(volumeBar.scale, 1, 'leaving ARC restores LG even while brightness is showing');
  assert.strictEqual(vm.runInContext('glasshouseSpeakerLevel', sandbox), -1);
  sandbox.p = payload(31, Date.now());
  vm.runInContext('glasshouseSpeakerChanged(p);', sandbox);
  made[0].lgHidden = true;
  volumeBar.scale = 0;
  vm.runInContext(config({}), sandbox);
  assert.strictEqual(made[0].speakerLevel, -1, 'switched off, the level is forgotten');
  assert.strictEqual(made[0].hidden, 2, 'both leaving ARC and disabling Dial restore the native bar');
  assert.strictEqual(volumeBar.scale, 1, 'the native bar stays visible once Dial is disabled');
  assert.strictEqual(made[0].destroyed, 1);
  done();
});

step('over ARC the bar takes the place of LG\'s volume bar, and gives way to it otherwise', function (done) {
  var qml = levelBar.COMPOSITOR_BAR_QML;
  assert.ok(/property bool speakerOwns: !tvLevel && \(speakerLevel >= 0 \|\| speakerMuted\) && volumeBar !== null && volumeBar\.exterior === true/.test(qml));
  assert.ok(/onOpening: bar\.lgVolume\(false\); onOpened: bar\.lgVolume\(true\)/.test(qml), 'LG\'s volume bar goes through lgVolume');
  assert.ok(/onClosed: \{ arcFallback\.stop\(\); bar\.hideLg\(false\); \}/.test(qml), 'LG\'s bar gets its content back as it closes');
  var flat = qml.replace(/\n/g, ' ');
  assert.ok(/if \(!done\) \{ hideLg\(true\); show\(speakerLevel, null, "volume", speakerMuted\); \}/.test(flat), 'as LG\'s opens, its content is hidden and this one drawn');
  assert.ok(!/volumeBar\.closeView\(\); \}\s*'?,?\s*'?\s*else show\(speakerLevel/.test(flat), 'LG\'s bar is no longer closed against its own reopening');
  assert.ok(/volumeBar\.isOpen && !lgHidden\) volumeBar\.closeView\(\)/.test(flat), 'a hidden LG bar is left to close by itself');
  assert.ok(/lgScale = volumeBar\.scale === 0 \? 1 : volumeBar\.scale; volumeBar\.scale = 0;/.test(flat) && /else volumeBar\.scale = lgScale;/.test(flat), 'hides by scale and never saves a stranded zero as the original');
  assert.ok(/if \(!speakerOwns \|\| \(volumeStyle === "original" && \(speakerMuted \|\| speakerLevel < 0\)\)\) \{ hideLg\(false\); giveWay\(done\); return; \}/.test(flat), 'when ARC does not own it, opening the native bar also restores it');
  assert.ok(/onSpeakerOwnsChanged: if \(!speakerOwns\) hideLg\(false\)/.test(qml), 'releases on an output change before the next volume event');
  assert.ok(/Component\.onDestruction: \{ hideLg\(false\); hideLgMute\(false\); \}/.test(qml), 'teardown explicitly releases native UI');
  assert.ok(/onOpening: bar\.lgMute\(false\); onOpened: bar\.lgMute\(true\)/.test(qml), 'LG\'s own mute cue can show the ARC mute Dial');
  assert.ok(/if \(!speakerOwns \|\| volumeStyle !== "dial"\) \{ giveWay\(done\); return; \}/.test(flat), 'LG keeps its mute behaviour outside ARC');
  assert.ok(/text: bar\.muted \? "MUTE" : bar\.digits/.test(qml), 'mute replaces the number with the MUTE label');
  assert.ok(/color: bar\.muted \? "#ef4444" : "white"/.test(qml), 'the MUTE label is red');
  assert.ok(!/glasshouseMuteIcon/.test(qml), 'Dial does not draw a separate mute glyph');
  assert.ok(/source: bar\.img \+ "ic_speaker\.png"; visible: bar\.kind === "volume" && status === Image\.Ready/.test(qml), 'a volume shows LG\'s speaker where it loads');
  assert.ok(/visible: bar\.kind === "volume" && speakerImage\.status !== Image\.Ready/.test(qml), 'and a drawn one where it does not');
  assert.ok(/property real arcLevel: bar\.muted \? 0 : Math\.min/.test(qml), 'the Dial ring resets to zero when muted');
  assert.ok(!/\bcomponent \w+:/.test(qml), 'no inline component, which needs Qt 5.15');
  done();
});

step('a TV-managed Dial closes LG while hidden and ignores a late opened signal', function (done) {
  var qml = levelBar.COMPOSITOR_BAR_QML;
  var methods = qml.slice(qml.indexOf('    function closeWhileHidden('), qml.indexOf('    Connections { target: bar.volumeBar'));
  var volume = { isOpen: true, closes: 0, closeView: function () { this.closes++; this.isOpen = false; } };
  var mute = { isOpen: true, closes: 0, closeView: function () { this.closes++; this.isOpen = false; } };
  var scope = vm.createContext({
    tvLevel: true, kind: 'volume', mode: 'dial', dialVolumeVisible: false, originalMuteVisible: false, arcWaiting: false, arcFallback: { running: false }, arcMuteReply: { running: false },
    lgHidden: true, lgMuteHidden: true, volumeBar: volume, volumeMute: mute,
    speakerOwns: false, volumeStyle: 'dial', giveWay: function () {}
  });
  vm.runInContext('function hideLg(hide) { lgHidden = hide; } function hideLgMute(hide) { lgMuteHidden = hide; }\n' + methods, scope);
  vm.runInContext('finishFade(); lgVolume(true); lgMute(true);', scope);
  assert.strictEqual(volume.closes, 1);
  assert.strictEqual(mute.closes, 1);
  assert.strictEqual(scope.lgHidden, true, 'volume stays hidden until closed or a new opening');
  assert.strictEqual(scope.lgMuteHidden, true, 'so does mute');
  vm.runInContext('lgVolume(false); lgMute(false);', scope);
  assert.strictEqual(scope.lgHidden, false, 'a new native opening gets the volume bar back');
  assert.strictEqual(scope.lgMuteHidden, false, 'a new mute opening gets its icon back too');
  vm.runInContext('tvLevel = false; lgHidden = true; lgMuteHidden = true; finishFade();', scope);
  assert.strictEqual(scope.lgHidden, false, 'ARC still uses the existing fade release');
  assert.strictEqual(scope.lgMuteHidden, false);
  assert.strictEqual(volume.closes, 1, 'the non-ARC close path did not run again');
  done();
});

step('original ARC draws its own confirmed mute without requiring an LG mute view', function (done) {
  var qml = levelBar.COMPOSITOR_BAR_QML;
  var methods = qml.slice(qml.indexOf('    function closeWhileHidden('), qml.indexOf('    Connections { target: bar.volumeBar'));
  var show = qml.slice(qml.indexOf('    function show('), qml.indexOf('    function hide('));
  var timer = { running: false, start: function () { this.running = true; }, stop: function () { this.running = false; } };
  var volume = { exterior: true, isOpen: true, closes: 0, closeView: function () { this.isOpen = false; this.closes++; } };
  var scope = vm.createContext({
    tvLevel: false, volumeStyle: 'original', kind: 'volume', mode: 'lg', opacity: 1,
    lgHidden: true, lgMuteHidden: false, volumeBar: volume, volumeMute: null,
    arcWaiting: false, arcKeyTicket: { stop: function () {} },
    arcFallback: { running: true, stop: function () { this.running = false; } }, arcMuteReply: timer, arcMuteExpected: false,
    clears: 0, speakerOwns: true, speakerMuted: false, speakerLevel: 24, originalMuteVisible: false,
    arcMuteNativeSeen: false, arcMuteWaitExpired: false, arcMuteNativeFallback: false, arcMuteHeldDisplay: false, arcMuteShownFromNative: false,
    giveWay: function () {}, fade: { stop: function () {} }, hold: { stop: function () {}, restart: function () {} }
  });
  vm.runInContext('function clearVolume() { opacity = 0; clears++; finishFade(); } function hideLg(h) { lgHidden = h; } function hideLgMute(h) { lgMuteHidden = h; }\n' + methods + '\n' + show, scope);
  vm.runInContext('armArcMute(true); lgVolume(false); show(24, null, "volume", false);', scope);
  assert.strictEqual(scope.opacity, 1, 'keep a visible volume bar until mute is confirmed');
  assert.strictEqual(scope.mode, 'lg', 'a stale reply does not replace the existing display');
  assert.strictEqual(scope.clears, 0, 'there is no blank frame between level and mute');
  assert.strictEqual(volume.closes, 0, 'we do not close LG volume while waiting for mute');
  assert.strictEqual(timer.running, true);
  assert.strictEqual(scope.arcFallback.running, false, 'mute cancels any remaining first-volume fallback');
  vm.runInContext('show(-1, null, "volume", true);', scope);
  assert.strictEqual(scope.mode, 'lgmute', 'confirmed mute alone selects the standalone badge');
  assert.strictEqual(scope.opacity, 1);
  assert.strictEqual(scope.muted, true);
  assert.strictEqual(timer.running, false);
  assert.strictEqual(volume.closes, 0, 'still does not depend on closing LG volume');
  assert.ok(/objectName: "glasshouseOriginalMute"\s+visible: bar.mode === "lgmute"/.test(qml));
  vm.runInContext('stopArcMute(); opacity = 0; mode = "lg"; lgHidden = false; speakerMuted = false; armArcMute(); lgVolume(false);', scope);
  assert.strictEqual(scope.lgHidden, true, 'a mute pressed after the dial has gone does not reveal a volume bar');
  assert.strictEqual(scope.opacity, 0);
  vm.runInContext('show(24, null, "volume", true);', scope);
  assert.strictEqual(scope.mode, 'lgmute');
  assert.strictEqual(scope.opacity, 1);
  done();
});

step('only one ARC mute popup is used, whether LG or the CEC badge wins', function (done) {
  var qml = levelBar.COMPOSITOR_BAR_QML;
  var methods = qml.slice(qml.indexOf('    function hideLgMute('), qml.indexOf('    Connections { target: bar.volumeBar'));
  var show = qml.slice(qml.indexOf('    function show('), qml.indexOf('    function hide('));
  function fixture(withMute) {
    var timer = { running: false, start: function () { this.running = true; }, stop: function () { this.running = false; } };
    var nativeMute = withMute ? { scale: 0.8, isOpen: false } : null;
    var scope = vm.createContext({
      tvLevel: false, volumeStyle: 'original', kind: 'volume', mode: 'lg', opacity: 0,
      lgHidden: false, lgMuteHidden: false, lgScale: 1, lgMuteScale: 1, volumeBar: null, volumeMute: nativeMute,
      arcWaiting: false, arcKeyTicket: { stop: function () {} },
      arcFallback: { running: false, stop: function () {} }, arcMuteReply: timer, arcMuteExpected: false,
      arcMuteNativeSeen: false, arcMuteWaitExpired: false, arcMuteNativeFallback: false, arcMuteHeldDisplay: false, arcMuteShownFromNative: false,
      speakerOwns: true, speakerMuted: false, speakerLevel: 24, originalMuteVisible: false,
      giveWay: function () {}, fade: { stop: function () {} }, hold: { stop: function () {}, restart: function () {} }
    });
    vm.runInContext('function clearVolume() { opacity = 0; finishFade(); }\n' + methods + '\n' + show, scope);
    return { scope: scope, nativeMute: nativeMute };
  }
  var early = fixture(true);
  vm.runInContext('armArcMute(true); volumeMute.isOpen = true; lgMute(false);', early.scope);
  assert.strictEqual(early.nativeMute.scale, 0, 'LG cannot flash first during the CEC wait');
  assert.strictEqual(early.scope.mode, 'lgmute', 'an actual LG mute-opening event shows our icon immediately');
  assert.strictEqual(early.scope.opacity, 1, 'no blank while waiting for a receiver reply');
  vm.runInContext('volumeMute.scale = 0.8; lgMute(true); show(24, null, "volume", false);', early.scope);
  assert.strictEqual(early.scope.mode, 'lgmute', 'an old unmuted CEC report cannot erase the icon');
  assert.strictEqual(early.nativeMute.scale, 0, 'a native opened animation cannot bring the first badge back');
  vm.runInContext('speakerMuted = true; show(24, null, "volume", true);', early.scope);
  assert.strictEqual(early.scope.mode, 'lgmute', 'CEC confirms the existing Glasshouse badge instead of redrawing it');
  vm.runInContext('opacity = 0; finishFade();', early.scope);
  assert.strictEqual(early.nativeMute.scale, 0, 'the fading Glasshouse badge does not reveal a second one');
  vm.runInContext('volumeMute.isOpen = false; lgMuteClosed();', early.scope);
  assert.strictEqual(early.nativeMute.scale, 0.8, 'native scale is restored on close');

  var slow = fixture(true);
  vm.runInContext('opacity = 1; armArcMute(true); volumeMute.isOpen = true; arcMuteReply.stop(); finishArcMuteWait();', slow.scope);
  assert.strictEqual(slow.nativeMute.scale, 0.8, 'show the LG badge if the real report did not arrive in time');
  assert.strictEqual(slow.scope.opacity, 0, 'the old volume is cleared at the handoff, not before it');
  vm.runInContext('speakerMuted = true; show(24, null, "volume", true);', slow.scope);
  assert.strictEqual(slow.scope.opacity, 0, 'do not replace the native fallback with a second badge');

  var noNative = fixture(false);
  vm.runInContext('armArcMute(true); arcMuteReply.stop(); finishArcMuteWait(); speakerMuted = true; show(24, null, "volume", true);', noNative.scope);
  assert.strictEqual(noNative.scope.mode, 'lgmute', 'a late confirmation still shows the sole badge if LG never opened');
  assert.strictEqual(noNative.scope.opacity, 1);
  done();
});

step('keeps an ARC wait separate from a level and only arms it while ARC is enabled', function (done) {
  var native = { restartClosingTimer: function () {}, closeView: function () {} };
  var view = { children: [native] };
  view.parent = { children: [view] };
  var starts = 0, stops = 0, shown = [];
  var bar = { armArcVolume: function () { starts++; }, hideLg: function () {},
    stopArcWait: function () { this.arcWaiting = false; stops++; },
    show: function (level) { shown.push(level); }, destroy: function () {} };
  var scope = vm.createContext({ Date: Date, views: { starfishVolume: view }, Qt: { createQmlObject: function () { return bar; } } });
  vm.runInContext(levelBar.filterShow('com.example.bar') + '\nvar value = {speakerBar: true};\n' + levelBar.filterConfig(), scope);
  var payload = function (v) { var configs = {}; configs[levelBar.SPEAKER_KEY] = v; return {configs:configs}; };
  scope.data = payload({ level: -1, waitArc: true });
  vm.runInContext('glasshouseSpeakerChanged(data)', scope);
  assert.strictEqual(bar.arcWaiting, true);
  assert.deepEqual(shown, [], 'selecting ARC itself draws nothing');
  vm.runInContext('glasshouseArmArcVolume()', scope);
  assert.strictEqual(starts, 1);
  scope.data = payload({ level: 24, at: Date.now() });
  vm.runInContext('glasshouseSpeakerChanged(data); glasshouseArmArcVolume()', scope);
  assert.deepEqual(shown, [24], 'only a confirmed report draws a number');
  assert.strictEqual(starts, 1);
  assert.ok(stops > 0);
  vm.runInContext('value = {};\n' + levelBar.filterConfig(), scope);
  scope.data = payload({ level: -1, waitArc: true });
  vm.runInContext('glasshouseSpeakerChanged(data); glasshouseArmArcVolume()', scope);
  assert.strictEqual(starts, 1, 'ARC disabled keeps native behavior');
  done();
});

next();
