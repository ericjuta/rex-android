// Rex Pocket terminal engine.
//
// The only terminal emulator is the official libghostty-vt WebAssembly build in
// ./vendor/ghostty-vt.wasm, pinned to the Ghostty commit that the Rex server
// links (see scripts/build-ghostty-wasm.sh; Ghostty's snapshot format has no
// cross-version guarantee).
//
// Stream handling (`rex.data.terminal.v1`, bytes after the 32-byte WELCOME):
//   * The stream starts with a Ghostty snapshot. The engine frames it record by
//     record up to FINISH and restores it with Ghostty's snapshot decoder, so
//     the attached screen, scrollback, alternate screen, modes, colors and any
//     unfinished escape sequence are exact.
//   * Every later byte goes into that same Ghostty terminal, in order. Rex
//     control messages (`ESC _ rex1;<nonce>;<json> ESC \`) are located with
//     ghostty_terminal_vt_write_until() APC boundaries, in the same parse that
//     updates the terminal, and applied exactly at their stream position. A
//     message whose nonce differs from the WELCOME nonce was printed by a
//     program and is ignored.
//   * No write_pty callback is installed, so queries in the output (DA, DSR,
//     XTVERSION, ...) never produce replies: the Rex server already answers
//     them. onData only ever carries user input.
//
// Rendering reads Ghostty's render-state API and draws a 2D canvas. Input uses
// Ghostty's key, mouse, focus and paste encoders against the live terminal
// modes, plus a hidden textarea for the soft keyboard and IME.
//
// API:
//   const t = await createTerminal(element, {
//     fontSize,                       // CSS px, default 14
//     onData(bytes | string),         // user input to send to the program
//     onResize(cols, rows, {cellWidthPx, cellHeightPx}), // size that fits the element
//     onReady({cols, rows}),          // snapshot restored and first resize applied
//     onRemoteResize({cols, rows, cellWidthPx, cellHeightPx, owner}),
//     onTheme(theme), onTitle(title), onChildExit(exitCode), onBell(),
//   });
//   t.ingest(bytes, nonce)  feed stream bytes in order; throws on a bad stream
//   t.sendKey({key, ctrl, alt, shift, meta})  key names as in KeyboardEvent.key
//   t.paste(text), t.getSelection(), t.clearSelection(), t.write(vtBytes),
//   t.reset(), t.resize(cols, rows), t.fit(), t.focus(), t.setFontSize(px),
//   t.dispose(), t.cols, t.rows, t.ready
//
// The emulator's size follows the server's resize messages. fit() only
// proposes a size through onResize; the server applies it if this client owns
// the block, and the resulting resize message resizes the emulator.

const wasmUrl = new URL('./vendor/ghostty-vt.wasm', import.meta.url);
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

// (module (type (func (param i32 i32))) (import "env" "f" (func (type 0))) (export "f" (func 0)))
// Lets a JavaScript function sit in libghostty's function table as a C callback.
const TRAMPOLINE_WASM = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 2, 127, 127, 0,
  2, 9, 1, 3, 101, 110, 118, 1, 102, 0, 0, 7, 5, 1, 1, 102, 0, 0,
]);

const FONT_FAMILY = '"JetBrains Mono","Fira Code","Roboto Mono","Noto Sans Mono","Droid Sans Mono",ui-monospace,monospace';
const LINE_HEIGHT = 1.2;
const SNAPSHOT_TAG_FINISH = 6; // src/terminal/snapshot/record.zig Tag.finish
const MAX_REX_MESSAGE = 1 << 20;
const LONG_PRESS_MS = 450;
// The input textarea always holds one space, so a soft-keyboard Backspace has
// something to delete and reaches us as a deleteContentBackward input event.
const INPUT_SENTINEL = ' ';
const MODS = {shift: 1, ctrl: 2, alt: 4, super: 8, caps: 16, num: 32}; // GHOSTTY_MODS_*
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'OS', 'Hyper', 'Super']);
const PUNCTUATION_KEYS = {'-': 'MINUS', '=': 'EQUAL', '[': 'BRACKET_LEFT', ']': 'BRACKET_RIGHT', '\\': 'BACKSLASH', ';': 'SEMICOLON', "'": 'QUOTE', ',': 'COMMA', '.': 'PERIOD', '/': 'SLASH', '`': 'BACKQUOTE', ' ': 'SPACE'};
const PUNCTUATION_CHARS = Object.fromEntries(Object.entries(PUNCTUATION_KEYS).map(([char, name]) => [name, char]));

// Offsets into each engine's scratch block. Every region is checked against the
// module's own type layout when the runtime loads.
const SC = {
  colors: 0, cursor: 784, style: 808, fg: 880, bg: 884, rowSelection: 888, cellsView: 896, tmp: 904,
  stop: 912, mode: 940, scroll: 944, scrollbar: 968, point: 992, selection: 1016, word: 1048, ref: 1072,
  format: 1084, out2: 1100, mouseSize: 1108, mousePos: 1144, outLen: 1152, str: 1156, color: 1164,
  out: 1168, utf8: 1296, graphemes: 1360, palette: 1616,
};
const SCRATCH_SIZE = 2400;
const SCRATCH_REGIONS = [
  ['colors', 'GhosttyRenderStateColors', 784], ['cursor', 'GhosttyRenderStateCursor', 24],
  ['style', 'GhosttyStyle', 72], ['rowSelection', 'GhosttyRenderStateRowSelection', 8],
  ['cellsView', 'GhosttyCellsView', 8], ['stop', 'GhosttyTerminalWriteStop', 28],
  ['mode', 'GhosttyTerminalModeConfig', 4], ['scroll', 'GhosttyTerminalScrollViewport', 24],
  ['scrollbar', 'GhosttyTerminalScrollbar', 24], ['point', 'GhosttyPoint', 24],
  ['selection', 'GhosttySelection', 32], ['word', 'GhosttyTerminalSelectWordOptions', 24],
  ['ref', 'GhosttyGridRef', 12], ['format', 'GhosttyTerminalSelectionFormatOptions', 16],
  ['mouseSize', 'GhosttyMouseEncoderSize', 36], ['mousePos', 'GhosttyMousePosition', 8],
  ['str', 'GhosttyString', 8],
];

let runtimePromise;
let nextEngineId = 1;

function loadRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const response = await fetch(wasmUrl);
      if (!response.ok) throw new Error(`Loading the terminal engine failed (HTTP ${response.status}).`);
      const {instance} = await WebAssembly.instantiate(await response.arrayBuffer(), {});
      return new Runtime(instance.exports);
    })();
    runtimePromise.catch(() => { runtimePromise = undefined; });
  }
  return runtimePromise;
}

function bits(lo, hi, field) {
  const {lsb, mask, width} = field;
  if (lsb >= 32) return (hi >>> (lsb - 32)) & mask;
  if (lsb + width <= 32) return (lo >>> lsb) & mask;
  return ((lo >>> lsb) | (hi << (32 - lsb))) & mask;
}

function parseHexColor(value) {
  const match = typeof value === 'string' && /^#?([0-9a-f]{6})$/i.exec(value);
  if (!match) return null;
  const n = parseInt(match[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

function keyName(code) {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  return code.replace(/([a-z])([A-Z0-9])/g, '$1_$2').toUpperCase();
}

class Runtime {
  constructor(x) {
    this.x = x;
    const ptr = x.ghostty_type_json();
    const bytes = new Uint8Array(x.memory.buffer);
    let end = ptr;
    while (bytes[end] !== 0) end++;
    const layout = JSON.parse(textDecoder.decode(bytes.subarray(ptr, end)));
    if (layout.abi?.pointer_size !== 4 || layout.abi?.endian !== 'little') throw new Error('Unexpected terminal engine ABI.');
    const types = this.types = layout.types;
    this.engines = new Map();
    this.resultNames = Object.fromEntries(Object.entries(types.GhosttyResult.values).map(([name, value]) => [value, name]));

    const size = name => {
      if (!types[name]) throw new Error(`Terminal engine lacks ${name}.`);
      return types[name].size;
    };
    for (const [region, type, capacity] of SCRATCH_REGIONS) {
      if (size(type) > capacity) throw new Error(`Terminal engine layout changed: ${type} does not fit ${region}.`);
    }
    this.size = size;
    const f = (type, field) => {
      const entry = types[type]?.fields?.[field];
      if (!entry) throw new Error(`Terminal engine lacks ${type}.${field}.`);
      return entry.offset;
    };
    this.o = {
      stopConsumed: f('GhosttyTerminalWriteStop', 'consumed'), stopReached: f('GhosttyTerminalWriteStop', 'reached'),
      stopByte: f('GhosttyTerminalWriteStop', 'byte'),
      colorsBg: f('GhosttyRenderStateColors', 'background'), colorsFg: f('GhosttyRenderStateColors', 'foreground'),
      colorsCursor: f('GhosttyRenderStateColors', 'cursor'), colorsHasCursor: f('GhosttyRenderStateColors', 'cursor_has_value'),
      colorsPalette: f('GhosttyRenderStateColors', 'palette'),
      cursorHas: f('GhosttyRenderStateCursor', 'viewport_has_value'), cursorX: f('GhosttyRenderStateCursor', 'viewport_x'),
      cursorY: f('GhosttyRenderStateCursor', 'viewport_y'), cursorWideTail: f('GhosttyRenderStateCursor', 'wide_tail'),
      cursorVisible: f('GhosttyRenderStateCursor', 'visible'), cursorStyle: f('GhosttyRenderStateCursor', 'visual_style'),
      styleUnderlineColor: f('GhosttyStyle', 'underline_color'), styleBold: f('GhosttyStyle', 'bold'),
      styleItalic: f('GhosttyStyle', 'italic'), styleFaint: f('GhosttyStyle', 'faint'), styleInverse: f('GhosttyStyle', 'inverse'),
      styleInvisible: f('GhosttyStyle', 'invisible'), styleStrike: f('GhosttyStyle', 'strikethrough'),
      styleOverline: f('GhosttyStyle', 'overline'), styleUnderline: f('GhosttyStyle', 'underline'),
      colorTag: f('GhosttyStyleColor', 'tag'), colorValue: f('GhosttyStyleColor', 'value'),
      rowSelStart: f('GhosttyRenderStateRowSelection', 'start_x'), rowSelEnd: f('GhosttyRenderStateRowSelection', 'end_x'),
      viewPtr: f('GhosttyCellsView', 'ptr'), viewLen: f('GhosttyCellsView', 'len'),
      modeMode: f('GhosttyTerminalModeConfig', 'mode'), modeValue: f('GhosttyTerminalModeConfig', 'value'),
      scrollTag: f('GhosttyTerminalScrollViewport', 'tag'), scrollValue: f('GhosttyTerminalScrollViewport', 'value'),
      scrollbarOffset: f('GhosttyTerminalScrollbar', 'offset'),
      pointTag: f('GhosttyPoint', 'tag'), pointValue: f('GhosttyPoint', 'value'),
      coordX: f('GhosttyPointCoordinate', 'x'), coordY: f('GhosttyPointCoordinate', 'y'),
      selStart: f('GhosttySelection', 'start'), selEnd: f('GhosttySelection', 'end'), selRect: f('GhosttySelection', 'rectangle'),
      wordRef: f('GhosttyTerminalSelectWordOptions', 'ref'),
      formatEmit: f('GhosttyTerminalSelectionFormatOptions', 'emit'), formatUnwrap: f('GhosttyTerminalSelectionFormatOptions', 'unwrap'),
      formatTrim: f('GhosttyTerminalSelectionFormatOptions', 'trim'), formatSelection: f('GhosttyTerminalSelectionFormatOptions', 'selection'),
      msWidth: f('GhosttyMouseEncoderSize', 'screen_width'), msHeight: f('GhosttyMouseEncoderSize', 'screen_height'),
      msCellWidth: f('GhosttyMouseEncoderSize', 'cell_width'), msCellHeight: f('GhosttyMouseEncoderSize', 'cell_height'),
      posX: f('GhosttyMousePosition', 'x'), posY: f('GhosttyMousePosition', 'y'),
      strPtr: f('GhosttyString', 'ptr'), strLen: f('GhosttyString', 'len'),
    };
    const v = name => {
      if (!types[name]?.values) throw new Error(`Terminal engine lacks ${name}.`);
      return types[name].values;
    };
    this.k = {
      result: v('GhosttyResult'), opt: v('GhosttyTerminalOption'), data: v('GhosttyTerminalData'),
      screen: v('GhosttyTerminalScreen'), boundary: v('GhosttyTerminalBoundary'), decoder: v('GhosttySnapshotDecoderData'),
      rs: v('GhosttyRenderStateData'), dirty: v('GhosttyRenderStateDirty'), row: v('GhosttyRenderStateRowData'),
      cell: v('GhosttyRenderStateRowCellsData'), content: v('GhosttyCellContentTag'), wide: v('GhosttyCellWide'),
      cursor: v('GhosttyRenderStateCursorVisualStyle'), color: v('GhosttyStyleColorTag'), underline: v('GhosttySgrUnderline'),
      point: v('GhosttyPointTag'), scroll: v('GhosttyTerminalScrollViewportTag'), format: v('GhosttyFormatterFormat'),
      keyAction: v('GhosttyKeyAction'), key: v('GhosttyKey'), mouseAction: v('GhosttyMouseAction'),
      mouseButton: v('GhosttyMouseButton'), mouseOpt: v('GhosttyMouseEncoderOption'), focus: v('GhosttyFocusEvent'),
    };
    const cell = types.GhosttyCell?.bits;
    if (!cell) throw new Error('Terminal engine lacks the GhosttyCell layout.');
    const field = (lsb, width) => ({lsb, width, mask: width >= 32 ? -1 : (1 << width) - 1});
    this.cellBits = {
      tag: field(cell.content_tag.lsb, cell.content_tag.width),
      codepoint: field(cell.content.lsb + cell.content.arms.CODEPOINT.bits.codepoint.lsb, cell.content.arms.CODEPOINT.bits.codepoint.width),
      style: field(cell.style_id.lsb, cell.style_id.width),
      wide: field(cell.wide.lsb, cell.wide.width),
    };

    const table = x.__indirect_function_table;
    const trampoline = new WebAssembly.Module(TRAMPOLINE_WASM);
    const callback = fn => {
      const index = table.grow(1);
      table.set(index, new WebAssembly.Instance(trampoline, {env: {f: fn}}).exports.f);
      return index;
    };
    this.bellCallback = callback((_terminal, id) => { const engine = this.engines.get(id); if (engine) engine.bellPending = true; });
    this.titleCallback = callback((_terminal, id) => { const engine = this.engines.get(id); if (engine) engine.titlePending = true; });
  }

  view() {
    const buffer = this.x.memory.buffer;
    if (buffer !== this.buffer) {
      this.buffer = buffer;
      this.dataView = new DataView(buffer);
      this.bytes = new Uint8Array(buffer);
    }
    return this.dataView;
  }

  u8() {
    this.view();
    return this.bytes;
  }
}

export async function createTerminal(element, options = {}) {
  const runtime = await loadRuntime();
  return new TerminalEngine(runtime, element, options);
}

class TerminalEngine {
  constructor(rt, element, options) {
    this.rt = rt;
    this.x = rt.x;
    this.element = element;
    this.options = options;
    this.id = nextEngineId++;
    this.fontSize = options.fontSize || 14;
    this.events = [];
    this.isReady = false;
    this.disposed = false;
    this.phase = 'snapshot';
    this.pending = new Uint8Array(65536);
    this.pendingLength = 0;
    this.scanPosition = 0;
    this.apc = null;
    this.nonce = '';
    this.focused = false;
    this.fullRedraw = true;
    this.gridCols = 0;
    this.gridRows = 0;
    this.lastCursorRow = -1;
    this.cursorKey = '';
    this.colorKey = '';
    this.cssCache = new Map();
    this.inputBuffer = 0;
    this.inputCapacity = 0;
    this.gesture = null;
    this.selectionAnchor = null;
    this.lastProposal = '';

    const x = this.x;
    this.sc = this.#alloc(SCRATCH_SIZE);
    this.slot = x.ghostty_wasm_alloc_opaque();
    this.rowIteratorSlot = x.ghostty_wasm_alloc_opaque();
    this.cellsSlot = x.ghostty_wasm_alloc_opaque();
    if (!this.slot || !this.rowIteratorSlot || !this.cellsSlot) throw new Error('Terminal engine is out of memory.');
    this.#check(x.ghostty_render_state_row_iterator_new(0, this.rowIteratorSlot), 'row iterator');
    this.rowIterator = rt.view().getUint32(this.rowIteratorSlot, true);
    this.#check(x.ghostty_render_state_row_cells_new(0, this.cellsSlot), 'row cells');
    this.cells = rt.view().getUint32(this.cellsSlot, true);
    this.keyEncoder = this.#make(slot => x.ghostty_key_encoder_new(0, slot), 'key encoder');
    this.keyEvent = this.#make(slot => x.ghostty_key_event_new(0, slot), 'key event');
    this.mouseEncoder = this.#make(slot => x.ghostty_mouse_encoder_new(0, slot), 'mouse encoder');
    this.mouseEvent = this.#make(slot => x.ghostty_mouse_event_new(0, slot), 'mouse event');
    this.renderState = this.#make(slot => x.ghostty_render_state_new(0, slot), 'render state');
    // A blank terminal until the stream's snapshot replaces it.
    this.terminal = this.#make(slot => x.ghostty_terminal_new(0, slot, 80, 24), 'terminal');
    this.#configureTerminal();
    rt.engines.set(this.id, this);

    this.#buildDom();
    this.#measure();
    this.#schedule();
  }

  get cols() { return this.#terminalU16(this.rt.k.data.COLS); }
  get rows() { return this.#terminalU16(this.rt.k.data.ROWS); }
  get ready() { return this.isReady; }

  // Feed stream bytes (everything after the WELCOME), in order.
  ingest(bytes, nonce) {
    if (this.disposed) return;
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    this.nonce = String(nonce);
    if (this.phase === 'snapshot') {
      this.#appendPending(bytes);
      const end = this.#snapshotEnd();
      if (end < 0) return;
      const rest = this.pending.slice(end, this.pendingLength);
      this.#restoreSnapshot(this.pending.subarray(0, end));
      this.pending = null;
      this.phase = 'live';
      if (rest.length) this.#feed(rest);
    } else {
      this.#feed(bytes);
    }
    this.#afterOutput();
  }

  // Write VT bytes straight into the local emulator, without Rex message handling.
  write(data) {
    if (this.disposed) return;
    const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
    if (!bytes.length) return;
    const ptr = this.#input(bytes.length);
    this.rt.u8().set(bytes, ptr);
    this.x.ghostty_terminal_vt_write(this.terminal, ptr, bytes.length);
    this.#afterOutput();
  }

  reset() {
    if (this.disposed) return;
    this.x.ghostty_terminal_reset(this.terminal);
    this.fullRedraw = true;
    this.#schedule();
  }

  resize(cols, rows) {
    if (this.disposed) return;
    this.#check(this.x.ghostty_terminal_resize(this.terminal, cols, rows, this.cellW, this.cellH), 'resize');
    this.fullRedraw = true;
    this.#schedule();
  }

  // Propose the size that fills the element. Always reports through onResize.
  fit() {
    if (this.disposed) return null;
    const proposal = this.#proposal();
    if (!proposal) return null;
    this.lastProposal = proposal.key;
    this.#emit('onResize', proposal.cols, proposal.rows, proposal.cell);
    return {cols: proposal.cols, rows: proposal.rows};
  }

  focus() {
    if (!this.disposed) this.input.focus({preventScroll: true});
  }

  setFontSize(px) {
    if (this.disposed || !(px > 0)) return;
    this.fontSize = px;
    this.#measure();
    this.#schedule();
    this.fit();
  }

  getSelection() {
    if (this.disposed) return '';
    const {x, rt} = this, o = rt.o, k = rt.k;
    const opts = this.sc + SC.format;
    rt.u8().fill(0, opts, opts + rt.size('GhosttyTerminalSelectionFormatOptions'));
    const dv = rt.view();
    dv.setUint32(opts, rt.size('GhosttyTerminalSelectionFormatOptions'), true);
    dv.setInt32(opts + o.formatEmit, k.format.PLAIN, true);
    dv.setUint8(opts + o.formatUnwrap, 1);
    dv.setUint8(opts + o.formatTrim, 1);
    dv.setUint32(opts + o.formatSelection, 0, true);
    const out = this.sc + SC.out2;
    const result = x.ghostty_terminal_selection_format_alloc(this.terminal, 0, opts, out, out + 4);
    if (result === k.result.NO_VALUE) return '';
    this.#check(result, 'selection format');
    const ptr = rt.view().getUint32(out, true), len = rt.view().getUint32(out + 4, true);
    const text = textDecoder.decode(rt.u8().slice(ptr, ptr + len));
    x.ghostty_free(0, ptr, len);
    return text;
  }

  clearSelection() {
    if (this.disposed) return;
    this.x.ghostty_terminal_set(this.terminal, this.rt.k.opt.SELECTION, 0);
    this.selectionAnchor = null;
    this.fullRedraw = true;
    this.#schedule();
  }

  // Paste text the way the terminal's modes ask for (bracketed paste, unsafe bytes stripped).
  paste(text) {
    if (this.disposed || !text) return;
    const x = this.x, rt = this.rt;
    const bytes = textEncoder.encode(text);
    const data = this.#alloc(bytes.length);
    let out = 0, outSize = 0;
    try {
      rt.u8().set(bytes, data);
      const bracketed = this.#mode(2004, false) ? 1 : 0;
      const lenPtr = this.sc + SC.outLen;
      x.ghostty_paste_encode(data, bytes.length, bracketed, 0, 0, lenPtr);
      outSize = rt.view().getUint32(lenPtr, true);
      if (!outSize) return;
      out = this.#alloc(outSize);
      this.#check(x.ghostty_paste_encode(data, bytes.length, bracketed, out, outSize, lenPtr), 'paste encode');
      this.#sendBytes(rt.u8().slice(out, out + rt.view().getUint32(lenPtr, true)));
    } finally {
      x.ghostty_wasm_free(data, bytes.length);
      if (out) x.ghostty_wasm_free(out, outSize);
    }
    this.#scrollToBottom();
  }

  // Send one key press, encoded for the terminal's current modes (cursor keys,
  // Kitty keyboard protocol, ...). `key` uses KeyboardEvent.key names.
  sendKey({key, ctrl = false, alt = false, shift = false, meta = false}) {
    if (this.disposed || !key) return;
    const mods = (shift ? MODS.shift : 0) | (ctrl ? MODS.ctrl : 0) | (alt ? MODS.alt : 0) | (meta ? MODS.super : 0);
    const printable = [...key].length === 1;
    const event = {
      key: this.#keyFromName(key), mods, text: printable ? key : '',
      unshifted: printable ? key.toLowerCase().codePointAt(0) : 0,
    };
    this.#encodeKey(event, this.rt.k.keyAction.PRESS);
    this.#encodeKey(event, this.rt.k.keyAction.RELEASE);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    if (this.gesture) clearTimeout(this.gesture.timer);
    this.observer.disconnect();
    this.listeners.abort();
    this.element.replaceChildren();
    const x = this.x;
    x.ghostty_render_state_row_cells_free(this.cells);
    x.ghostty_render_state_row_iterator_free(this.rowIterator);
    x.ghostty_render_state_free(this.renderState);
    x.ghostty_key_event_free(this.keyEvent);
    x.ghostty_key_encoder_free(this.keyEncoder);
    x.ghostty_mouse_event_free(this.mouseEvent);
    x.ghostty_mouse_encoder_free(this.mouseEncoder);
    x.ghostty_terminal_free(this.terminal);
    x.ghostty_wasm_free_opaque(this.slot);
    x.ghostty_wasm_free_opaque(this.rowIteratorSlot);
    x.ghostty_wasm_free_opaque(this.cellsSlot);
    x.ghostty_wasm_free(this.sc, SCRATCH_SIZE);
    if (this.inputBuffer) x.ghostty_wasm_free(this.inputBuffer, this.inputCapacity);
    this.rt.engines.delete(this.id);
    this.events.length = 0;
  }

  // ---- Stream ----

  #appendPending(bytes) {
    const needed = this.pendingLength + bytes.length;
    if (needed > this.pending.length) {
      const grown = new Uint8Array(Math.max(needed, this.pending.length * 2));
      grown.set(this.pending.subarray(0, this.pendingLength));
      this.pending = grown;
    }
    this.pending.set(bytes, this.pendingLength);
    this.pendingLength = needed;
  }

  // Returns the snapshot's length once its FINISH record has arrived, else -1.
  #snapshotEnd() {
    const bytes = this.pending, length = this.pendingLength;
    if (length < 10) return -1;
    if (this.scanPosition === 0) {
      if (textDecoder.decode(bytes.subarray(0, 8)) !== 'GHOSTSNP') throw new Error('The terminal stream did not start with a Ghostty snapshot.');
      const version = bytes[8] | (bytes[9] << 8);
      if (version !== 1) throw new Error(`The host sent Ghostty snapshot version ${version}; this app reads version 1.`);
      this.scanPosition = 10;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, length);
    while (this.scanPosition + 10 <= length) {
      const tag = view.getUint16(this.scanPosition, true);
      const next = this.scanPosition + 10 + view.getUint32(this.scanPosition + 2, true);
      if (next > length) return -1;
      this.scanPosition = next;
      if (tag === SNAPSHOT_TAG_FINISH) return next;
    }
    return -1;
  }

  #restoreSnapshot(bytes) {
    const {x, rt} = this;
    const ptr = this.#alloc(bytes.length);
    let decoder = 0, terminal = 0;
    try {
      rt.u8().set(bytes, ptr);
      this.#check(x.ghostty_snapshot_decoder_new_buf(0, this.slot, ptr, bytes.length), 'snapshot decoder');
      decoder = x.ghostty_wasm_take_opaque(this.slot);
      this.#check(x.ghostty_snapshot_decoder_decode(decoder, this.slot), 'snapshot decode');
      terminal = x.ghostty_wasm_take_opaque(this.slot);
      const used = this.sc + SC.tmp;
      if (x.ghostty_snapshot_decoder_get(decoder, rt.k.decoder.SOURCE_OFFSET, used) !== 0 || rt.view().getUint32(used, true) !== bytes.length) {
        throw new Error('The terminal snapshot was not fully consumed.');
      }
    } catch (error) {
      if (terminal) x.ghostty_terminal_free(terminal);
      throw error;
    } finally {
      if (decoder) x.ghostty_snapshot_decoder_free(decoder);
      x.ghostty_wasm_free(ptr, bytes.length);
    }
    x.ghostty_terminal_free(this.terminal);
    this.terminal = terminal;
    this.#configureTerminal();
    // A render state only ever follows one terminal.
    x.ghostty_render_state_free(this.renderState);
    this.renderState = this.#make(slot => x.ghostty_render_state_new(0, slot), 'render state');
    this.selectionAnchor = null;
    this.titlePending = true;
    this.fullRedraw = true;
  }

  #configureTerminal() {
    const {x, rt} = this, opt = rt.k.opt;
    x.ghostty_terminal_set(this.terminal, opt.USERDATA, this.id);
    x.ghostty_terminal_set(this.terminal, opt.BELL, rt.bellCallback);
    x.ghostty_terminal_set(this.terminal, opt.TITLE_CHANGED, rt.titleCallback);
  }

  #feed(bytes) {
    const {x, rt} = this, k = rt.k, o = rt.o;
    const length = bytes.length;
    const ptr = this.#input(length);
    rt.u8().set(bytes, ptr);
    const stop = this.sc + SC.stop;
    const want = k.boundary.APC_START | k.boundary.APC_END;
    let offset = 0;
    while (offset < length) {
      rt.view().setUint32(stop, rt.size('GhosttyTerminalWriteStop'), true);
      const result = x.ghostty_terminal_vt_write_until(this.terminal, ptr + offset, length - offset, want, stop);
      if (result === k.result.NO_VALUE) {
        if (this.apc) this.#apcAppend(bytes, offset, length);
        break;
      }
      this.#check(result, 'VT write');
      const view = rt.view();
      const consumed = view.getUint32(stop + o.stopConsumed, true);
      const reached = view.getUint32(stop + o.stopReached, true);
      const byte = view.getUint8(stop + o.stopByte);
      const start = offset;
      offset += consumed;
      if ((reached & k.boundary.APC_END) && this.apc) {
        // The ending byte (ESC of ST, or 0x9C) is the last consumed byte.
        this.#apcAppend(bytes, start, offset - 1);
        this.#apcFinish();
      }
      // SOS and PM strings report APC_START too; only `_`/0x9F start an APC.
      if (reached & k.boundary.APC_START) this.apc = byte === 0x5f || byte === 0x9f ? {parts: [], size: 0, overflow: false} : null;
    }
  }

  #apcAppend(bytes, from, to) {
    const apc = this.apc;
    if (!apc || to <= from || apc.overflow) return;
    apc.size += to - from;
    if (apc.size > MAX_REX_MESSAGE) {
      apc.overflow = true;
      apc.parts = [];
      return;
    }
    apc.parts.push(bytes.slice(from, to));
  }

  #apcFinish() {
    const apc = this.apc;
    this.apc = null;
    if (!apc || apc.overflow || apc.size < 6) return;
    const joined = new Uint8Array(apc.size);
    let at = 0;
    for (const part of apc.parts) { joined.set(part, at); at += part.length; }
    const text = textDecoder.decode(joined);
    if (!text.startsWith('rex1;')) return;
    const split = text.indexOf(';', 5);
    if (split < 0 || text.slice(5, split) !== this.nonce) return;
    let message;
    try { message = JSON.parse(text.slice(split + 1)); } catch { return; }
    this.#rexMessage(message);
  }

  #rexMessage(message) {
    switch (message?.type) {
      case 'resize': {
        const cols = message.cols >>> 0, rows = message.rows >>> 0;
        if (!cols || !rows) return;
        const cellWidthPx = message.cell_width_px >>> 0, cellHeightPx = message.cell_height_px >>> 0;
        this.#check(this.x.ghostty_terminal_resize(this.terminal, cols, rows, cellWidthPx || this.cellW, cellHeightPx || this.cellH), 'resize');
        this.fullRedraw = true;
        this.#emit('onRemoteResize', {cols, rows, cellWidthPx, cellHeightPx, owner: message.owner ?? null});
        if (!this.isReady) {
          this.isReady = true;
          this.#emit('onReady', {cols, rows});
        }
        break;
      }
      case 'theme':
        this.#applyTheme(message);
        this.#emit('onTheme', message);
        break;
      case 'child_exited':
        this.#emit('onChildExit', message.exit_code);
        break;
    }
  }

  // Each theme replaces the previous one; a missing color is the built-in one.
  #applyTheme(theme) {
    const {x, rt} = this, opt = rt.k.opt;
    const colorPtr = this.sc + SC.color;
    const setColor = (option, value) => {
      const rgb = parseHexColor(value);
      if (!rgb) {
        x.ghostty_terminal_set(this.terminal, option, 0);
        return;
      }
      rt.u8().set(rgb, colorPtr);
      x.ghostty_terminal_set(this.terminal, option, colorPtr);
    };
    setColor(opt.COLOR_FOREGROUND, theme.foreground);
    setColor(opt.COLOR_BACKGROUND, theme.background);
    setColor(opt.COLOR_CURSOR, theme.cursor);
    const entries = Array.isArray(theme.palette) ? theme.palette : [];
    if (!entries.length) {
      x.ghostty_terminal_set(this.terminal, opt.COLOR_PALETTE, 0);
    } else {
      const palette = this.sc + SC.palette;
      x.ghostty_color_palette_default(palette);
      for (const entry of entries) {
        const match = /^(\d{1,3})=(#?[0-9a-f]{6})$/i.exec(String(entry));
        if (!match || Number(match[1]) > 255) continue;
        rt.u8().set(parseHexColor(match[2]), palette + 3 * Number(match[1]));
      }
      x.ghostty_terminal_set(this.terminal, opt.COLOR_PALETTE, palette);
    }
    this.fullRedraw = true;
  }

  #afterOutput() {
    if (this.titlePending) {
      this.titlePending = false;
      this.#emit('onTitle', this.#title());
    }
    if (this.bellPending) {
      this.bellPending = false;
      this.#emit('onBell');
    }
    this.#schedule();
  }

  #title() {
    const {x, rt} = this, o = rt.o;
    const str = this.sc + SC.str;
    rt.u8().fill(0, str, str + 8);
    if (x.ghostty_terminal_get(this.terminal, rt.k.data.TITLE, str) !== 0) return '';
    const ptr = rt.view().getUint32(str + o.strPtr, true), len = rt.view().getUint32(str + o.strLen, true);
    return len ? textDecoder.decode(rt.u8().slice(ptr, ptr + len)) : '';
  }

  // Callbacks run after the current call finishes, never inside a VT write.
  #emit(name, ...args) {
    if (this.disposed) return;
    if (this.events.push([name, args]) === 1) queueMicrotask(() => this.#flush());
  }

  #flush() {
    const events = this.events.splice(0);
    for (const [name, args] of events) {
      const fn = this.options[name];
      if (typeof fn !== 'function' || this.disposed) continue;
      try { fn(...args); } catch (error) { console.error(`terminal ${name} handler failed`, error); }
    }
  }

  // ---- Rendering ----

  #buildDom() {
    const element = this.element;
    this.listeners = new AbortController();
    const signal = this.listeners.signal;
    element.replaceChildren();
    if (getComputedStyle(element).position === 'static') element.style.position = 'relative';
    Object.assign(element.style, {overflow: 'hidden', touchAction: 'none', userSelect: 'none', webkitUserSelect: 'none', webkitTouchCallout: 'none'});

    const canvas = this.canvas = document.createElement('canvas');
    Object.assign(canvas.style, {position: 'absolute', left: '0', top: '0', display: 'block'});
    this.ctx = canvas.getContext('2d', {alpha: false});

    const input = this.input = document.createElement('textarea');
    for (const [name, value] of [['autocapitalize', 'off'], ['autocomplete', 'off'], ['autocorrect', 'off'], ['spellcheck', 'false'], ['aria-label', 'Terminal input'], ['enterkeyhint', 'enter'], ['rows', '1'], ['wrap', 'off']]) input.setAttribute(name, value);
    Object.assign(input.style, {
      position: 'absolute', left: '0', top: '0', width: '2em', height: '1.4em', margin: '0', padding: '0', border: '0',
      outline: 'none', resize: 'none', overflow: 'hidden', opacity: '0', background: 'transparent', color: 'transparent',
      caretColor: 'transparent', fontSize: '16px', whiteSpace: 'pre', pointerEvents: 'none', zIndex: '1',
    });

    const preview = this.preview = document.createElement('span');
    Object.assign(preview.style, {
      position: 'absolute', left: '0', top: '0', display: 'none', zIndex: '2', pointerEvents: 'none', whiteSpace: 'pre',
      fontFamily: FONT_FAMILY, background: '#2d3a4f', color: '#ffffff', textDecoration: 'underline',
    });
    element.append(canvas, input, preview);
    this.#resetInput();

    input.addEventListener('keydown', e => this.#onKeyDown(e), {signal});
    input.addEventListener('keyup', e => this.#onKeyUp(e), {signal});
    input.addEventListener('input', e => this.#onInput(e), {signal});
    input.addEventListener('compositionstart', () => { this.composing = true; }, {signal});
    input.addEventListener('compositionupdate', e => this.#showPreview(e.data || ''), {signal});
    input.addEventListener('compositionend', e => this.#onCompositionEnd(e), {signal});
    input.addEventListener('paste', e => {
      e.preventDefault();
      this.paste(e.clipboardData?.getData('text/plain') || '');
    }, {signal});
    input.addEventListener('focus', () => {
      if (!this.composing) this.#resetInput();
      this.#setFocused(true);
    }, {signal});
    input.addEventListener('blur', () => this.#setFocused(false), {signal});
    element.addEventListener('pointerdown', e => this.#onPointerDown(e), {signal});
    element.addEventListener('pointermove', e => this.#onPointerMove(e), {signal});
    element.addEventListener('pointerup', e => this.#onPointerUp(e), {signal});
    element.addEventListener('pointercancel', () => this.#cancelGesture(), {signal});
    // Keep focus (and the soft keyboard) on the textarea when the canvas is tapped.
    element.addEventListener('mousedown', e => e.preventDefault(), {signal});
    element.addEventListener('contextmenu', e => e.preventDefault(), {signal});
    element.addEventListener('wheel', e => this.#onWheel(e), {signal, passive: false});

    this.observer = new ResizeObserver(() => this.#onElementResize());
    this.observer.observe(element);
  }

  #measure() {
    this.dpr = window.devicePixelRatio || 1;
    const px = this.fontSize * this.dpr;
    const base = `${px}px ${FONT_FAMILY}`;
    this.fonts = [base, `bold ${base}`, `italic ${base}`, `italic bold ${base}`];
    const ctx = this.ctx;
    ctx.font = base;
    const metrics = ctx.measureText('M'.repeat(32));
    const ascent = metrics.fontBoundingBoxAscent ?? px * 0.8;
    const descent = metrics.fontBoundingBoxDescent ?? px * 0.2;
    this.cellW = Math.max(1, Math.round(metrics.width / 32));
    this.cellH = Math.max(1, Math.round(Math.max(px * LINE_HEIGHT, ascent + descent)));
    this.baseline = Math.round((this.cellH - ascent - descent) / 2 + ascent);
    this.lineWidth = Math.max(1, Math.round(this.dpr));
    this.metricsChanged = true;
    this.fullRedraw = true;
  }

  #schedule() {
    if (!this.frame && !this.disposed) this.frame = requestAnimationFrame(() => { this.frame = 0; this.#render(); });
  }

  #layoutCanvas(cols, rows) {
    this.gridCols = cols;
    this.gridRows = rows;
    this.metricsChanged = false;
    this.canvas.width = cols * this.cellW;
    this.canvas.height = rows * this.cellH;
    this.ctx.textBaseline = 'alphabetic';
    this.ctxFont = '';
    this.ctxFill = '';
    this.fullRedraw = true;
    this.#placeCanvas();
  }

  // Show the whole grid; scale it down when the server size is larger than the element.
  #placeCanvas() {
    const naturalW = this.canvas.width / this.dpr, naturalH = this.canvas.height / this.dpr;
    if (!naturalW || !naturalH) return;
    const availW = this.element.clientWidth || naturalW, availH = this.element.clientHeight || naturalH;
    this.scale = Math.min(1, availW / naturalW, availH / naturalH);
    this.canvas.style.width = `${naturalW * this.scale}px`;
    this.canvas.style.height = `${naturalH * this.scale}px`;
  }

  #render() {
    if (this.disposed) return;
    const {x, rt} = this, k = rt.k, o = rt.o;
    const state = this.renderState, tmp = this.sc + SC.tmp;
    this.#check(x.ghostty_render_state_update(state, this.terminal), 'render update');
    x.ghostty_render_state_get(state, k.rs.COLS, tmp);
    const cols = rt.view().getUint16(tmp, true);
    x.ghostty_render_state_get(state, k.rs.ROWS, tmp);
    const rows = rt.view().getUint16(tmp, true);
    if (cols !== this.gridCols || rows !== this.gridRows || this.metricsChanged) this.#layoutCanvas(cols, rows);
    x.ghostty_render_state_get(state, k.rs.DIRTY, tmp);
    const dirty = rt.view().getInt32(tmp, true);

    const colors = this.sc + SC.colors;
    rt.view().setUint32(colors, rt.size('GhosttyRenderStateColors'), true);
    this.#check(x.ghostty_render_state_get(state, k.rs.COLORS, colors), 'colors');
    const bg = this.#rgb(colors + o.colorsBg), fg = this.#rgb(colors + o.colorsFg);
    const cursorColor = rt.u8()[colors + o.colorsHasCursor] ? this.#rgb(colors + o.colorsCursor) : fg;
    const cursor = this.#cursor(cursorColor, bg);
    const colorKey = `${bg}:${fg}`;
    const full = this.fullRedraw || dirty === k.dirty.FULL || colorKey !== this.colorKey;
    if (!full && dirty === k.dirty.FALSE && cursor.key === this.cursorKey) return;

    this.element.style.background = this.#css(bg);
    const frame = {bg, fg, colors, cursor, cols};
    x.ghostty_render_state_get(state, k.rs.ROW_ITERATOR, this.rowIteratorSlot);
    let y = 0;
    while (y < rows && x.ghostty_render_state_row_iterator_next(this.rowIterator)) {
      let draw = full || y === cursor.y || y === this.lastCursorRow;
      if (!draw) {
        x.ghostty_render_state_row_get(this.rowIterator, k.row.DIRTY, tmp);
        draw = rt.u8()[tmp] !== 0;
      }
      if (draw) this.#drawRow(y, frame);
      y++;
    }
    x.ghostty_render_state_clean(state);
    this.fullRedraw = false;
    this.colorKey = colorKey;
    this.cursorKey = cursor.key;
    this.lastCursorRow = cursor.y;
    this.#placeInput(cursor);
  }

  #cursor(color, bg) {
    const {x, rt} = this, k = rt.k, o = rt.o;
    const ptr = this.sc + SC.cursor;
    rt.view().setUint32(ptr, rt.size('GhosttyRenderStateCursor'), true);
    this.#check(x.ghostty_render_state_get(this.renderState, k.rs.CURSOR, ptr), 'cursor');
    const view = rt.view();
    const visible = view.getUint8(ptr + o.cursorHas) !== 0 && view.getUint8(ptr + o.cursorVisible) !== 0;
    let cx = view.getUint16(ptr + o.cursorX, true);
    const cy = view.getUint16(ptr + o.cursorY, true);
    if (view.getUint8(ptr + o.cursorWideTail) && cx > 0) cx--;
    const style = this.focused ? view.getInt32(ptr + o.cursorStyle, true) : k.cursor.BLOCK_HOLLOW;
    return {
      visible, x: cx, y: visible ? cy : -1, style, color, textColor: bg,
      block: visible && style === k.cursor.BLOCK, posY: cy,
      key: `${visible}:${cx}:${cy}:${style}:${color}`,
    };
  }

  #drawRow(y, frame) {
    const {x, rt, ctx, cellW: cw, cellH: ch} = this, k = rt.k, o = rt.o, cb = rt.cellBits;
    const sc = this.sc, top = y * ch, {cursor, cols} = frame;
    x.ghostty_render_state_row_get(this.rowIterator, k.row.CELLS, this.cellsSlot);
    x.ghostty_render_state_row_get(this.rowIterator, k.row.CELLS_RAW, sc + SC.cellsView);
    let view = rt.view();
    const rawPtr = view.getUint32(sc + SC.cellsView + o.viewPtr, true);
    const rawLen = view.getUint32(sc + SC.cellsView + o.viewLen, true);
    const selPtr = sc + SC.rowSelection;
    view.setUint32(selPtr, rt.size('GhosttyRenderStateRowSelection'), true);
    let selStart = -1, selEnd = -2;
    if (x.ghostty_render_state_row_get(this.rowIterator, k.row.SELECTION, selPtr) === 0) {
      view = rt.view();
      selStart = view.getUint16(selPtr + o.rowSelStart, true);
      selEnd = view.getUint16(selPtr + o.rowSelEnd, true);
    }

    this.#fill(frame.bg);
    ctx.fillRect(0, top, cols * cw, ch);
    const count = Math.min(cols, rawLen);
    for (let cx = 0; cx < count; cx++) {
      view = rt.view();
      const lo = view.getUint32(rawPtr + cx * 8, true), hi = view.getUint32(rawPtr + cx * 8 + 4, true);
      const tag = bits(lo, hi, cb.tag), wide = bits(lo, hi, cb.wide);
      if (wide === k.wide.SPACER_TAIL) continue;
      const styled = bits(lo, hi, cb.style) !== 0;
      if (styled || tag !== k.content.CODEPOINT) x.ghostty_render_state_row_cells_select(this.cells, cx);
      let text = '';
      if (tag === k.content.CODEPOINT) {
        const codepoint = bits(lo, hi, cb.codepoint);
        if (codepoint > 32 && codepoint <= 0x10ffff) text = String.fromCodePoint(codepoint);
      } else if (tag === k.content.CODEPOINT_GRAPHEME) {
        text = this.#graphemes();
      }
      let fg = frame.fg, bg = null, style = null;
      if (styled || tag !== k.content.CODEPOINT) {
        if (x.ghostty_render_state_row_cells_get(this.cells, k.cell.BG_COLOR, sc + SC.bg) === 0) bg = this.#rgb(sc + SC.bg);
        if (styled) {
          if (x.ghostty_render_state_row_cells_get(this.cells, k.cell.FG_COLOR, sc + SC.fg) === 0) fg = this.#rgb(sc + SC.fg);
          style = this.#style(frame, fg);
        }
      }
      if (style?.inverse) { const swap = fg; fg = bg ?? frame.bg; bg = swap; }
      if (cx >= selStart && cx <= selEnd) { const swap = fg; fg = bg ?? frame.bg; bg = swap; }
      if (cursor.block && y === cursor.y && cx === cursor.x) { bg = cursor.color; fg = cursor.textColor; }
      const span = wide === k.wide.WIDE ? 2 : 1;
      const left = cx * cw;
      if (bg !== null) {
        this.#fill(bg);
        ctx.fillRect(left, top, span * cw, ch);
      }
      if (text && !style?.invisible) {
        const font = this.fonts[(style?.bold ? 1 : 0) + (style?.italic ? 2 : 0)];
        if (font !== this.ctxFont) { ctx.font = font; this.ctxFont = font; }
        this.#fill(fg);
        if (style?.faint) ctx.globalAlpha = 0.6;
        ctx.fillText(text, left, top + this.baseline);
        if (style?.faint) ctx.globalAlpha = 1;
      }
      if (style && (style.underline || style.strike || style.overline)) this.#decorate(style, fg, left, top, span * cw);
    }

    if (cursor.visible && !cursor.block && y === cursor.y) {
      const left = cursor.x * cw, lw = this.lineWidth * 2;
      if (cursor.style === k.cursor.BAR) {
        this.#fill(cursor.color);
        ctx.fillRect(left, top, lw, ch);
      } else if (cursor.style === k.cursor.UNDERLINE) {
        this.#fill(cursor.color);
        ctx.fillRect(left, top + ch - lw, cw, lw);
      } else {
        ctx.strokeStyle = this.#css(cursor.color);
        ctx.lineWidth = this.lineWidth;
        ctx.strokeRect(left + this.lineWidth / 2, top + this.lineWidth / 2, cw - this.lineWidth, ch - this.lineWidth);
      }
    }
  }

  #graphemes() {
    const {x, rt} = this, k = rt.k;
    const tmp = this.sc + SC.tmp;
    if (x.ghostty_render_state_row_cells_get(this.cells, k.cell.GRAPHEMES_LEN, tmp) !== 0) return '';
    const count = rt.view().getUint32(tmp, true);
    if (!count) return '';
    const own = count > 64;
    const buffer = own ? this.#alloc(count * 4) : this.sc + SC.graphemes;
    try {
      if (x.ghostty_render_state_row_cells_get(this.cells, k.cell.GRAPHEMES_BUF, buffer) !== 0) return '';
      const view = rt.view(), codepoints = [];
      for (let i = 0; i < count; i++) {
        const codepoint = view.getUint32(buffer + i * 4, true);
        if (codepoint <= 0x10ffff) codepoints.push(codepoint);
      }
      return String.fromCodePoint(...codepoints);
    } finally {
      if (own) x.ghostty_wasm_free(buffer, count * 4);
    }
  }

  #style(frame, fg) {
    const {x, rt} = this, k = rt.k, o = rt.o;
    const ptr = this.sc + SC.style;
    rt.view().setUint32(ptr, rt.size('GhosttyStyle'), true);
    if (x.ghostty_render_state_row_cells_get(this.cells, k.cell.STYLE, ptr) !== 0) return null;
    const u8 = rt.u8(), view = rt.view();
    const underline = view.getInt32(ptr + o.styleUnderline, true);
    let underlineColor = fg;
    const colorPtr = ptr + o.styleUnderlineColor;
    const colorTag = view.getInt32(colorPtr + o.colorTag, true);
    if (colorTag === k.color.RGB) underlineColor = this.#rgb(colorPtr + o.colorValue);
    else if (colorTag === k.color.PALETTE) underlineColor = this.#rgb(frame.colors + o.colorsPalette + 3 * u8[colorPtr + o.colorValue]);
    return {
      bold: u8[ptr + o.styleBold] !== 0, italic: u8[ptr + o.styleItalic] !== 0, faint: u8[ptr + o.styleFaint] !== 0,
      inverse: u8[ptr + o.styleInverse] !== 0, invisible: u8[ptr + o.styleInvisible] !== 0,
      strike: u8[ptr + o.styleStrike] !== 0, overline: u8[ptr + o.styleOverline] !== 0,
      underline: underline === k.underline.NONE ? 0 : underline, underlineColor,
    };
  }

  #decorate(style, fg, left, top, width) {
    const ctx = this.ctx, lw = this.lineWidth, ch = this.cellH, k = this.rt.k;
    if (style.underline) {
      this.#fill(style.underlineColor);
      const base = Math.min(top + ch - lw, top + this.baseline + lw);
      ctx.fillRect(left, base, width, lw);
      if (style.underline === k.underline.DOUBLE) ctx.fillRect(left, base - lw * 2, width, lw);
    }
    this.#fill(fg);
    if (style.strike) ctx.fillRect(left, top + Math.round(ch / 2), width, lw);
    if (style.overline) ctx.fillRect(left, top, width, lw);
  }

  #placeInput(cursor) {
    const scale = (this.scale || 1) / this.dpr;
    const left = cursor.x * this.cellW * scale, top = Math.max(0, cursor.posY) * this.cellH * scale;
    const transform = `translate(${left}px, ${top}px)`;
    this.input.style.transform = transform;
    this.preview.style.transform = transform;
    this.preview.style.fontSize = `${this.fontSize * (this.scale || 1)}px`;
    this.preview.style.lineHeight = `${this.cellH * scale}px`;
  }

  #fill(color) {
    const css = this.#css(color);
    if (css !== this.ctxFill) { this.ctx.fillStyle = css; this.ctxFill = css; }
  }

  #css(color) {
    let css = this.cssCache.get(color);
    if (!css) {
      css = `#${color.toString(16).padStart(6, '0')}`;
      this.cssCache.set(color, css);
    }
    return css;
  }

  #rgb(ptr) {
    const u8 = this.rt.u8();
    return (u8[ptr] << 16) | (u8[ptr + 1] << 8) | u8[ptr + 2];
  }

  #proposal() {
    const width = this.element.clientWidth * this.dpr, height = this.element.clientHeight * this.dpr;
    const cols = Math.min(65535, Math.floor(width / this.cellW)), rows = Math.min(65535, Math.floor(height / this.cellH));
    if (cols < 2 || rows < 1) return null;
    return {cols, rows, cell: {cellWidthPx: this.cellW, cellHeightPx: this.cellH}, key: `${cols}x${rows}@${this.cellW}x${this.cellH}`};
  }

  #onElementResize() {
    if (this.disposed) return;
    if ((window.devicePixelRatio || 1) !== this.dpr) this.#measure();
    this.#placeCanvas();
    this.fullRedraw = true;
    this.#schedule();
    const proposal = this.#proposal();
    if (proposal && proposal.key !== this.lastProposal) {
      this.lastProposal = proposal.key;
      this.#emit('onResize', proposal.cols, proposal.rows, proposal.cell);
    }
  }

  // ---- Keyboard and IME ----

  #onKeyDown(event) {
    if (event.isComposing || this.composing || event.keyCode === 229 || event.key === 'Unidentified' || event.key === 'Process' || event.key === 'Dead') return;
    if (MODIFIER_KEYS.has(event.key)) return;
    // Let the browser deliver clipboard pastes as paste events.
    if ((event.ctrlKey && event.shiftKey && event.code === 'KeyV') || (event.metaKey && event.key === 'v') || (event.shiftKey && event.key === 'Insert')) return;
    const printable = [...event.key].length === 1;
    event.preventDefault();
    if (printable && event.getModifierState?.('AltGraph')) {
      this.#sendText(event.key);
      return;
    }
    this.#encodeKey(this.#keyFromEvent(event, printable), event.repeat ? this.rt.k.keyAction.REPEAT : this.rt.k.keyAction.PRESS);
  }

  #onKeyUp(event) {
    if (event.isComposing || this.composing || event.keyCode === 229 || event.key === 'Unidentified' || MODIFIER_KEYS.has(event.key)) return;
    this.#encodeKey(this.#keyFromEvent(event, [...event.key].length === 1), this.rt.k.keyAction.RELEASE);
  }

  #keyFromEvent(event, printable) {
    const mods = (event.shiftKey ? MODS.shift : 0) | (event.ctrlKey ? MODS.ctrl : 0) | (event.altKey ? MODS.alt : 0) |
      (event.metaKey ? MODS.super : 0) | (event.getModifierState?.('CapsLock') ? MODS.caps : 0) |
      (event.getModifierState?.('NumLock') ? MODS.num : 0);
    const keys = this.rt.k.key;
    let key = event.code ? keys[keyName(event.code)] : undefined;
    if (key === undefined) key = this.#keyFromName(event.key);
    const name = event.code ? keyName(event.code) : '';
    let unshifted = 0;
    if (/^[A-Z]$/.test(name)) unshifted = name.toLowerCase().charCodeAt(0);
    else if (/^DIGIT_\d$/.test(name)) unshifted = name.charCodeAt(6);
    else if (PUNCTUATION_CHARS[name]) unshifted = PUNCTUATION_CHARS[name].charCodeAt(0);
    else if (printable && !event.shiftKey) unshifted = event.key.codePointAt(0);
    return {key, mods, text: printable ? event.key : '', unshifted};
  }

  #keyFromName(name) {
    const keys = this.rt.k.key;
    if ([...name].length === 1) {
      if (/^[a-z]$/i.test(name)) return keys[name.toUpperCase()];
      if (/^[0-9]$/.test(name)) return keys[`DIGIT_${name}`];
      return keys[PUNCTUATION_KEYS[name]] ?? keys.UNIDENTIFIED;
    }
    return keys[keyName(name)] ?? keys.UNIDENTIFIED;
  }

  #encodeKey({key, mods, text, unshifted}, action) {
    const {x, rt} = this, k = rt.k;
    const encoder = this.keyEncoder, event = this.keyEvent, sc = this.sc;
    x.ghostty_key_encoder_setopt_from_terminal(encoder, this.terminal);
    x.ghostty_key_event_set_action(event, action);
    x.ghostty_key_event_set_key(event, key ?? k.key.UNIDENTIFIED);
    x.ghostty_key_event_set_mods(event, mods);
    const codepoint = text ? text.codePointAt(0) : 0;
    const utf8 = text && codepoint >= 0x20 && codepoint !== 0x7f ? textEncoder.encode(text) : null;
    x.ghostty_key_event_set_consumed_mods(event, utf8 && (mods & MODS.shift) ? MODS.shift : 0);
    if (utf8 && utf8.length <= 64) {
      rt.u8().set(utf8, sc + SC.utf8);
      x.ghostty_key_event_set_utf8(event, sc + SC.utf8, utf8.length);
    } else {
      x.ghostty_key_event_set_utf8(event, 0, 0);
    }
    x.ghostty_key_event_set_unshifted_codepoint(event, unshifted || 0);
    x.ghostty_key_event_set_composing(event, 0);
    const result = x.ghostty_key_encoder_encode(encoder, event, sc + SC.out, 128, sc + SC.outLen);
    const length = result === 0 ? rt.view().getUint32(sc + SC.outLen, true) : 0;
    if (length) this.#sendBytes(rt.u8().slice(sc + SC.out, sc + SC.out + length));
    else if (result === 0 && action !== k.keyAction.RELEASE && utf8 && !(mods & (MODS.ctrl | MODS.alt | MODS.super))) this.#sendText(text);
    if (action !== k.keyAction.RELEASE) this.#scrollToBottom();
  }

  #onInput(event) {
    if (event.isComposing || this.composing) return;
    switch (event.inputType) {
      case 'insertText':
      case 'insertReplacementText': {
        const value = this.input.value;
        this.#sendText(event.data || (value.startsWith(INPUT_SENTINEL) ? value.slice(INPUT_SENTINEL.length) : value));
        break;
      }
      case 'insertLineBreak':
      case 'insertParagraph':
        this.sendKey({key: 'Enter'});
        break;
      case 'deleteContentBackward':
        this.sendKey({key: 'Backspace'});
        break;
      case 'deleteContentForward':
        this.sendKey({key: 'Delete'});
        break;
    }
    this.#resetInput();
  }

  #onCompositionEnd(event) {
    this.composing = false;
    this.#showPreview('');
    if (event.data) this.#sendText(event.data);
    this.#resetInput();
  }

  #resetInput() {
    this.input.value = INPUT_SENTINEL;
    this.input.setSelectionRange(INPUT_SENTINEL.length, INPUT_SENTINEL.length);
  }

  #showPreview(text) {
    this.preview.textContent = text;
    this.preview.style.display = text ? 'block' : 'none';
  }

  #sendText(text) {
    if (!text) return;
    this.#emit('onData', text);
    this.#scrollToBottom();
  }

  #sendBytes(bytes) {
    if (bytes.length) this.#emit('onData', bytes);
  }

  #setFocused(focused) {
    this.focused = focused;
    if (!focused) {
      this.composing = false;
      this.#showPreview('');
    }
    if (this.#mode(1004, false)) {
      const k = this.rt.k, out = this.sc + SC.out, lenPtr = this.sc + SC.outLen;
      if (this.x.ghostty_focus_encode(focused ? k.focus.GAINED : k.focus.LOST, out, 128, lenPtr) === 0) {
        this.#sendBytes(this.rt.u8().slice(out, out + this.rt.view().getUint32(lenPtr, true)));
      }
    }
    this.#schedule();
  }

  // ---- Pointer: tap, scroll, long-press selection, mouse reporting ----

  #point(event) {
    const rect = this.canvas.getBoundingClientRect();
    const px = (event.clientX - rect.left) * (this.canvas.width / (rect.width || 1));
    const py = (event.clientY - rect.top) * (this.canvas.height / (rect.height || 1));
    const col = Math.max(0, Math.min(this.gridCols - 1, Math.floor(px / this.cellW)));
    const row = Math.max(0, Math.min(this.gridRows - 1, Math.floor(py / this.cellH)));
    return {px: Math.max(0, px), py: Math.max(0, py), col, row, deviceScale: this.canvas.height / (rect.height || 1)};
  }

  #onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    this.#cancelGesture();
    this.element.setPointerCapture?.(event.pointerId);
    const point = this.#point(event);
    const gesture = this.gesture = {id: event.pointerId, x0: event.clientX, y0: event.clientY, lastY: event.clientY, start: point, mode: 'pending', acc: 0, timer: 0};
    if (event.pointerType === 'mouse') {
      if (this.#mouseTracking() && !event.shiftKey) {
        gesture.mode = 'mouse';
        this.#mouseButton(this.rt.k.mouseAction.PRESS, this.rt.k.mouseButton.LEFT, point, this.#eventMods(event));
      } else {
        gesture.mode = 'select';
        this.#selectStart(point, false);
      }
      this.focus();
      return;
    }
    gesture.timer = setTimeout(() => {
      if (this.gesture !== gesture || gesture.mode !== 'pending') return;
      gesture.mode = 'select';
      this.#selectStart(gesture.start, true);
      navigator.vibrate?.(10);
    }, LONG_PRESS_MS);
  }

  #onPointerMove(event) {
    const gesture = this.gesture;
    if (!gesture || gesture.id !== event.pointerId) return;
    const point = this.#point(event);
    if (gesture.mode === 'pending') {
      if (Math.hypot(event.clientX - gesture.x0, event.clientY - gesture.y0) < 10) return;
      clearTimeout(gesture.timer);
      gesture.mode = 'scroll';
    }
    if (gesture.mode === 'scroll') {
      gesture.acc += (event.clientY - gesture.lastY) * point.deviceScale;
      gesture.lastY = event.clientY;
      const lines = Math.trunc(gesture.acc / this.cellH);
      if (lines) {
        gesture.acc -= lines * this.cellH;
        // A finger moving down reveals earlier lines.
        this.#scrollLines(-lines, point);
      }
    } else if (gesture.mode === 'select') {
      this.#selectTo(point);
    }
  }

  #onPointerUp(event) {
    const gesture = this.gesture;
    if (!gesture || gesture.id !== event.pointerId) return;
    clearTimeout(gesture.timer);
    this.gesture = null;
    const point = this.#point(event);
    if (gesture.mode === 'pending') this.#tap(point);
    else if (gesture.mode === 'mouse') this.#mouseButton(this.rt.k.mouseAction.RELEASE, this.rt.k.mouseButton.LEFT, point, this.#eventMods(event));
    else if (gesture.mode === 'select' && !this.getSelection()) this.clearSelection();
  }

  #cancelGesture() {
    if (this.gesture) clearTimeout(this.gesture.timer);
    this.gesture = null;
  }

  #tap(point) {
    if (this.#hasSelection()) {
      this.clearSelection();
    } else if (this.#mouseTracking()) {
      const k = this.rt.k;
      this.#mouseButton(k.mouseAction.PRESS, k.mouseButton.LEFT, point, 0);
      this.#mouseButton(k.mouseAction.RELEASE, k.mouseButton.LEFT, point, 0);
    }
    this.focus();
  }

  #onWheel(event) {
    event.preventDefault();
    const point = this.#point(event);
    this.wheelAcc = (this.wheelAcc || 0) + (event.deltaMode === 1 ? event.deltaY * this.cellH : event.deltaY * point.deviceScale);
    const lines = Math.trunc(this.wheelAcc / this.cellH);
    if (!lines) return;
    this.wheelAcc -= lines * this.cellH;
    this.#scrollLines(lines, point);
  }

  // Negative scrolls toward earlier lines. Mouse-reporting programs get wheel
  // events; full-screen programs on the alternate screen get arrow keys
  // (alternate scroll mode 1007); otherwise the viewport scrolls the history.
  #scrollLines(delta, point) {
    const k = this.rt.k;
    const count = Math.min(Math.abs(delta), 50);
    if (this.#mouseTracking()) {
      const button = delta < 0 ? k.mouseButton.FOUR : k.mouseButton.FIVE;
      for (let i = 0; i < count; i++) this.#mouseButton(k.mouseAction.PRESS, button, point, 0);
      return;
    }
    if (this.#terminalI32(k.data.ACTIVE_SCREEN) === k.screen.ALTERNATE && this.#mode(1007, false)) {
      for (let i = 0; i < count; i++) this.sendKey({key: delta < 0 ? 'ArrowUp' : 'ArrowDown'});
      return;
    }
    this.#scrollViewport(k.scroll.DELTA, delta);
  }

  #scrollViewport(tag, delta = 0) {
    const {rt} = this, o = rt.o, ptr = this.sc + SC.scroll;
    rt.u8().fill(0, ptr, ptr + rt.size('GhosttyTerminalScrollViewport'));
    rt.view().setInt32(ptr + o.scrollTag, tag, true);
    rt.view().setInt32(ptr + o.scrollValue, delta, true);
    this.x.ghostty_terminal_scroll_viewport(this.terminal, ptr);
    this.fullRedraw = true;
    this.#schedule();
  }

  #scrollToBottom() {
    if (!this.#terminalBool(this.rt.k.data.VIEWPORT_ACTIVE)) this.#scrollViewport(this.rt.k.scroll.BOTTOM);
  }

  #eventMods(event) {
    return (event.shiftKey ? MODS.shift : 0) | (event.ctrlKey ? MODS.ctrl : 0) | (event.altKey ? MODS.alt : 0) | (event.metaKey ? MODS.super : 0);
  }

  #mouseButton(action, button, point, mods) {
    const {x, rt} = this, k = rt.k, o = rt.o, sc = this.sc;
    x.ghostty_mouse_encoder_setopt_from_terminal(this.mouseEncoder, this.terminal);
    const size = sc + SC.mouseSize;
    rt.u8().fill(0, size, size + rt.size('GhosttyMouseEncoderSize'));
    let view = rt.view();
    view.setUint32(size, rt.size('GhosttyMouseEncoderSize'), true);
    view.setUint32(size + o.msWidth, this.canvas.width, true);
    view.setUint32(size + o.msHeight, this.canvas.height, true);
    view.setUint32(size + o.msCellWidth, this.cellW, true);
    view.setUint32(size + o.msCellHeight, this.cellH, true);
    x.ghostty_mouse_encoder_setopt(this.mouseEncoder, k.mouseOpt.SIZE, size);
    x.ghostty_mouse_event_set_action(this.mouseEvent, action);
    x.ghostty_mouse_event_set_button(this.mouseEvent, button);
    x.ghostty_mouse_event_set_mods(this.mouseEvent, mods);
    view = rt.view();
    view.setFloat32(sc + SC.mousePos + o.posX, point.px, true);
    view.setFloat32(sc + SC.mousePos + o.posY, point.py, true);
    x.ghostty_mouse_event_set_position(this.mouseEvent, sc + SC.mousePos);
    if (x.ghostty_mouse_encoder_encode(this.mouseEncoder, this.mouseEvent, sc + SC.out, 128, sc + SC.outLen) !== 0) return;
    const length = rt.view().getUint32(sc + SC.outLen, true);
    if (length) this.#sendBytes(rt.u8().slice(sc + SC.out, sc + SC.out + length));
  }

  // Selection anchors are kept in screen coordinates (history included) so a
  // drag survives output and viewport scrolling.
  #selectStart(point, word) {
    const {x, rt} = this, k = rt.k, o = rt.o, sc = this.sc;
    this.selectionAnchor = {x: point.col, y: this.#scrollOffset() + point.row};
    if (word) {
      const options = sc + SC.word, selection = sc + SC.selection;
      rt.u8().fill(0, options, options + rt.size('GhosttyTerminalSelectWordOptions'));
      rt.view().setUint32(options, rt.size('GhosttyTerminalSelectWordOptions'), true);
      if (this.#gridRef(k.point.VIEWPORT, point.col, point.row, options + o.wordRef)) {
        rt.u8().fill(0, selection, selection + rt.size('GhosttySelection'));
        rt.view().setUint32(selection, rt.size('GhosttySelection'), true);
        if (x.ghostty_terminal_select_word(this.terminal, options, selection) === 0) {
          x.ghostty_terminal_set(this.terminal, k.opt.SELECTION, selection);
          this.fullRedraw = true;
          this.#schedule();
          return;
        }
      }
    }
    this.#selectTo(point);
  }

  #selectTo(point) {
    const anchor = this.selectionAnchor;
    if (!anchor) return;
    const {x, rt} = this, k = rt.k, o = rt.o, selection = this.sc + SC.selection;
    rt.u8().fill(0, selection, selection + rt.size('GhosttySelection'));
    rt.view().setUint32(selection, rt.size('GhosttySelection'), true);
    if (!this.#gridRef(k.point.SCREEN, anchor.x, anchor.y, selection + o.selStart)) return;
    if (!this.#gridRef(k.point.VIEWPORT, point.col, point.row, selection + o.selEnd)) return;
    x.ghostty_terminal_set(this.terminal, k.opt.SELECTION, selection);
    this.fullRedraw = true;
    this.#schedule();
  }

  #gridRef(tag, col, row, out) {
    const {rt} = this, o = rt.o, point = this.sc + SC.point;
    rt.u8().fill(0, point, point + rt.size('GhosttyPoint'));
    const view = rt.view();
    view.setInt32(point + o.pointTag, tag, true);
    view.setUint16(point + o.pointValue + o.coordX, col, true);
    view.setUint32(point + o.pointValue + o.coordY, row, true);
    rt.u8().fill(0, out, out + rt.size('GhosttyGridRef'));
    view.setUint32(out, rt.size('GhosttyGridRef'), true);
    return this.x.ghostty_terminal_grid_ref(this.terminal, point, out) === 0;
  }

  #hasSelection() {
    const {rt} = this, selection = this.sc + SC.selection;
    rt.view().setUint32(selection, rt.size('GhosttySelection'), true);
    return this.x.ghostty_terminal_get(this.terminal, rt.k.data.SELECTION, selection) === 0;
  }

  #scrollOffset() {
    const ptr = this.sc + SC.scrollbar;
    if (this.x.ghostty_terminal_get(this.terminal, this.rt.k.data.SCROLLBAR, ptr) !== 0) return 0;
    return Number(this.rt.view().getBigUint64(ptr + this.rt.o.scrollbarOffset, true));
  }

  // ---- Terminal queries ----

  #mode(value, ansi) {
    const {rt} = this, o = rt.o, ptr = this.sc + SC.mode;
    rt.view().setUint16(ptr + o.modeMode, (value & 0x7fff) | (ansi ? 0x8000 : 0), true);
    rt.view().setUint8(ptr + o.modeValue, 0);
    return this.x.ghostty_terminal_get(this.terminal, rt.k.data.MODE, ptr) === 0 && rt.u8()[ptr + o.modeValue] !== 0;
  }

  #mouseTracking() {
    return this.#terminalBool(this.rt.k.data.MOUSE_TRACKING);
  }

  #terminalBool(data) {
    const tmp = this.sc + SC.tmp;
    this.rt.view().setUint32(tmp, 0, true);
    return this.x.ghostty_terminal_get(this.terminal, data, tmp) === 0 && this.rt.u8()[tmp] !== 0;
  }

  #terminalU16(data) {
    if (this.disposed) return 0;
    const tmp = this.sc + SC.tmp;
    this.rt.view().setUint32(tmp, 0, true);
    this.x.ghostty_terminal_get(this.terminal, data, tmp);
    return this.rt.view().getUint16(tmp, true);
  }

  #terminalI32(data) {
    const tmp = this.sc + SC.tmp;
    this.rt.view().setInt32(tmp, -1, true);
    this.x.ghostty_terminal_get(this.terminal, data, tmp);
    return this.rt.view().getInt32(tmp, true);
  }

  // ---- Memory ----

  #input(length) {
    if (length > this.inputCapacity) {
      if (this.inputBuffer) this.x.ghostty_wasm_free(this.inputBuffer, this.inputCapacity);
      this.inputCapacity = Math.max(length, 65536);
      this.inputBuffer = this.#alloc(this.inputCapacity);
    }
    return this.inputBuffer;
  }

  #alloc(length) {
    const ptr = this.x.ghostty_wasm_alloc(length);
    if (!ptr) throw new Error('Terminal engine is out of memory.');
    return ptr;
  }

  #make(create, what) {
    this.#check(create(this.slot), what);
    return this.x.ghostty_wasm_take_opaque(this.slot);
  }

  #check(result, what) {
    if (result !== 0) throw new Error(`Terminal ${what} failed (${this.rt.resultNames[result] ?? result}).`);
  }
}
