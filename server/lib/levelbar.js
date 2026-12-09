/*
 * lib/levelbar.js - what the level bar of a Brightness key shows, and where it gets it
 *
 * A Brightness key (lib/remotekeys.js) opens the input bar's app
 * (assets/inputbar-app) with the level it has set, and the app's page asks the
 * server for the panel's level every 120 ms while the key is held. This module
 * answers those asks and holds what the bar's two styles need.
 *
 * The level: each luna call is a fork and exec of luna-send, so the answer
 * comes from a subscription to the settings service's backlight, one
 * long-lived luna-send started by the first ask and stopped idleMs after the
 * last. Until the subscription has answered, or after it has closed, the ask
 * is made of the settings service itself.
 *
 * The style, 'lg' (a vertical bar at the right edge, laid out like the TV's
 * own volume bar), 'horizontal' (a pill low on the screen), 'vertical' (the same
 * pill upright at the right edge) or 'none' (no bar: the keys change the
 * brightness and show nothing), is read through the function remotekeys.js
 * gives, at most every STYLE_CACHE_MS.
 *
 * It also gives the part of the key filter that opens the bar, which the
 * filter's own source (remotekeys.js's filterSource) places in itself. On
 * webOS 10 and below the filter runs inside the compositor, so every style is
 * drawn there as a QML item beside LG's own volume bar (COMPOSITOR_BAR_QML),
 * made once and then only shown and hidden as LG's is: no app is launched for a
 * press. The bar's app is the fallback where the item cannot be made.
 *
 * Strict ES5: runs on node 0.12.
 */
var STYLES = ['lg', 'horizontal', 'vertical', 'none'];
// A speaker's confirmed level and mute state, { level, muted, at }, for the filter to draw.
var SPEAKER_KEY = 'glasshouse.speakerVolume';
// configd keeps the value across restarts: one written longer ago than this is kept as the speaker's level, not drawn.
var SPEAKER_FRESH_MS = 4000;
var BACKLIGHT_IDLE_MS = 30000;
var STYLE_CACHE_MS = 2000;

var lunaFn = null;
var SubscriptionCtor = null; // luna.Subscription
var readStyleFn = function () { return 'lg'; };
var idleMs = BACKLIGHT_IDLE_MS;

var sub = null;
var level = -1;              // -1: not known
var idleTimer = null;
var styleCache = { value: 'lg', at: 0 };
/** @type {{level: (number|null), muted: boolean, waitArc?: boolean, tv?: {label: string, draw: boolean, max?: number}}|null} */
var speakerNext = null;      // the level waiting to be written, null: none
var speakerWriting = false;

/*
 * opts.luna: the function that calls a luna service, opts.subscription:
 * luna.Subscription, opts.readStyle: () => 'lg' | 'horizontal' | 'vertical' | 'none' as kept,
 * opts.idleMs: how long the subscription stays after the last ask.
 */
function init(opts) {
  opts = opts || {};
  stop();
  lunaFn = opts.luna || null;
  SubscriptionCtor = opts.subscription || null;
  readStyleFn = typeof opts.readStyle === 'function' ? opts.readStyle : function () { return 'lg'; };
  idleMs = typeof opts.idleMs === 'number' ? opts.idleMs : BACKLIGHT_IDLE_MS;
  styleCache.at = 0;
}

function isStyle(value) {
  return STYLES.indexOf(value) !== -1;
}

// The style changed: the next ask reads it again.
function forgetStyle() {
  styleCache.at = 0;
}

function styleForAsk() {
  var now = Date.now();
  if (now - styleCache.at > STYLE_CACHE_MS || now < styleCache.at) styleCache = { value: readStyleFn(), at: now };
  return styleCache.value;
}

function stop() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (sub) { sub.stop(); sub = null; }
  level = -1;
}

function backlightMessage(r) {
  var n = r && r.returnValue !== false && r.settings ? Math.round(parseFloat(r.settings.backlight)) : NaN;
  level = isNaN(n) ? -1 : n;
}

function watch() {
  if (!SubscriptionCtor) return;
  if (!sub) {
    sub = new SubscriptionCtor('com.webos.settingsservice/getSystemSettings',
      { category: 'picture', keys: ['backlight'], subscribe: true }, null,
      { message: backlightMessage, close: function () { level = -1; } });
    sub.start();
  }
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(stop, idleMs);
  if (idleTimer.unref) idleTimer.unref();
}

/*
 * An external speaker's level (a receiver or soundbar on ARC whose level the
 * TV does not follow), from lib/speakerbar.js, for the filter to draw on the
 * compositor's bar; -1 clears it and null means the volume is unknown. Mute
 * is independent of the level, since a receiver can report mute alone.
 * One luna-send runs at a time and only the latest report waits. cb({ ok }).
 */
function setSpeakerVolume(value, cb) {
  cb = cb || function () {};
  var report = value && typeof value === 'object' ? value : { level: value, muted: false };
  var n = report.level === null ? null : Math.round(parseFloat(report.level));
  if (!lunaFn || (n !== null && !isFinite(n))) return cb({ ok: false });
  var level = n === null ? null : (n < 0 ? -1 : Math.min(100, n));
  speakerNext = { level: level, muted: level !== -1 && report.muted === true };
  if (level === -1 && report.waitArc === true) speakerNext.waitArc = true;
  if (level !== -1 && report.tv && typeof report.tv.label === 'string') {
    speakerNext.tv = { label: report.tv.label.slice(0, 80), draw: report.tv.draw === true };
    if (typeof report.tv.max === 'number' && isFinite(report.tv.max) && report.tv.max > 0) speakerNext.tv.max = report.tv.max;
  }
  if (!speakerWriting) writeSpeaker();
  cb({ ok: true });
}

function writeSpeaker() {
  if (speakerNext === null) { speakerWriting = false; return; }
  var configs = {};
  configs[SPEAKER_KEY] = { level: speakerNext.level, muted: speakerNext.muted, at: Date.now() };
  if (speakerNext.tv) configs[SPEAKER_KEY].tv = speakerNext.tv;
  if (speakerNext.waitArc) configs[SPEAKER_KEY].waitArc = true;
  speakerNext = null;
  speakerWriting = true;
  lunaFn('com.webos.service.config/setConfigs', { configs: configs }, function (r) {
    if (!r || !r.returnValue) console.error('levelbar: could not write ' + SPEAKER_KEY);
    writeSpeaker();
  });
}

// The current picture mode's brightness and the bar's style, for the bar's page to follow while a key is held. cb({ ok, level, style }).
function getBrightness(cb) {
  if (!lunaFn) return cb({ ok: false });
  watch();
  if (level >= 0) return cb({ ok: true, level: level, style: styleForAsk() });
  lunaFn('com.webos.service.settings/getSystemSettings', { category: 'picture', keys: ['backlight'] }, function (r) {
    var n = r && r.settings ? parseFloat(r.settings.backlight) : NaN;
    cb(isNaN(n) ? { ok: false } : { ok: true, level: Math.round(n), style: styleForAsk() });
  });
}

/*
 * The level bar as a QML item in the compositor, made once and then only shown
 * and hidden, as LG's own volume bar is: no app is launched for a press. It has
 * four looks, chosen by the style and by what this TV has:
 *
 *   lg       LG's volume bar (WebOSCompositor's views/volume/StarfishVolume.qml
 *            and the "volume" block of StarfishDefaultSettings.qml): sizes at
 *            1920x1080 scaled to the screen, LG's own track, fill and arrow
 *            pictures read from the TV at run time, the level in LG Smart UI 85
 *            at its normal weight (LG sets the family as its language-style.js
 *            gives it, and no weight) with a shadow, a 150 ms fade and 1.5 s on
 *            screen. Used where every one of the pictures loads and the
 *            compositor's volume view holds LG's volume bar.
 *   lgdrawn  The same layout drawn with shapes (a tube 18 x 552 with a 1 px
 *            outline, a fill, + and -), where LG's pictures are not there.
 *   h, v     The pill, low on the screen and upright at the right edge, as the
 *            bar's app draws them (assets/inputbar-app).
 *
 * The sun is drawn in all of them, as LG has no picture of one: about as big
 * as LG's speaker in ic_speaker.png, 38 across with 3 wide strokes.
 *
 * show(level, style) returns true once it has drawn the level, so the filter
 * opens the bar's app only where the item could not be made. Where the look is
 * at the right edge, showing it closes LG's volume bar early, and LG's volume
 * bar or mute icon opening keeps this one drawn until LG's has faded in under
 * it and then fades it out, so the track stays drawn throughout; LG's mute icon
 * is never closed, as it stays while the TV is muted and LG shows it again only
 * at the next volume change.
 */
var COMPOSITOR_BAR = 'glasshouseBrightnessBar';

/*
 * A speaker drawn as a cone and two waves in a square of the given width, for
 * where this webOS has no ic_speaker.png, and for the pill's white icons. A
 * plain Canvas, written out where it is used: inline components need Qt 5.15.
 */
function drawnSpeaker(indent, width, color, visible) {
  return [
    'Canvas {',
    '    anchors.centerIn: parent',
    '    width: ' + width,
    '    height: width',
    '    visible: ' + visible,
    '    onWidthChanged: requestPaint()',
    '    onPaint: {',
    '        var c = getContext("2d"), u = width / 38;',
    '        c.reset();',
    '        c.fillStyle = "' + color + '";',
    '        c.beginPath(); c.moveTo(4 * u, 14 * u); c.lineTo(11 * u, 14 * u); c.lineTo(20 * u, 6 * u);',
    '        c.lineTo(20 * u, 32 * u); c.lineTo(11 * u, 24 * u); c.lineTo(4 * u, 24 * u); c.closePath(); c.fill();',
    '        c.strokeStyle = "' + color + '"; c.lineWidth = 3 * u; c.lineCap = "round";',
    '        c.beginPath(); c.arc(21 * u, 19 * u, 7 * u, -Math.PI / 4, Math.PI / 4); c.stroke();',
    '        c.beginPath(); c.arc(21 * u, 19 * u, 13 * u, -Math.PI / 4, Math.PI / 4); c.stroke();',
    '    }',
    '}'
  ].map(function (line) { return indent + line; });
}

var COMPOSITOR_BAR_QML = [
  'import QtQuick 2.4',
  'import QtGraphicalEffects 1.0',
  'Item {',
  '    id: bar',
  '    objectName: "glasshouseBrightnessBar"',
  '    anchors.fill: parent',
  '    enabled: false',
  '    opacity: 0',
  '    visible: opacity > 0',
  '    // The screen in units of 1920 x 1080, as LG scales its own views.',
  '    property real s: width > 0 ? width / 1920 : 1',
  '    // LG\'s imagePath: its 4k and qhd pictures at exactly 2 and 4/3, the 1080p ones otherwise.',
  '    property string img: "file:///usr/lib/qml/WebOSCompositor/images/" + (Math.abs(s - 2) < 0.000001 ? "4k/" : Math.abs(s - 4 / 3) < 0.000001 ? "qhd/" : "")',
  '    property int level: 0',
  '    // lg/lgdrawn/lgmute: LG layouts; h and v: brightness pills; dial: speaker level.',
  '    property string mode: "lg"',
  '    property string digits: String(level)',
  '    property var digitWidths: [51, 39, 48, 49, 50, 48, 51, 45, 51, 51]',
  '    property var iconMargins: [18, 81, 131, 171]',
  '    property string family: "\\"LG Smart UI\\",\\"LG Smart UI Dingbat\\""',
  '    // LG\'s volume bar and mute icon (StarfishVolume, StarfishVolumeMute), set by the filter.',
  '    property Item volumeBar: null',
  '    property Item volumeMute: null',
  '    property url nativeMuteImage: ""',
  '    // brightness: a Brightness key\'s level, with the sun; volume: an external speaker\'s level, pushed from outside, with LG\'s speaker.',
  '    property string kind: "brightness"',
  '    // The external speaker\'s last level pushed (-1: none). LG\'s volume bar (not its',
  '    // view, which has no such property) is exterior while the sound goes out over ARC or optical.',
  '    property int speakerLevel: -1',
  '    property bool speakerMuted: false',
  '    property bool muted: false',
  '    property string volumeStyle: "dial"',
  '    property string speakerLabel: "HDMI ARC"',
  '    property bool tvLevel: false',
  '    property bool arcWaiting: false',
  '    property bool arcWaitSpent: false',
  '    property bool arcMuteExpected: false',
  '    property bool waitingForOriginalArcMute: arcMuteReply.running && arcMuteExpected',
  '    property bool arcMuteNativeSeen: false',
  '    property bool arcMuteWaitExpired: false',
  '    property bool arcMuteNativeFallback: false',
  '    property bool arcMuteHeldDisplay: false',
  '    property bool arcMuteShownFromNative: false',
  '    property real speakerMax: 100',
  '    property bool dialVolumeVisible: opacity > 0 && kind === "volume" && mode === "dial"',
  '    property bool originalMuteVisible: opacity > 0 && kind === "volume" && mode === "lgmute"',
  '    onOpacityChanged: if (opacity <= 0) finishFade()',
  '    property bool speakerOwns: !tvLevel && (speakerLevel >= 0 || speakerMuted) && volumeBar !== null && volumeBar.exterior === true',
  '    // Whether every picture of LG\'s bar loaded from this TV.',
  '    property bool ready: trackImage.status === Image.Ready && fillImage.status === Image.Ready && capTop.status === Image.Ready &&',
  '                         capBottom.status === Image.Ready && arrowUp.status === Image.Ready && arrowDown.status === Image.Ready',
  '    // LG\'s pictures are used where they all loaded and the compositor\'s volume view is LG\'s: that is where this layout comes from.',
  '    property bool nativeLook: ready && volumeBar !== null',
  '    // The pill low on the screen does not meet LG\'s volume bar; the other looks are at its place.',
  '    property bool rightEdge: mode !== "h"',
  '    function show(value, style, which, mute) {',
  '        if (which === "volume" && volumeStyle === "original") {',
  '            if (arcMuteReply.running && (mute === true) !== arcMuteExpected) return false;',
  '            if (mute === true && !tvLevel) {',
  '                if (arcMuteNativeFallback || arcMuteShownFromNative) { arcMuteReply.stop(); return true; }',
  '                return showOriginalArcMute(false);',
  '            }',
  '            if (value < 0) return false;',
  '            stopArcMute();',
  '        }',
  '        kind = which === "volume" ? "volume" : "brightness";',
  '        muted = kind === "volume" && mute === true;',
  '        mode = kind === "volume" && volumeStyle === "dial" ? "dial" : (style === "horizontal" ? "h" : style === "vertical" ? "v" : (nativeLook ? "lg" : "lgdrawn"));',
  '        level = Math.max(0, Math.min(100, Math.round(value)));',
  '        fade.stop();',
  '        opacity = 1;',
  '        hold.restart();',
  '        if (kind === "volume" && tvLevel && volumeBar && volumeBar.isOpen) hideLg(true);',
  '        if (dialVolumeVisible && muted && volumeMute && volumeMute.isOpen) hideLgMute(true);',
  '        if (!muted) hideLgMute(false);',
  '        if (rightEdge && volumeBar && volumeBar.isOpen && !lgHidden) volumeBar.closeView();',
  '        return true;',
  '    }',
  '    function hide() { hold.stop(); fade.start(); }',
  '    function clearVolume() { hold.stop(); fade.stop(); opacity = 0; }',
  '    // Drawn over LG\'s volume view: fading both at once would leave the track at',
  '    // three quarters for a moment, so this one stays until LG\'s has faded in',
  '    // underneath (opened), then fades out over it. Restarting hold on opening',
  '    // keeps it from sticking on screen if opened never arrives.',
  '    function giveWay(done) {',
  '        if (!rightEdge || opacity <= 0) return;',
  '        if (done) { hold.stop(); fade.start(); }',
  '        else hold.restart();',
  '    }',
  '    // Over ARC LG\'s volume bar shows only the level the speaker first reported, so while a',
  '    // speaker level has been pushed this one takes its place. LG opens its bar again on every',
  '    // volume update, so closing it only races it: it is shrunk to nothing as it opens, and put',
  '    // back as it closes. Its open animation fades its content\'s opacity back to 1, so opacity',
  '    // would not hold; nothing of LG\'s sets its scale.',
  '    property bool lgHidden: false',
  '    property real lgScale: 1',
  '    // A reloaded filter can find a cached LG item left at zero by an older copy.',
  '    onVolumeBarChanged: if (volumeBar && volumeBar.scale === 0 && !lgHidden) volumeBar.scale = 1',
  '    onSpeakerOwnsChanged: if (!speakerOwns) hideLg(false)',
  '    Component.onDestruction: { hideLg(false); hideLgMute(false); }',
  '    property bool lgMuteHidden: false',
  '    property real lgMuteScale: 1',
  '    onVolumeMuteChanged: if (volumeMute && volumeMute.scale === 0 && !lgMuteHidden) volumeMute.scale = 1',
  '    function hideLgMute(hide) {',
  '        if (!volumeMute) return;',
  '        if (hide === lgMuteHidden) { if (hide && volumeMute.scale !== 0) volumeMute.scale = 0; return; }',
  '        if (hide) { lgMuteScale = volumeMute.scale === 0 ? 1 : volumeMute.scale; volumeMute.scale = 0; }',
  '        else volumeMute.scale = lgMuteScale;',
  '        lgMuteHidden = hide;',
  '    }',
  '    function hideLg(hide) {',
  '        if (!volumeBar || hide === lgHidden) return;',
  '        if (hide) { lgScale = volumeBar.scale === 0 ? 1 : volumeBar.scale; volumeBar.scale = 0; }',
  '        else volumeBar.scale = lgScale;',
  '        lgHidden = hide;',
  '    }',
  // On TV-controlled outputs the stock popup may outlive the Dial. Ask it
  // to close while still hidden: restoring scale now would reveal its tail.
  '    function closeWhileHidden(item) {',
  '        if (item && item.isOpen && typeof item.closeView === "function") item.closeView();',
  '    }',
  '    function finishFade() {',
  '        if (arcMuteReply.running) return;',
  '        if (mode === "lgmute") {',
  '            if (lgHidden) closeWhileHidden(volumeBar);',
  '            return;',
  '        }',
  '        if (tvLevel && kind === "volume" && mode === "dial") {',
  '            if (lgHidden) closeWhileHidden(volumeBar);',
  '            if (lgMuteHidden) closeWhileHidden(volumeMute);',
  '            return;',
  '        }',
  '        hideLg(false);',
  '        hideLgMute(false);',
  '    }',
  // A press can open an LG volume view with the previous number before the
  // ARC receiver reports mute. Suppress it briefly, but never use the key
  // itself (or a stale reply for the opposite state) to draw a mute icon.
  '    function armArcMute(newPress) {',
  '        if (tvLevel || volumeStyle !== "original" || (!arcWaiting && !speakerOwns) || arcMuteReply.running) return;',
  '        if (!newPress && arcMuteWaitExpired) return;',
  '        stopArcMute();',
  '        arcKeyTicket.stop();',
  '        arcFallback.stop();',
  '        arcMuteExpected = !speakerMuted;',
  '        arcMuteReply.start();',
  '        if (arcMuteExpected) hideLgMute(true);',
  '        arcMuteHeldDisplay = kind === "volume" && opacity > 0;',
  '        if (arcMuteHeldDisplay) { hold.stop(); fade.stop(); }',
  '    }',
  '    function stopArcMute() {',
  '        arcMuteReply.stop();',
  '        arcMuteNativeSeen = false;',
  '        arcMuteWaitExpired = false;',
  '        arcMuteNativeFallback = false;',
  '        arcMuteHeldDisplay = false;',
  '        arcMuteShownFromNative = false;',
  '    }',
  // If LG actually opened mute and CEC was late, reveal LG once and do not
  // replace it with a second badge when that report eventually reaches us.
  '    function finishArcMuteWait() {',
  '        arcMuteWaitExpired = true;',
  '        if (arcMuteShownFromNative) return;',
  '        arcMuteNativeFallback = arcMuteExpected && (arcMuteNativeSeen || (volumeMute !== null && volumeMute.isOpen === true));',
  '        var held = arcMuteHeldDisplay;',
  '        arcMuteHeldDisplay = false;',
  '        if (arcMuteNativeFallback && held && kind === "volume" && opacity > 0) clearVolume();',
  '        else if (held && kind === "volume" && opacity > 0) hold.restart();',
  '        if (!originalMuteVisible) {',
  '            if (!held || arcMuteNativeFallback) hideLg(false);',
  '            hideLgMute(false);',
  '        }',
  '    }',
  '    function lgMuteClosed() {',
  '        if (arcMuteReply.running) arcMuteNativeSeen = false;',
  '        hideLgMute(false);',
  '    }',
  '    function showOriginalArcMute(fromNative) {',
  '        if (fromNative) arcMuteShownFromNative = true;',
  '        else arcMuteReply.stop();',
  '        kind = "volume";',
  '        muted = true;',
  '        mode = "lgmute";',
  '        if (volumeBar && volumeBar.isOpen) hideLg(true);',
  '        arcMuteHeldDisplay = false;',
  '        if (volumeMute) hideLgMute(true);',
  '        fade.stop();',
  '        opacity = 1;',
  '        hold.restart();',
  '        return true;',
  '    }',
  // Only a real, forwarded volume key can arm the first ARC wait. There is
  // no placeholder Dial or guessed number, and system output notices are
  // unaffected. Once spent, a slow receiver keeps native feedback until it
  // reports; repeated presses cannot keep that first popup hidden.
  '    function armArcVolume() {',
  '        if (arcWaiting && !arcWaitSpent) arcKeyTicket.restart();',
  '    }',
  '    function stopArcWait(keepHidden) {',
  '        var waiting = arcFallback.running;',
  '        arcKeyTicket.stop();',
  '        arcFallback.stop();',
  '        arcWaiting = false;',
  '        arcWaitSpent = false;',
  '        if (waiting && !keepHidden) hideLg(false);',
  '    }',
  '    function lgVolume(done) {',
  '        if (arcMuteReply.running || originalMuteVisible) {',
  '            if (!done && volumeBar && volumeBar.exterior === true) hideLg(true);',
  '            return;',
  '        }',
  '        if (arcFallback.running) return;',
  '        if (!done && arcWaiting && !arcWaitSpent && arcKeyTicket.running && volumeBar && volumeBar.exterior === true) {',
  '            arcKeyTicket.stop();',
  '            arcWaitSpent = true;',
  '            hideLg(true);',
  '            arcFallback.start();',
  '            return;',
  '        }',
  '        if (mode === "lgmute" && lgHidden && done) return;',
  '        if (tvLevel && dialVolumeVisible) { if (!done) hideLg(true); return; }',
  // A late opened signal belongs to the suppressed view. A new opening may
  // proceed normally if it never sent closed (e.g. an unchanged level).
  '        if (tvLevel && lgHidden && done) return;',
  '        if (!speakerOwns || (volumeStyle === "original" && (speakerMuted || speakerLevel < 0))) { hideLg(false); giveWay(done); return; }',
  '        if (!done) { hideLg(true); show(speakerLevel, null, "volume", speakerMuted); }',
  '    }',
  '    function lgMute(done) {',
  '        if (!tvLevel && volumeStyle === "original" && (speakerOwns || arcWaiting)) {',
  '            if (!done && !speakerMuted) armArcMute(false);',
  '            if (arcMuteReply.running && arcMuteExpected) {',
  '                arcMuteNativeSeen = true;',
  '                hideLgMute(true);',
  // LG's mute-opening signal is the same early cue used by Dial. It is not
  // a state guess on the key. Keep the guard so a stale unmuted CEC reply
  // cannot remove the icon while waiting for the actual receiver update.
  '                if (!arcMuteShownFromNative) showOriginalArcMute(true);',
  '            } else if (originalMuteVisible || (mode === "lgmute" && speakerMuted)) {',
  '                hideLgMute(true);',
  '            } else if (arcMuteWaitExpired && arcMuteExpected && !speakerMuted) {',
  '                arcMuteNativeFallback = true;',
  '                if (kind === "volume" && opacity > 0) clearVolume();',
  '                hideLgMute(false);',
  '            }',
  '            return;',
  '        }',
  '        if (tvLevel && dialVolumeVisible && muted) { if (!done) hideLgMute(true); return; }',
  '        if (tvLevel && lgMuteHidden) { if (done) return; hideLgMute(false); }',
  '        if (!speakerOwns || volumeStyle !== "dial") { giveWay(done); return; }',
  '        if (!done) { hideLgMute(true); show(speakerLevel, null, "volume", true); }',
  '    }',
  '    Connections { target: bar.volumeBar; ignoreUnknownSignals: true; onOpening: bar.lgVolume(false); onOpened: bar.lgVolume(true); onClosed: { arcFallback.stop(); bar.hideLg(false); } }',
  '    Connections { target: bar.volumeMute; ignoreUnknownSignals: true; onOpening: bar.lgMute(false); onOpened: bar.lgMute(true); onClosed: bar.lgMuteClosed() }',
  '    Timer { id: arcKeyTicket; interval: 250 }',
  '    Timer { id: arcFallback; interval: 550; onTriggered: bar.hideLg(false) }',
  '    Timer { id: arcMuteReply; interval: 550; onTriggered: bar.finishArcMuteWait() }',
  '    Timer { id: hold; interval: bar.mode === "h" || bar.mode === "v" ? 1600 : 1500; onTriggered: fade.start() }',
  '    NumberAnimation { id: fade; target: bar; property: "opacity"; to: 0; duration: 150 }',
  '    Text { id: widest; visible: false; text: "000"; font.family: bar.family; font.pixelSize: 36 * bar.s; font.weight: Font.Medium }',
  '',
  '    // LG\'s layout: the track at the right edge with + above and - below, the sun and the number to its left.',
  '    Item {',
  '        id: indicator',
  '        anchors.fill: parent',
  '        visible: bar.mode === "lg" || bar.mode === "lgdrawn"',
  '        // The box of LG\'s track picture: 36 x 570, the tube 18 x 552 in the middle of it.',
  '        Item {',
  '            id: track',
  '            width: 36 * bar.s',
  '            height: 570 * bar.s',
  '            anchors.right: parent.right',
  '            anchors.rightMargin: 51 * bar.s',
  '            anchors.verticalCenter: parent.verticalCenter',
  '            Image { id: trackImage; anchors.fill: parent; source: bar.img + "vol_bar_bg.png"; visible: bar.mode === "lg" }',
  '            Image {',
  '                id: capTop',
  '                source: bar.img + "vol_gage_top.png"',
  '                anchors.top: parent.top',
  '                anchors.topMargin: 8 * bar.s',
  '                anchors.horizontalCenter: parent.horizontalCenter',
  '                visible: bar.mode === "lg" && bar.level >= 100',
  '            }',
  '            Image {',
  '                id: fillImage',
  '                source: bar.img + "vol_gage.png"',
  '                fillMode: Image.Stretch',
  '                height: Math.max(0, Math.min(534 * bar.s, (bar.level - 1) * 534 * bar.s / 98))',
  '                anchors.bottom: capBottom.top',
  '                anchors.horizontalCenter: parent.horizontalCenter',
  '                visible: bar.mode === "lg" && bar.level > 1',
  '            }',
  '            Image {',
  '                id: capBottom',
  '                source: bar.img + "vol_gage_bottom.png"',
  '                anchors.bottom: parent.bottom',
  '                anchors.bottomMargin: 10 * bar.s',
  '                anchors.horizontalCenter: parent.horizontalCenter',
  '                visible: bar.mode === "lg" && bar.level > 0',
  '            }',
  '            Rectangle {',
  '                id: tube',
  '                visible: bar.mode === "lgdrawn"',
  '                anchors.centerIn: parent',
  '                width: 18 * bar.s',
  '                height: 552 * bar.s',
  '                radius: 9 * bar.s',
  '                color: Qt.rgba(55 / 255, 58 / 255, 65 / 255, 0.66)',
  '                border.width: Math.max(1, bar.s)',
  '                border.color: "#e5e9eb"',
  '                antialiasing: true',
  '            }',
  '            Rectangle {',
  '                visible: bar.mode === "lgdrawn" && bar.level > 0',
  '                width: 18 * bar.s',
  '                height: Math.max(18 * bar.s, Math.round(bar.level * 547 / 100 * bar.s))',
  '                radius: 9 * bar.s',
  '                color: "#e4e7e6"',
  '                anchors.bottom: tube.bottom',
  '                anchors.bottomMargin: 3 * bar.s',
  '                anchors.horizontalCenter: tube.horizontalCenter',
  '                antialiasing: true',
  '            }',
  '        }',
  '        Image { id: arrowUp; source: bar.img + "vol_up.png"; visible: bar.mode === "lg"; anchors.horizontalCenter: track.horizontalCenter; anchors.bottom: track.top; anchors.bottomMargin: -3 * bar.s }',
  '        Image { id: arrowDown; source: bar.img + "vol_dn.png"; visible: bar.mode === "lg"; anchors.horizontalCenter: track.horizontalCenter; anchors.top: track.bottom; anchors.topMargin: -4 * bar.s }',
  '        // The + and - of the drawn look: 17 long and 3.8 thick in a 24 box, 10 above the tube and 9 below it.',
  '        Item {',
  '            visible: bar.mode === "lgdrawn"',
  '            width: 24 * bar.s',
  '            height: width',
  '            anchors.horizontalCenter: track.horizontalCenter',
  '            anchors.bottom: track.top',
  '            anchors.bottomMargin: 1 * bar.s',
  '            Rectangle { anchors.centerIn: parent; width: 17 * bar.s; height: 3.8 * bar.s; radius: height / 2; color: "#e5e9eb"; antialiasing: true }',
  '            Rectangle { anchors.centerIn: parent; width: 3.8 * bar.s; height: 17 * bar.s; radius: width / 2; color: "#e5e9eb"; antialiasing: true }',
  '        }',
  '        Item {',
  '            visible: bar.mode === "lgdrawn"',
  '            width: 24 * bar.s',
  '            height: width',
  '            anchors.horizontalCenter: track.horizontalCenter',
  '            anchors.top: track.bottom',
  '            Rectangle { anchors.centerIn: parent; width: 17 * bar.s; height: 3.8 * bar.s; radius: height / 2; color: "#e5e9eb"; antialiasing: true }',
  '        }',
  '        // A thin sun about as big as LG\'s speaker: 38 across, 3 wide strokes.',
  '        Item {',
  '            id: sun',
  '            width: 72 * bar.s',
  '            height: width',
  '            anchors.verticalCenter: parent.verticalCenter',
  '            anchors.right: track.left',
  '            anchors.rightMargin: bar.iconMargins[bar.digits.length] * bar.s',
  '            layer.enabled: true',
  '            layer.effect: DropShadow { transparentBorder: true; verticalOffset: Math.ceil(2.5 * bar.s); color: "#b3000000"; radius: 8; samples: 17 }',
  '            Image { id: speakerImage; anchors.centerIn: parent; source: bar.img + "ic_speaker.png"; visible: bar.kind === "volume" && status === Image.Ready }',
  '            // Where this webOS has no ic_speaker.png.',
].concat(drawnSpeaker('            ', '38 * bar.s', '#E6E5E5', 'bar.kind === "volume" && speakerImage.status !== Image.Ready'), [
  '            Rectangle {',
  '                visible: bar.kind === "brightness"',
  '                anchors.centerIn: parent',
  '                width: 17 * bar.s',
  '                height: width',
  '                radius: width / 2',
  '                color: "transparent"',
  '                border.width: 3 * bar.s',
  '                border.color: "#E6E5E5"',
  '                antialiasing: true',
  '            }',
  '            // Four bars through the middle, each a ray on either side of the ring.',
  '            Repeater {',
  '                model: bar.kind === "brightness" ? 4 : 0',
  '                Item {',
  '                    anchors.centerIn: parent',
  '                    width: 38 * bar.s',
  '                    height: 3 * bar.s',
  '                    rotation: index * 45',
  '                    Rectangle { x: 0; width: 7 * bar.s; height: parent.height; radius: height / 2; color: "#E6E5E5"; antialiasing: true }',
  '                    Rectangle { x: parent.width - width; width: 7 * bar.s; height: parent.height; radius: height / 2; color: "#E6E5E5"; antialiasing: true }',
  '                }',
  '            }',
  '        }',
  '        Row {',
  '            anchors.left: sun.right',
  '            anchors.verticalCenter: parent.verticalCenter',
  '            Repeater {',
  '                model: bar.digits.length',
  '                Text {',
  '                    text: bar.digits.charAt(index)',
  '                    width: bar.digitWidths[Number(text)] * bar.s',
  '                    horizontalAlignment: Text.AlignHCenter',
  '                    font.family: bar.family',
  '                    font.pixelSize: 85 * bar.s',
  '                    color: "#E6E5E5"',
  '                    layer.enabled: true',
  '                    layer.effect: DropShadow { transparentBorder: true; verticalOffset: Math.ceil(2.5 * bar.s); color: "#b3000000"; radius: 8; samples: 17 }',
  '                }',
  '            }',
  '        }',
  '    }',
  '',
  '    // The pill: 80 across, padded 32, the sun, a track of 460 and the number in 3 digits\' room; low on the screen (h) or upright at the right edge (v).',
  '    Item {',
  '        id: pill',
  '        visible: bar.mode === "h" || bar.mode === "v"',
  '        property bool horizontal: bar.mode === "h"',
  '        property real pad: 32 * bar.s',
  '        property real ico: 38 * bar.s',
  '        property real gap: 24 * bar.s',
  '        property real len: 460 * bar.s',
  '        property real thick: 11 * bar.s',
  '        property real after: pad + ico + gap + len + gap',
  '        width: horizontal ? after + widest.implicitWidth + pad : 80 * bar.s',
  '        height: horizontal ? 80 * bar.s : after + widest.implicitHeight + pad',
  '        x: horizontal ? (bar.width - width) / 2 : bar.width - width - 60 * bar.s',
  '        y: horizontal ? bar.height - height - 80 * bar.s : (bar.height - height) / 2',
  '        Rectangle { anchors.fill: parent; radius: 40 * bar.s; color: "#F0222224" }',
  '        Item {',
  '            width: pill.ico',
  '            height: width',
  '            x: pill.horizontal ? pill.pad : (pill.width - width) / 2',
  '            y: pill.horizontal ? (pill.height - height) / 2 : pill.pad',
  '            property real u: width / 48',
].concat(drawnSpeaker('            ', 'parent.width', 'white', 'bar.kind === "volume"'), [
  '            Rectangle { visible: bar.kind === "brightness"; anchors.centerIn: parent; width: 16 * parent.u; height: width; radius: width / 2; color: "white"; antialiasing: true }',
  '            Repeater {',
  '                model: bar.kind === "brightness" ? 4 : 0',
  '                Item {',
  '                    anchors.centerIn: parent',
  '                    width: 38 * parent.u',
  '                    height: 3 * parent.u',
  '                    rotation: index * 45',
  '                    Rectangle { x: 0; width: 6 * parent.parent.u; height: parent.height; radius: height / 2; color: "white"; antialiasing: true }',
  '                    Rectangle { x: parent.width - width; width: 6 * parent.parent.u; height: parent.height; radius: height / 2; color: "white"; antialiasing: true }',
  '                }',
  '            }',
  '        }',
  '        Rectangle {',
  '            id: pillTrack',
  '            width: pill.horizontal ? pill.len : pill.thick',
  '            height: pill.horizontal ? pill.thick : pill.len',
  '            x: pill.horizontal ? pill.pad + pill.ico + pill.gap : (pill.width - width) / 2',
  '            y: pill.horizontal ? (pill.height - height) / 2 : pill.pad + pill.ico + pill.gap',
  '            radius: pill.thick / 2',
  '            color: Qt.rgba(1, 1, 1, 0.22)',
  '            antialiasing: true',
  '            Rectangle {',
  '                visible: bar.level > 0',
  '                width: pill.horizontal ? parent.width * bar.level / 100 : parent.width',
  '                height: pill.horizontal ? parent.height : parent.height * bar.level / 100',
  '                y: pill.horizontal ? 0 : parent.height - height',
  '                radius: pill.thick / 2',
  '                color: "white"',
  '                antialiasing: true',
  '            }',
  '        }',
  '        Text {',
  '            text: bar.digits',
  '            width: widest.implicitWidth',
  '            horizontalAlignment: pill.horizontal ? Text.AlignRight : Text.AlignHCenter',
  '            font.family: bar.family',
  '            font.pixelSize: 36 * bar.s',
  '            font.weight: Font.Medium',
  '            color: "white"',
  '            x: pill.horizontal ? pill.after : (pill.width - width) / 2',
  '            y: pill.horizontal ? (pill.height - implicitHeight) / 2 : pill.after',
  '        }',
  '    }',
  '',
  // Match the native LG mute badge when the ARC receiver confirmed mute,
  // including on TVs whose mute widget never opens on an external output.
  '    Item {',
  '        objectName: "glasshouseOriginalMute"',
  '        visible: bar.mode === "lgmute"',
  '        width: 96 * bar.s',
  '        height: width',
  '        anchors.right: parent.right',
  '        anchors.rightMargin: 51 * bar.s',
  '        anchors.verticalCenter: parent.verticalCenter',
  '        Rectangle { anchors.fill: parent; radius: width / 2; color: "#80373a41"; antialiasing: true }',
  '        Image {',
  '            id: nativeMuteGlyph',
  '            anchors.centerIn: parent',
  '            width: 54 * bar.s; height: width',
  '            source: bar.nativeMuteImage',
  '            visible: status === Image.Ready',
  '            fillMode: Image.PreserveAspectFit',
  '        }',
  '        Canvas {',
  '            objectName: "glasshouseOriginalMuteFallback"',
  '            anchors.centerIn: parent',
  '            width: 42 * bar.s; height: width',
  '            visible: nativeMuteGlyph.status !== Image.Ready',
  '            onWidthChanged: requestPaint()',
  '            onVisibleChanged: if (visible) requestPaint()',
  '            onAvailableChanged: if (available) requestPaint()',
  '            onPaint: {',
  '                var c = getContext("2d"), u = width / 40;',
  '                c.reset(); c.fillStyle = "#e6e5e5";',
  '                c.beginPath(); c.moveTo(3*u, 14*u); c.lineTo(11*u, 14*u);',
  '                c.lineTo(20*u, 7*u); c.lineTo(20*u, 33*u); c.lineTo(11*u, 26*u); c.lineTo(3*u, 26*u);',
  '                c.closePath(); c.fill();',
  '                c.strokeStyle = "#e6e5e5"; c.lineWidth = 3*u; c.lineCap = "round";',
  '                c.beginPath(); c.moveTo(25*u, 14*u); c.lineTo(37*u, 26*u);',
  '                c.moveTo(37*u, 14*u); c.lineTo(25*u, 26*u); c.stroke();',
  '            }',
  '        }',
  '    }',
  '',
  // Dial visual reference: cleanyourtv-WebOS contributors (MIT), notify/app/index.html.
  '    Item {',
  '        id: dial',
  '        objectName: "glasshouseSpeakerDial"',
  '        visible: bar.mode === "dial"',
  '        width: 150 * bar.s',
  '        height: width',
  '        anchors.right: parent.right',
  '        anchors.rightMargin: 64 * bar.s',
  '        anchors.verticalCenter: parent.verticalCenter',
  '        scale: bar.opacity > 0 ? 1 : 0.85',
  '        Behavior on scale { NumberAnimation { duration: 220; easing.type: Easing.OutCubic } }',
  '        Rectangle {',
  '            anchors.centerIn: parent',
  '            width: 136 * bar.s',
  '            height: width',
  '            radius: width / 2',
  '            color: "#e014161e"',
  '            border.color: "#26ffffff"',
  '            border.width: Math.max(1, Math.round(6 * bar.s))',
  '            antialiasing: true',
  '        }',
  '        Canvas {',
  '            anchors.fill: parent',
  '            property real arcLevel: bar.muted ? 0 : Math.min(100, bar.level * 100 / bar.speakerMax)',
  '            property color arcColor: bar.muted ? "#ef4444" : "#f1f5f9"',
  '            Behavior on arcLevel { NumberAnimation { duration: dial.visible ? 60 : 0 } }',
  '            onArcLevelChanged: if (visible) requestPaint()',
  '            onArcColorChanged: if (visible) requestPaint()',
  '            onWidthChanged: if (visible) requestPaint()',
  '            onVisibleChanged: if (visible) requestPaint()',
  '            onAvailableChanged: if (available && visible) requestPaint()',
  '            onPaint: {',
  '                var c = getContext("2d"), center = width / 2, start = Math.PI / 2;',
  '                c.clearRect(0, 0, width, height);',
  '                if (arcLevel <= 0) return;',
  '                c.strokeStyle = arcColor;',
  '                c.lineWidth = 7 * bar.s;',
  '                c.lineCap = "round";',
  '                c.beginPath();',
  '                c.arc(center, center, 65 * bar.s, start, start + 2 * Math.PI * arcLevel / 100, false);',
  '                c.stroke();',
  '            }',
  '        }',
  '        Column {',
  '            anchors.centerIn: parent',
  '            width: parent.width',
  '            spacing: 6 * bar.s',
  '            Text {',
  '                width: parent.width',
  '                horizontalAlignment: Text.AlignHCenter',
  '                objectName: "glasshouseDialValue"',
  '                text: bar.muted ? "MUTE" : bar.digits',
  '                color: bar.muted ? "#ef4444" : "white"',
  '                font.family: bar.family',
  '                font.pixelSize: Math.max(1, Math.round((bar.muted ? 20 : 34) * bar.s))',
  '                font.weight: Font.Bold',
  '                font.letterSpacing: -bar.s',
  '            }',
  '            Text {',
  '                horizontalAlignment: Text.AlignHCenter',
  '                objectName: "glasshouseDialOutput"',
  '                width: parent.width - 16 * bar.s',
  '                anchors.horizontalCenter: parent.horizontalCenter',
  '                elide: Text.ElideRight',
  '                text: bar.speakerLabel',
  '                color: "#a6ffffff"',
  '                font.family: bar.family',
  '                font.pixelSize: Math.max(1, Math.round(11 * bar.s))',
  '                font.weight: Font.DemiBold',
  '                font.letterSpacing: bar.s',
  '            }',
  '        }',
  '    }',
  '}'
])).join('\n');

/*
 * The filter's part. filterConfig() reads the two values of the configd
 * value glasshouse.remoteKeys that the bar needs: osd, whether a Brightness
 * key is set where the bar can be shown, and osdStyle. It makes the
 * compositor's bar ahead of the first press, only while a Brightness key is
 * set, and takes it off the compositor again when none is (the keys cleared,
 * Glasshouse restored). filterShow(app) draws each level a press sets on the
 * compositor's bar in the chosen style, or else, where the compositor could not
 * hold it (no volume view to place it beside, or a QML error), opens the bar's
 * app once for each press, with the level and the style; its page follows the
 * level itself while the key is held. Only webOS 10.3.0 has been seen to look
 * right.
 */
function filterConfig() {
  return [
    '        glasshouseOsd = value.osd === true;',
    '        glasshouseOsdStyle = value.osdStyle === "horizontal" || value.osdStyle === "vertical" ? value.osdStyle : "lg";',
    '        glasshouseSpeaker = value.speakerBar === true;',
    '        var volumeStyle = value.volumeOsdStyle === "dial" || (value.volumeOsdStyle === undefined && glasshouseSpeaker) ? "dial" : "original";',
    '        if (volumeStyle !== glasshouseVolumeStyle && glasshouseOsdBar && glasshouseOsdBar.kind === "volume") glasshouseSpeakerClear();',
    '        glasshouseVolumeStyle = volumeStyle;',
    '        if (glasshouseOsdBar) glasshouseOsdBar.volumeStyle = volumeStyle;',
    '        if (glasshouseSpeakerLast) glasshouseSpeakerApply(glasshouseSpeakerLast, false);',
    '        else if (!glasshouseSpeaker) glasshouseSpeakerClear();',
    '        if (glasshouseOsd || glasshouseSpeakerLevel >= 0 || glasshouseSpeakerMuted || (glasshouseOsdBar && glasshouseOsdBar.arcWaiting)) glasshouseCompositorBar();',
    '        else glasshouseDropBar();'
  ].join('\n');
}

// The filter's init() part: its subscription to the speaker's level.
function filterInit() {
  return [
    '    try {',
    '        lunaCall.subscribe("com.webos.service.config", "/getConfigs",',
    '            JSON.stringify({ "configNames": [' + JSON.stringify(SPEAKER_KEY) + '], "subscribe": true }), glasshouseSpeakerChanged, true);',
    '    } catch (e) {',
    '        console.warn("glasshouse keyfilter: " + e + "; no speaker level");',
    '    }'
  ].join('\n');
}

function filterShow(inputBarId) {
  return [
    'var glasshouseOsd = false;',
    'var glasshouseOsdStyle = "lg";',
    'var glasshouseOsdPress = 0;',
    // The compositor's bar: null until tried, false where it cannot be made.
    'var glasshouseOsdBar = null;',
    // An external speaker's last level from configd (-1: none, or cleared), used only while switched on.
    'var glasshouseSpeakerLevel = -1;',
    'var glasshouseSpeakerMuted = false;',
    'var glasshouseSpeaker = false;',
    'var glasshouseVolumeStyle = "original";',
    // The value last read, kept for the switch, whose answer may come after it.
    'var glasshouseSpeakerLast = null;',
    // views is the compositor's key-filter item's own property, reached by
    // name from the filter's scope; its volume view's parent is the layer
    // LG's system UI views share. The compositor keeps an item made here when
    // configd hands it a new chain and this copy of the filter is dropped, so
    // one left by an earlier copy is taken off first.
    'function glasshouseVolumeHost() {',
    '    return typeof views !== "undefined" && views && views.starfishVolume ? views.starfishVolume.parent : null;',
    '}',
    'function glasshouseDisposeBar(bar) {',
    '    try {',
    '        var item = bar.volumeBar, wasHidden = bar.lgHidden === true;',
    '        if (typeof bar.hideLg === "function") bar.hideLg(false);',
    '        if (typeof bar.hideLgMute === "function") bar.hideLgMute(false);',
    '        if (wasHidden && item && item.scale === 0) item.scale = 1;',
    '    } catch (e) {}',
    '    try { bar.destroy(); } catch (e) {}',
    '}',
    'function glasshouseRemoveOldBars(host) {',
    '    var kids = host && host.children || [];',
    '    for (var i = kids.length - 1; i >= 0; i--) {',
    '        if (kids[i] && kids[i].objectName === ' + JSON.stringify(COMPOSITOR_BAR) + ') glasshouseDisposeBar(kids[i]);',
    '    }',
    '}',
    'function glasshouseCompositorBar() {',
    '    if (glasshouseOsdBar !== null) return glasshouseOsdBar;',
    '    glasshouseOsdBar = false;',
    '    try {',
    '        var host = glasshouseVolumeHost();',
    '        if (!host || typeof Qt === "undefined" || typeof Qt.createQmlObject !== "function") return false;',
    '        glasshouseRemoveOldBars(host);',
    '        glasshouseOsdBar = Qt.createQmlObject(' + JSON.stringify(COMPOSITOR_BAR_QML) + ', host, ' + JSON.stringify(COMPOSITOR_BAR) + ') || false;',
    '        if (glasshouseOsdBar) {',
    '            glasshouseVolumeViews(glasshouseOsdBar, views.starfishVolume);',
    '            glasshouseOsdBar.nativeMuteImage = glasshouseMuteAsset(glasshouseOsdBar.volumeMute);',
    '            glasshouseOsdBar.speakerLevel = glasshouseSpeakerLevel;',
    '            glasshouseOsdBar.speakerMuted = glasshouseSpeakerMuted;',
    '            glasshouseOsdBar.volumeStyle = glasshouseVolumeStyle;',
    '        }',
    '    } catch (e) {',
    '        glasshouseOsdBar = false;',
    '        console.warn("glasshouse keyfilter: " + e + "; the brightness bar opens as an app");',
    '    }',
    '    return glasshouseOsdBar;',
    '}',
    // LG's volume bar and mute icon, found by what they have, under the volume
    // view or its positioner for rolling screens. Without them the bar is still
    // drawn, but not in LG's pictures.
    'function glasshouseVolumeViews(bar, view) {',
    '    var list = [view];',
    '    for (var i = 0; i < list.length && i < 50; i++) {',
    '        var kids = list[i].children || [];',
    '        for (var j = 0; j < kids.length; j++) {',
    '            var kid = kids[j];',
    '            if (!kid || kid === bar) continue;',
    '            if (typeof kid.restartClosingTimer === "function" && typeof kid.closeView === "function") bar.volumeBar = kid;',
    '            else if (kid.moveDirection !== undefined && typeof kid.closeView === "function") bar.volumeMute = kid;',
    '            list.push(kid);',
    '        }',
    '    }',
    '}',
    // Reuse a native mute image if that firmware exposes one. Do not fetch
    // network resources or inspect anything outside the known mute widget.
    'function glasshouseMuteAsset(view) {',
    '    if (!view) return "";',
    '    var nodes = [view];',
    '    for (var i = 0; i < nodes.length && i < 32; i++) {',
    '        var node = nodes[i], src = node.source ? String(node.source) : "";',
    '        if ((src.indexOf("file:///usr/lib/qml/WebOSCompositor/images/") === 0 || src.indexOf("qrc:/") === 0) &&',
    '            /(?:mute|speaker[_-]?off)[^/]*[.](?:png|svg)$/i.test(src)) return src;',
    '        var kids = node.children || [];',
    '        for (var j = 0; j < kids.length; j++) nodes.push(kids[j]);',
    '    }',
    '    return "";',
    '}',
    // Taken off the compositor again when no Brightness key needs it (keys cleared, Glasshouse restored).
    'function glasshouseDropBar() {',
    '    if (glasshouseOsdBar) glasshouseDisposeBar(glasshouseOsdBar);',
    '    else glasshouseRemoveOldBars(glasshouseVolumeHost());',
    '    glasshouseOsdBar = null;',
    // A previous filter could have lost its item after shrinking LG's bar.
    '    try {',
    '        if (!glasshouseVolumeHost()) return;',
    '        var native = {};',
    '        glasshouseVolumeViews(native, views.starfishVolume);',
    '        if (native.volumeBar && native.volumeBar.scale === 0) native.volumeBar.scale = 1;',
    '        if (native.volumeMute && native.volumeMute.scale === 0) native.volumeMute.scale = 1;',
    '    } catch (e) {}',
    '}',
    // The level the server wrote to glasshouse.speakerVolume: kept for LG's volume bar
    // to give way to, and drawn now if it was written just now.
    'function glasshouseSpeakerClear() {',
    '    glasshouseSpeakerLevel = -1;',
    '    glasshouseSpeakerMuted = false;',
    '    try {',
    '        if (!glasshouseOsdBar) return;',
    '        glasshouseOsdBar.speakerLevel = -1;',
    '        glasshouseOsdBar.speakerMuted = false;',
    '        glasshouseOsdBar.tvLevel = false;',
    '        if (typeof glasshouseOsdBar.stopArcWait === "function") glasshouseOsdBar.stopArcWait(false);',
    '        if (typeof glasshouseOsdBar.stopArcMute === "function") glasshouseOsdBar.stopArcMute();',
    '        glasshouseOsdBar.hideLg(false);',
    '        if (typeof glasshouseOsdBar.hideLgMute === "function") glasshouseOsdBar.hideLgMute(false);',
    '        if (glasshouseOsdBar.kind === "volume") {',
    '            if (typeof glasshouseOsdBar.clearVolume === "function") glasshouseOsdBar.clearVolume();',
    '            else glasshouseOsdBar.hide();',
    '        }',
    '    } catch (e) {}',
    '}',
    'function glasshouseSpeakerChanged(payload) {',
    '    try {',
    '        var r = typeof payload === "string" ? JSON.parse(payload) : payload;',
    '        var v = r && r.configs && r.configs[' + JSON.stringify(SPEAKER_KEY) + '];',
    '        if (!v || (v.level !== null && (typeof v.level !== "number" || !isFinite(v.level)))) return;',
    '        glasshouseSpeakerLast = v;',
    '        glasshouseSpeakerApply(v, true);',
    '    } catch (e) {',
    '        console.warn("glasshouse keyfilter: " + e + "; speaker level not drawn");',
    '    }',
    '}',
    'function glasshouseArmArcVolume() {',
    '    if (glasshouseSpeaker && glasshouseOsdBar && glasshouseOsdBar.arcWaiting) glasshouseOsdBar.armArcVolume();',
    '}',
    'function glasshouseArmArcMute() {',
    '    if (glasshouseSpeaker && glasshouseVolumeStyle === "original" && glasshouseOsdBar) glasshouseOsdBar.armArcMute(true);',
    '}',
    'function glasshouseSpeakerApply(v, draw) {',
    '    try {',
    '        if (v.waitArc === true && glasshouseSpeaker) {',
    '            if (!glasshouseOsdBar || !glasshouseOsdBar.arcWaiting) glasshouseSpeakerClear();',
    '            var waiting = glasshouseCompositorBar();',
    '            if (waiting) waiting.arcWaiting = true;',
    '            return;',
    '        }',
    '        var tv = v.tv && typeof v.tv.label === "string";',
    '        if (!tv && glasshouseSpeaker && v.level === null && v.muted !== true && glasshouseOsdBar && glasshouseOsdBar.waitingForOriginalArcMute) return;',
    '        if (!(tv ? glasshouseVolumeStyle === "dial" : glasshouseSpeaker) || v.level < 0 || (v.level === null && v.muted !== true)) return glasshouseSpeakerClear();',
    '        glasshouseSpeakerLevel = v.level === null ? -1 : Math.min(100, Math.round(v.level));',
    '        glasshouseSpeakerMuted = v.muted === true;',
    '        var bar = glasshouseCompositorBar();',
    '        if (!bar) return;',
    '        if (typeof bar.stopArcWait === "function") bar.stopArcWait(!tv);',
    '        if (tv && typeof bar.stopArcMute === "function") bar.stopArcMute();',
    '        bar.speakerLabel = tv ? v.tv.label : "HDMI ARC";',
    '        bar.tvLevel = !!tv;',
    '        bar.speakerMax = tv && typeof v.tv.max === "number" && isFinite(v.tv.max) && v.tv.max > 0 ? v.tv.max : 100;',
    '        bar.speakerLevel = glasshouseSpeakerLevel;',
    '        bar.speakerMuted = glasshouseSpeakerMuted;',
    '        var age = Date.now() - (typeof v.at === "number" ? v.at : 0);',
    '        if ((!tv || (draw && v.tv.draw === true && bar.volumeBar)) && age >= 0 && age < ' + SPEAKER_FRESH_MS + ') bar.show(glasshouseSpeakerLevel, null, "volume", glasshouseSpeakerMuted);',
    '    } catch (e) {',
    '        console.warn("glasshouse keyfilter: " + e + "; speaker level not drawn");',
    '    }',
    '}',
    'function glasshouseBrightnessShow(level, press) {',
    '    if (!glasshouseOsd) return;',
    '    var bar = glasshouseCompositorBar();',
    '    try { if (bar && bar.show(level, glasshouseOsdStyle) === true) return; } catch (e) {}',
    '    if (press === glasshouseOsdPress) return;',
    '    glasshouseOsdPress = press;',
    '    try { applicationManager.launch(' + JSON.stringify(inputBarId) + ', JSON.stringify({ "glasshouse": "osd", "kind": "brightness", "level": level, "style": glasshouseOsdStyle })); } catch (e) {}',
    '}'
  ].join('\n');
}

module.exports = {
  init: init,
  stop: stop,
  getBrightness: getBrightness,
  setSpeakerVolume: setSpeakerVolume,
  filterInit: filterInit,
  SPEAKER_KEY: SPEAKER_KEY,
  SPEAKER_FRESH_MS: SPEAKER_FRESH_MS,
  forgetStyle: forgetStyle,
  isStyle: isStyle,
  filterConfig: filterConfig,
  filterShow: filterShow,
  COMPOSITOR_BAR: COMPOSITOR_BAR,
  COMPOSITOR_BAR_QML: COMPOSITOR_BAR_QML,
  STYLES: STYLES,
  BACKLIGHT_IDLE_MS: BACKLIGHT_IDLE_MS
};
