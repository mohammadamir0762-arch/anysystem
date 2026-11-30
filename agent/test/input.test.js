'use strict';

// Exercises input.js against a fake robotjs, so no real events are sent.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const INPUT_PATH = path.join(__dirname, '..', 'input.js');
let calls = [];

const fakeRobot = new Proxy(
  {},
  {
    get(_, name) {
      if (name === 'getScreenSize') return () => ({ width: 1281, height: 801 });
      return (...args) => {
        if (!['setMouseDelay', 'setKeyboardDelay'].includes(name)) calls.push([name, ...args]);
      };
    },
  },
);
const fakeElectron = {
  screen: { getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1281, height: 801 }, scaleFactor: 1 }) },
};

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === '@jitsi/robotjs') return fakeRobot;
  if (request === 'electron') return fakeElectron;
  return originalLoad.call(this, request, ...rest);
};

/** Load a fresh copy of input.js as if running on `platform`. */
function loadFor(platform) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  delete require.cache[INPUT_PATH];
  try {
    return require(INPUT_PATH);
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

beforeEach(() => {
  calls = [];
});

test('moves map 0..1 onto the screen and drags while a button is held', () => {
  const input = loadFor('win32');
  input.handle({ t: 'mm', x: 0.5, y: 0.5 });
  input.handle({ t: 'md', b: 0, x: 0.5, y: 0.5 });
  input.handle({ t: 'mm', x: 1, y: 1 });
  input.handle({ t: 'mu', b: 0, x: 1, y: 1 });
  input.handle({ t: 'mm', x: 7, y: -3 }); // clamped
  assert.deepEqual(calls, [
    ['moveMouse', 640, 400],
    ['moveMouse', 640, 400],
    ['mouseToggle', 'down', 'left'],
    ['dragMouse', 1280, 800, 'left'],
    ['dragMouse', 1280, 800, 'left'],
    ['mouseToggle', 'up', 'left'],
    ['moveMouse', 1280, 0],
  ]);
});

test('macOS: second click of a double-click is sent as a real double click', () => {
  const input = loadFor('darwin');
  const click = () => {
    input.handle({ t: 'md', b: 0, x: 0.2, y: 0.2 });
    input.handle({ t: 'mu', b: 0, x: 0.2, y: 0.2 });
  };
  click();
  click();
  const actions = calls.filter((c) => c[0] !== 'moveMouse' && c[0] !== 'dragMouse');
  assert.deepEqual(actions, [
    ['mouseToggle', 'down', 'left'],
    ['mouseToggle', 'up', 'left'],
    ['mouseClick', 'left', true],
  ]);
});

test('Windows: double clicks are plain toggles (the OS detects them)', () => {
  const input = loadFor('win32');
  for (let i = 0; i < 2; i++) {
    input.handle({ t: 'md', b: 0, x: 0.2, y: 0.2 });
    input.handle({ t: 'mu', b: 0, x: 0.2, y: 0.2 });
  }
  const actions = calls.filter((c) => c[0] === 'mouseToggle' || c[0] === 'mouseClick');
  assert.equal(actions.length, 4);
  assert.ok(actions.every((c) => c[0] === 'mouseToggle'));
});

test('macOS: held modifiers are attached to every key event', () => {
  const input = loadFor('darwin');
  input.handle({ t: 'kd', code: 'MetaLeft' });
  input.handle({ t: 'kd', code: 'KeyC' });
  input.handle({ t: 'ku', code: 'KeyC' });
  input.handle({ t: 'ku', code: 'MetaLeft' });
  assert.deepEqual(calls, [
    ['keyToggle', 'command', 'down', ['command']],
    ['keyToggle', 'c', 'down', ['command']],
    ['keyToggle', 'c', 'up', ['command']],
    ['keyToggle', 'command', 'up', []],
  ]);
});

test('Windows: keys toggle without explicit modifiers', () => {
  const input = loadFor('win32');
  input.handle({ t: 'kd', code: 'ControlLeft' });
  input.handle({ t: 'kd', code: 'KeyV' });
  input.handle({ t: 'ku', code: 'KeyV' });
  input.handle({ t: 'ku', code: 'ControlLeft' });
  input.handle({ t: 'kd', code: 'NotARealKey' });
  input.handle({ t: 'ku', code: 'KeyZ' }); // never pressed -> ignored
  assert.deepEqual(calls, [
    ['keyToggle', 'control', 'down'],
    ['keyToggle', 'v', 'down'],
    ['keyToggle', 'v', 'up'],
    ['keyToggle', 'control', 'up'],
  ]);
});

test('wheel direction and units per platform', () => {
  loadFor('darwin').handle({ t: 'wh', dx: 0, dy: 100 });
  loadFor('win32').handle({ t: 'wh', dx: 50, dy: -100 });
  const linux = loadFor('linux');
  linux.handle({ t: 'wh', dx: 0, dy: 60 });
  linux.handle({ t: 'wh', dx: 0, dy: 60 }); // accumulates to one notch
  assert.deepEqual(calls, [
    ['scrollMouse', 0, -100],
    ['scrollMouse', -60, 120],
    ['scrollMouse', 0, -1],
  ]);
});

test('typed text turns newlines into Enter presses', () => {
  const input = loadFor('win32');
  input.handle({ t: 'tx', s: 'hello\r\nworld' });
  assert.deepEqual(calls, [
    ['typeString', 'hello'],
    ['keyTap', 'enter'],
    ['typeString', 'world'],
  ]);
});

test('release lets go of everything that is held', () => {
  const input = loadFor('win32');
  input.handle({ t: 'kd', code: 'ShiftLeft' });
  input.handle({ t: 'md', b: 2, x: 0.1, y: 0.1 });
  calls = [];
  input.handle({ t: 'rel' });
  assert.deepEqual(calls, [
    ['keyToggle', 'shift', 'up'],
    ['mouseToggle', 'up', 'right'],
  ]);
  calls = [];
  input.releaseAll(); // nothing left
  assert.deepEqual(calls, []);
});

test('malformed messages are ignored', () => {
  const input = loadFor('win32');
  for (const msg of [null, 42, 'x', {}, { t: 'md', b: 7 }, { t: 'mm', x: 'a', y: 1 }, { t: 'kd', code: 5 }, { t: 'tx', s: 9 }, { t: 'zz' }]) {
    input.handle(msg);
  }
  assert.deepEqual(calls, []);
});
