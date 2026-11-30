'use strict';

/**
 * Applies remote mouse/keyboard events to this computer using robotjs.
 *
 * Messages (all coordinates are 0..1 relative to the shared screen):
 *   { t: 'mm', x, y }          move
 *   { t: 'md', b, x, y }       button down (b: 0 left, 1 middle, 2 right)
 *   { t: 'mu', b, x, y }       button up
 *   { t: 'wh', dx, dy }        wheel, in browser pixels (positive = down/right)
 *   { t: 'kd', code }          key down (KeyboardEvent.code)
 *   { t: 'ku', code }          key up
 *   { t: 'tx', s }             type a string
 *   { t: 'rel' }               release everything that is held
 */

const robot = require('@jitsi/robotjs');
const { screen } = require('electron');

robot.setMouseDelay(0);
robot.setKeyboardDelay(0);

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const BUTTON_NAMES = ['left', 'middle', 'right'];
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_PX = 6;

// KeyboardEvent.code -> robotjs key name
const KEY_MAP = (() => {
  const m = {
    Space: 'space', Enter: 'enter', NumpadEnter: 'enter', Backspace: 'backspace', Tab: 'tab', Escape: 'escape',
    Delete: 'delete', Insert: 'insert', Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown',
    ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    CapsLock: 'capslock', PrintScreen: 'printscreen', ContextMenu: 'menu',
    ShiftLeft: 'shift', ShiftRight: 'right_shift',
    ControlLeft: 'control', ControlRight: 'right_control',
    AltLeft: 'alt', AltRight: 'right_alt',
    MetaLeft: 'command', MetaRight: 'command', OSLeft: 'command', OSRight: 'command',
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', IntlBackslash: '\\',
    Semicolon: ';', Quote: "'", Backquote: '`', Comma: ',', Period: '.', Slash: '/',
    NumpadAdd: 'numpad_+', NumpadSubtract: 'numpad_-', NumpadMultiply: 'numpad_*', NumpadDivide: 'numpad_/',
    NumpadDecimal: 'numpad_.', NumLock: 'numpad_lock',
    AudioVolumeMute: 'audio_mute', AudioVolumeDown: 'audio_vol_down', AudioVolumeUp: 'audio_vol_up',
    MediaPlayPause: 'audio_play', MediaStop: 'audio_stop', MediaTrackNext: 'audio_next', MediaTrackPrevious: 'audio_prev',
  };
  for (let i = 0; i < 26; i++) {
    const c = String.fromCharCode(97 + i);
    m[`Key${c.toUpperCase()}`] = c;
  }
  for (let i = 0; i <= 9; i++) {
    m[`Digit${i}`] = String(i);
    m[`Numpad${i}`] = `numpad_${i}`;
  }
  for (let i = 1; i <= 24; i++) m[`F${i}`] = `f${i}`;
  return m;
})();

// Which modifier flag each modifier key sets (robotjs modifier names).
const MODIFIER_OF = {
  ShiftLeft: 'shift', ShiftRight: 'shift',
  ControlLeft: 'control', ControlRight: 'control',
  AltLeft: 'alt', AltRight: 'alt',
  MetaLeft: 'command', MetaRight: 'command', OSLeft: 'command', OSRight: 'command',
};

const pressedKeys = new Set(); // KeyboardEvent.code values currently held
const pressedButtons = new Set(); // button indexes currently held
let pos = { x: 0, y: 0 };
let lastDown = { t: 0, x: -100, y: -100, b: -1 };
let pendingMacDouble = null; // macOS: a double-click we emit on mouse up
const scrollRemainder = { x: 0, y: 0 };

let screenCache = { at: 0, rect: null };

/** Area of the shared (primary) screen in robotjs coordinates. */
function screenRect() {
  const now = Date.now();
  if (screenCache.rect && now - screenCache.at < 2000) return screenCache.rect;
  let rect;
  if (IS_MAC || IS_WIN) {
    // robotjs uses points on macOS and physical pixels on Windows; its own
    // getScreenSize() reports the primary display in the same units.
    const s = robot.getScreenSize();
    rect = { x: 0, y: 0, w: s.width, h: s.height };
  } else {
    // X11: the root window spans all monitors; map onto the primary one.
    const d = screen.getPrimaryDisplay();
    const f = d.scaleFactor || 1;
    rect = { x: d.bounds.x * f, y: d.bounds.y * f, w: d.bounds.width * f, h: d.bounds.height * f };
  }
  screenCache = { at: now, rect };
  return rect;
}

function num(v, min, max) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null;
}

function toScreen(nx, ny) {
  const r = screenRect();
  return {
    x: Math.round(r.x + nx * (r.w - 1)),
    y: Math.round(r.y + ny * (r.h - 1)),
  };
}

function heldModifiers() {
  const mods = new Set();
  for (const code of pressedKeys) if (MODIFIER_OF[code]) mods.add(MODIFIER_OF[code]);
  return [...mods];
}

function move(nx, ny) {
  const x = num(nx, 0, 1);
  const y = num(ny, 0, 1);
  if (x == null || y == null) return;
  pos = toScreen(x, y);
  const held = [...pressedButtons][0];
  if (held != null) robot.dragMouse(pos.x, pos.y, BUTTON_NAMES[held]); // macOS needs "dragged" events
  else robot.moveMouse(pos.x, pos.y);
}

function buttonDown(b) {
  const now = Date.now();
  const isDouble =
    lastDown.b === b &&
    now - lastDown.t < DOUBLE_CLICK_MS &&
    Math.abs(pos.x - lastDown.x) <= DOUBLE_CLICK_PX &&
    Math.abs(pos.y - lastDown.y) <= DOUBLE_CLICK_PX;
  lastDown = { t: isDouble ? 0 : now, x: pos.x, y: pos.y, b };

  // macOS only recognises a double-click when the event carries a click
  // count of 2, which plain down/up toggles don't set. robotjs' double click
  // does, so we emit it when the second click is released.
  if (IS_MAC && isDouble && b === 0) {
    pendingMacDouble = b;
    return;
  }
  robot.mouseToggle('down', BUTTON_NAMES[b]);
  pressedButtons.add(b);
}

function buttonUp(b) {
  if (pendingMacDouble === b) {
    pendingMacDouble = null;
    robot.mouseClick(BUTTON_NAMES[b], true);
    return;
  }
  if (!pressedButtons.has(b)) return;
  robot.mouseToggle('up', BUTTON_NAMES[b]);
  pressedButtons.delete(b);
}

function wheel(dx, dy) {
  const x = num(dx, -5000, 5000) || 0;
  const y = num(dy, -5000, 5000) || 0;
  if (!x && !y) return;
  // robotjs convention: positive y scrolls up, positive x scrolls left.
  const int = (v) => Math.round(v) || 0; // avoid -0
  if (IS_MAC) {
    robot.scrollMouse(int(-x), int(-y)); // pixel units
  } else if (IS_WIN) {
    robot.scrollMouse(int(-x * 1.2), int(-y * 1.2)); // 120 per notch (~100px)
  } else {
    // X11 scrolls in whole notches.
    scrollRemainder.x += -x / 100;
    scrollRemainder.y += -y / 100;
    const ix = Math.trunc(scrollRemainder.x);
    const iy = Math.trunc(scrollRemainder.y);
    scrollRemainder.x -= ix;
    scrollRemainder.y -= iy;
    if (ix || iy) robot.scrollMouse(ix || 0, iy || 0);
  }
}

function keyDown(code) {
  const key = KEY_MAP[code];
  if (!key) return;
  pressedKeys.add(code);
  // On macOS each synthetic key event carries its own modifier flags, so we
  // pass the held modifiers explicitly. Windows/X11 track them themselves.
  if (IS_MAC) robot.keyToggle(key, 'down', heldModifiers());
  else robot.keyToggle(key, 'down');
}

function keyUp(code) {
  const key = KEY_MAP[code];
  if (!key || !pressedKeys.has(code)) return;
  pressedKeys.delete(code);
  if (IS_MAC) robot.keyToggle(key, 'up', heldModifiers());
  else robot.keyToggle(key, 'up');
}

function typeText(s) {
  if (typeof s !== 'string' || !s) return;
  const text = s.slice(0, 5000).replace(/\r\n?/g, '\n');
  // Type line by line so newlines become real Enter presses everywhere.
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line) robot.typeString(line);
    if (i < lines.length - 1) robot.keyTap('enter');
  });
}

function releaseAll() {
  try {
    for (const code of [...pressedKeys]) keyUp(code);
    for (const b of [...pressedButtons]) buttonUp(b);
  } catch (err) {
    console.error('[input] release failed:', err.message);
  }
  pressedKeys.clear();
  pressedButtons.clear();
  pendingMacDouble = null;
}

function handle(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
  try {
    switch (msg.t) {
      case 'mm':
        move(msg.x, msg.y);
        break;
      case 'md':
      case 'mu': {
        const b = msg.b;
        if (b !== 0 && b !== 1 && b !== 2) return;
        if (msg.x != null && msg.y != null) move(msg.x, msg.y);
        if (msg.t === 'md') buttonDown(b);
        else buttonUp(b);
        break;
      }
      case 'wh':
        wheel(msg.dx, msg.dy);
        break;
      case 'kd':
        if (typeof msg.code === 'string') keyDown(msg.code);
        break;
      case 'ku':
        if (typeof msg.code === 'string') keyUp(msg.code);
        break;
      case 'tx':
        typeText(msg.s);
        break;
      case 'rel':
        releaseAll();
        break;
      default:
        break;
    }
  } catch (err) {
    console.error(`[input] "${msg.t}" failed:`, err.message);
  }
}

module.exports = { handle, releaseAll, KEY_MAP };
