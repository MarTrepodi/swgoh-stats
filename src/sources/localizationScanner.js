// Reading a 30 MB localization file without ever holding one.
//
// The gamedata repository publishes localization as `{"version": "...", "data": {"<key>": "<name>",
// ...}}`, brotli compressed. Fourteen of those decode to about 224 MB, the largest single one to
// 29.6 MB -- and this service wants about a hundred keys out of the roughly 70,000 in each, which it
// writes out as a file of around 1.5 KB. The whole memory problem on this source is that
// intermediate, and it is entirely avoidable: nothing needs the document, only the hundred pairs.
//
// `JSON.parse` cannot help, because it has no incremental mode -- it needs the whole decoded body
// materialised, and by the time it has finished there are four live copies of the file (compressed
// bytes, decoded bytes, the JS string, the parsed object). Measured across a full fourteen-language
// update: **305.1 MB peak buffered against 112.9 MB streamed**, for about 600 ms more. Forcing
// garbage collection between languages recovers almost nothing (305 -> 297 MB), because the
// high-water mark is set inside a single file's parse rather than by carry-over. So this is a
// requirement rather than a tuning choice, and the shape of the solution follows from it: decode as
// a stream, scan the characters as they arrive, and accumulate only the values actually wanted.
//
// What is resident while a language is read: one decoded chunk, the key currently being read, and
// the ~59 pairs that will be written out. Roughly 150 KB, whatever the file's size.
//
// Two things this is deliberately *not*:
//
//   - **Not a regex over the text.** It tracks JSON string, escape and container state, so a
//     key-looking run of characters inside somebody's translated sentence cannot produce a false
//     pair. That is not hypothetical in a file of 70,000 human-written strings.
//   - **Not a JSON parser.** It has no opinion about whether the document is well-formed and will
//     not tell you when it is not. It is a reader for one known shape, and everything that could go
//     wrong with the bytes -- a truncated body, a decode failure, an error page served with a 200 --
//     surfaces either as a stream error or as a language that produced no pairs at all. Both are
//     handled by the caller, which has the file name and the host to name in the message.

// The root-level key whose object holds the translations, and the root-level field carrying the
// version the file was published at. Capturing the version costs nothing -- it is one string at the
// same depth this is already reading -- and lets a caller cross-check what it actually received
// against what it asked for without a second read of a 30 MB file.
const DATA_KEY = 'data';
const VERSION_KEY = 'version';

// A captured run of source characters, as JSON text, turned back into the string it stands for.
// `JSON.parse` is correct for `\n`, `\"` and `\uXXXX` alike, and is skipped altogether for the
// overwhelming majority of strings, which carry no escape at all.
const unescape = (raw) => raw.includes('\\') ? JSON.parse(`"${raw}"`) : raw;

// One nesting level of the document: what opened it, the key it was opened under, the key most
// recently read inside it, and whether a colon has said the next string is that key's value.
const frameFor = (type, key) => ({ type: type, key: key, pendingKey: undefined, expectValue: false });

module.exports = class LocalizationScanner {
  // `wanted` is the set of localization keys worth accumulating a value for; every other value is
  // walked past without being built. `onPair` is called with each wanted key and its decoded value,
  // in the order they appear in the file.
  constructor(wanted, onPair) {
    this.wanted = wanted;
    this.onPair = onPair;

    // The `version` the file declares, once it has been read.
    this.version = undefined;

    // How many containers have been opened, against how many are still open -- see `complete`.
    this.opened = 0;

    this.frames = [];
    this.inString = false;
    this.escaped = false;
    this.capturing = false;
    this.role = null;
    this.raw = '';
  }

  // One chunk of decoded text. Chunks may split anywhere, including inside a string or an escape
  // sequence, so every piece of state that a character depends on lives on `this` rather than in
  // this method.
  //
  // Characters inside a string that is being captured are not appended one at a time: `start` marks
  // where the run began in this chunk and the whole run is sliced out when the string ends or the
  // chunk does. A chunk holds tens of thousands of keys, and appending each of their characters
  // individually is the difference between this being cheap and this being the slow part.
  write(text) {
    let start = this.inString && this.capturing ? 0 : -1;

    for (let i = 0; i < text.length; i++) {
      const character = text[i];

      if (this.inString) {
        // A backslash escapes whatever follows it, which is how a quote inside a string is kept
        // from ending it. The escaped character is passed over rather than examined: `\uXXXX`'s
        // four hex digits cannot be a quote or a backslash, so nothing is lost by not decoding it
        // here, and `unescape` will do it properly later.
        if (this.escaped) {
          this.escaped = false;
          continue;
        }

        if (character === '\\') {
          this.escaped = true;
          continue;
        }

        if (character !== '"') continue;

        this.inString = false;
        if (start >= 0) {
          this.raw += text.slice(start, i);
          start = -1;
        }
        this._endString();
        continue;
      }

      switch (character) {
        case '"':
          this._beginString();
          if (this.capturing) start = i + 1;
          break;
        case '{':
        case '[':
          this._open(character);
          break;
        case '}':
        case ']':
          this.frames.pop();
          break;
        case ':': {
          const frame = this._frame();
          if (frame) frame.expectValue = true;
          break;
        }
        case ',': {
          const frame = this._frame();
          if (frame) frame.expectValue = false;
          break;
        }
      }
    }

    // A string still open when the chunk ran out. Its characters so far are kept; the next chunk
    // continues the same run from its own start.
    if (start >= 0) this.raw += text.slice(start);
  }

  // Whether what has been written amounts to a whole document: something was opened, everything
  // that was opened has been closed, and no string was left hanging. This is the closest thing to a
  // completeness check a reader-for-one-shape can offer, and it is deliberately cheap -- it says
  // nothing about whether the document was well formed, only that it did not stop in the middle.
  //
  // It exists for the case a file on disk presents and a response body does not: a copy caught part
  // way through. A truncated brotli stream fails to decode and reports itself; a truncated plain
  // JSON file decodes perfectly and yields the version and however many pairs had been written,
  // which would otherwise be adopted as a complete language.
  get complete() {
    return this.opened > 0 && this.frames.length === 0 && !this.inString;
  }

  _frame() {
    return this.frames[this.frames.length - 1];
  }

  _open(character) {
    const parent = this._frame();
    // Only an object names what it contains. A container opened as an element of an array was
    // opened under no key at all, which is what `undefined` says.
    const key = parent && parent.type === '{' ? parent.pendingKey : undefined;

    if (parent) parent.expectValue = false;

    this.opened++;
    this.frames.push(frameFor(character, key));
  }

  _beginString() {
    const frame = this._frame();

    this.inString = true;
    this.raw = '';
    // Every string in an array is a value. In an object a string is a key, unless a colon has just
    // been read, in which case it is that key's value.
    this.role = !frame || frame.type === '[' || frame.expectValue ? 'value' : 'key';
    this.capturing = this.role === 'key' ? this._readsKeysIn() : this._wantsValue(frame);
  }

  _endString() {
    const frame = this._frame();
    const text = this.capturing ? unescape(this.raw) : undefined;
    this.raw = '';

    if (this.role === 'key') {
      // Left undefined at a depth whose keys are not read. Nothing consults it there, and a key
      // that is never built is a key that never allocates.
      if (frame) frame.pendingKey = text;
      return;
    }

    if (frame) frame.expectValue = false;
    if (!this.capturing) return;

    if (this.frames.length === 1) {
      this.version = text;
      return;
    }

    this.onPair(frame.pendingKey, text);
  }

  // The two depths whose keys decide anything: the root object, where `version` and `data` live,
  // and the object under `data`, whose keys are the localization keys themselves. Anything nested
  // more deeply than that is walked past, keys and all.
  _readsKeysIn() {
    if (this.frames.length === 1) return this.frames[0].type === '{';

    return this.frames.length === 2 && this.frames[1].type === '{' && this.frames[1].key === DATA_KEY;
  }

  // Whether the value about to be read is worth building. This is where the memory saving actually
  // happens: for roughly 70,000 keys per file the answer is no, and their values are never
  // materialised at all.
  _wantsValue(frame) {
    if (!frame || frame.type !== '{') return false;

    if (this.frames.length === 1) return frame.pendingKey === VERSION_KEY;

    if (this.frames.length === 2 && this.frames[1].key === DATA_KEY) {
      return this.wanted.has(frame.pendingKey);
    }

    return false;
  }
};
