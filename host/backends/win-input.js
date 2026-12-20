'use strict';
/**
 * Windows input injection through user32!SendInput, called from Node via koffi
 * (prebuilt FFI, no compiler needed).
 *
 * - Mouse: absolute move normalised to 0..65535 over the primary monitor, so it is
 *   independent of DPI scaling.
 * - Keyboard: hardware scancodes (KEYEVENTF_SCANCODE), layout independent. Modifier
 *   keys arrive as their own events from the viewer, so Shift/Ctrl/Alt/Win behave natively.
 * - Everything currently held is released when the session ends (no stuck keys).
 *
 * Limits: a process in the user session cannot type into the UAC secure desktop or
 * the lock screen, and Ctrl+Alt+Del cannot be injected. That needs a Windows service.
 */

// KeyboardEvent.code -> [set-1 scancode, extended?]
const K = {
  Escape: [0x01], Digit1: [0x02], Digit2: [0x03], Digit3: [0x04], Digit4: [0x05], Digit5: [0x06],
  Digit6: [0x07], Digit7: [0x08], Digit8: [0x09], Digit9: [0x0a], Digit0: [0x0b], Minus: [0x0c],
  Equal: [0x0d], Backspace: [0x0e], Tab: [0x0f],
  KeyQ: [0x10], KeyW: [0x11], KeyE: [0x12], KeyR: [0x13], KeyT: [0x14], KeyY: [0x15], KeyU: [0x16],
  KeyI: [0x17], KeyO: [0x18], KeyP: [0x19], BracketLeft: [0x1a], BracketRight: [0x1b], Enter: [0x1c],
  ControlLeft: [0x1d], KeyA: [0x1e], KeyS: [0x1f], KeyD: [0x20], KeyF: [0x21], KeyG: [0x22],
  KeyH: [0x23], KeyJ: [0x24], KeyK: [0x25], KeyL: [0x26], Semicolon: [0x27], Quote: [0x28],
  Backquote: [0x29], ShiftLeft: [0x2a], Backslash: [0x2b], KeyZ: [0x2c], KeyX: [0x2d], KeyC: [0x2e],
  KeyV: [0x2f], KeyB: [0x30], KeyN: [0x31], KeyM: [0x32], Comma: [0x33], Period: [0x34], Slash: [0x35],
  ShiftRight: [0x36], NumpadMultiply: [0x37], AltLeft: [0x38], Space: [0x39], CapsLock: [0x3a],
  F1: [0x3b], F2: [0x3c], F3: [0x3d], F4: [0x3e], F5: [0x3f], F6: [0x40], F7: [0x41], F8: [0x42],
  F9: [0x43], F10: [0x44], NumLock: [0x45], ScrollLock: [0x46],
  Numpad7: [0x47], Numpad8: [0x48], Numpad9: [0x49], NumpadSubtract: [0x4a], Numpad4: [0x4b],
  Numpad5: [0x4c], Numpad6: [0x4d], NumpadAdd: [0x4e], Numpad1: [0x4f], Numpad2: [0x50],
  Numpad3: [0x51], Numpad0: [0x52], NumpadDecimal: [0x53], F11: [0x57], F12: [0x58],
  // extended (E0-prefixed) keys
  NumpadEnter: [0x1c, true], ControlRight: [0x1d, true], NumpadDivide: [0x35, true], AltRight: [0x38, true],
  Home: [0x47, true], ArrowUp: [0x48, true], PageUp: [0x49, true], ArrowLeft: [0x4b, true],
  ArrowRight: [0x4d, true], End: [0x4f, true], ArrowDown: [0x50, true], PageDown: [0x51, true],
  Insert: [0x52, true], Delete: [0x53, true], MetaLeft: [0x5b, true], MetaRight: [0x5c, true],
  ContextMenu: [0x5d, true],
};

const MOUSE = { MOVE: 0x0001, LEFTDOWN: 0x0002, LEFTUP: 0x0004, RIGHTDOWN: 0x0008, RIGHTUP: 0x0010,
  MIDDLEDOWN: 0x0020, MIDDLEUP: 0x0040, WHEEL: 0x0800, HWHEEL: 0x1000, ABSOLUTE: 0x8000 };
const KEY = { EXTENDED: 0x0001, UP: 0x0002, SCANCODE: 0x0008 };

let types = null;
/** Struct layouts matching winuser.h on 64-bit Windows (INPUT = 40 bytes). Defined once per process. */
function defineTypes(koffi) {
  if (types) return types;
  const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
    dx: 'int32', dy: 'int32', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
  });
  const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
    wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
  });
  const INPUT_U = koffi.union('INPUT_U', { mi: MOUSEINPUT, ki: KEYBDINPUT });
  const INPUT = koffi.struct('INPUT', { type: 'uint32', u: INPUT_U });
  types = { MOUSEINPUT, KEYBDINPUT, INPUT };
  return types;
}

const mouseInput = (dx, dy, mouseData, dwFlags) =>
  ({ type: 0, u: { mi: { dx, dy, mouseData, dwFlags, time: 0, dwExtraInfo: 0 } } });
const keyInput = (scan, dwFlags) =>
  ({ type: 1, u: { ki: { wVk: 0, wScan: scan, dwFlags, time: 0, dwExtraInfo: 0 } } });

/** Pure translation of one validated event into a list of INPUT records (unit-testable anywhere). */
function translate(e, held) {
  const out = [];
  const abs = () => mouseInput(Math.round(e.x * 65535), Math.round(e.y * 65535), 0, MOUSE.MOVE | MOUSE.ABSOLUTE);
  switch (e.t) {
    case 'move': out.push(abs()); break;
    case 'down': case 'up': {
      const b = e.b === 2 ? 'RIGHT' : e.b === 1 ? 'MIDDLE' : 'LEFT';
      const down = e.t === 'down';
      if (!e.noMove) out.push(abs());   // releaseAll() must not drag the cursor anywhere
      out.push(mouseInput(0, 0, 0, MOUSE[b + (down ? 'DOWN' : 'UP')]));
      down ? held.buttons.add(e.b) : held.buttons.delete(e.b);
      break;
    }
    case 'scroll': {
      // browser deltaY > 0 = scroll down; WHEEL > 0 = scroll up. One notch: ~100px <-> 120 units.
      const dy = Math.round(-e.dy * 1.2), dx = Math.round(e.dx * 1.2);
      if (dy) out.push(mouseInput(0, 0, dy >>> 0, MOUSE.WHEEL));
      if (dx) out.push(mouseInput(0, 0, dx >>> 0, MOUSE.HWHEEL));
      break;
    }
    case 'key': {
      const k = K[e.code];
      if (!k) break;
      const ext = k[1] ? KEY.EXTENDED : 0;
      out.push(keyInput(k[0], KEY.SCANCODE | ext | (e.down ? 0 : KEY.UP)));
      e.down ? held.keys.add(e.code) : held.keys.delete(e.code);
      break;
    }
  }
  return out;
}

function createInput(log) {
  const koffi = require('koffi');
  const { INPUT } = defineTypes(koffi);
  const user32 = koffi.load('user32.dll');
  const SendInput = user32.func('uint32 __stdcall SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)');
  const size = koffi.sizeof(INPUT);
  const held = { keys: new Set(), buttons: new Set() };
  const fire = (rec) => { if (SendInput(1, rec, size) !== 1) log('SendInput blocked (UAC prompt / elevated window in front?)'); };
  return {
    handle(e) { for (const rec of translate(e, held)) fire(rec); },
    releaseAll() {
      for (const code of [...held.keys]) for (const rec of translate({ t: 'key', code, down: false }, held)) fire(rec);
      for (const b of [...held.buttons]) for (const rec of translate({ t: 'up', b, noMove: true }, held)) fire(rec);
    },
  };
}

module.exports = { createInput, defineTypes, translate, K, MOUSE, KEY };
