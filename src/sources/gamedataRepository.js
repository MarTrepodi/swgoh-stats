// Fetching files out of the swgoh-utils/gamedata repository.
//
// This is the transport half of the gamedata source, kept apart from it because what it does is
// not really about game data at all: it is "GET a file from a raw-file host, conditionally, without
// hammering it". The source above decides which files it wants and what they mean.
//
// Four decisions here are load-bearing, and none of them is obvious from the code alone.
//
//   - **The version manifest is the only thing polled.** `allVersions.json` is 5,512 bytes -- 900
//     over the wire once gzipped -- and carries both `gameVersion` and `localeVersion`. Every
//     change check reads it and nothing else, so noticing that nothing has changed costs one small
//     conditional request rather than a 1.7 MB download.
//
//   - **The entity tag is stored against the Accept-Encoding that produced it.**
//     raw.githubusercontent.com sends `Vary: Authorization,Accept-Encoding` and returns a *different*
//     tag per encoding -- measured live: a strong `"1c709b11..."` for an identity request and a weak
//     `W/"cd8aa5d9..."` for a gzip-capable one. Replaying the identity tag on a gzip request returns
//     200 with the whole body, not 304, and nothing in the response says why: the optimisation just
//     quietly stops working. So the cache key is the encoding *and* the file name, and this module
//     picks the encoding deterministically from the file name. A tag can therefore only ever be
//     replayed on a request identical to the one that produced it, and changing the encoding this
//     module asks for costs one full response rather than every response from then on.
//
//   - **The GitHub API is never used.** `api.github.com` is 60 requests an hour unauthenticated and
//     its directory listing is 89 KB for information the 5 KB manifest already carries. Raw file
//     reads need no token and are not metered that way. There is deliberately no code here that can
//     reach it, and no token to configure.
//
//   - **A rate-limited or forbidden response opens a backoff window rather than being retried.**
//     Raw file serving publishes no `X-RateLimit-*` headers at all, so its abuse limits are
//     undocumented and cannot be tracked -- the only safe response to being told to stop is to
//     actually stop, for a while, and for a while longer if it happens again. Every request made
//     while that window is open fails without touching the network, which is what keeps one 429
//     during a fourteen-file localization pass from becoming fourteen.
//
// Transient failures -- a dropped socket, a 5xx -- are a different thing and are retried a couple of
// times with a short pause, because those are not the host asking to be left alone.

const http = require('http');
const https = require('https');
const zlib = require('zlib');

// The published repository, which is what an operator who sets nothing gets. GAMEDATA_URL exists so
// that a mirror, a fork, or a pinned branch can be pointed at instead -- the layout is the same
// wherever it is served from, and an operator who cannot reach raw.githubusercontent.com from their
// network has no other way in.
const DEFAULT_URL = 'https://raw.githubusercontent.com/swgoh-utils/gamedata/main';

// The file every change check reads, and the only one this service polls.
const MANIFEST_FILE = 'allVersions.json';

// A file already compressed on the server is asked for as-is: gzip over brotli buys nothing and
// would leave two layers of encoding to unwrap, one of them announced by a header and the other by
// a file extension. Everything else is worth gzipping -- the manifest is 5,512 bytes plain and 900
// gzipped, the game data 1,712,277 and 248,739.
const BROTLI_SUFFIX = '.br';
const acceptEncodingFor = (fileName) => fileName.endsWith(BROTLI_SUFFIX) ? 'identity' : 'gzip';

// Long enough that a slow link fetching 1.7 MB is not cut off, short enough that a socket which
// will never answer does not hold the update open until the next poll finds it still running.
const REQUEST_TIMEOUT_MS = 30000;

// A dropped connection or a 5xx from the CDN is worth trying again; it is not the host asking to be
// left alone. Kept small and spaced, so a genuinely broken upstream costs seconds rather than
// minutes and the next poll gets a clean attempt.
const TRANSIENT_DELAYS_MS = [500, 2000];

// 429 and 403 are the host asking to be left alone, and it publishes nothing that would say for how
// long. Doubling from a minute means a repeat offence backs further off on its own, and the ceiling
// keeps a service that has been throttled for hours still checking occasionally rather than giving
// up. `Retry-After` wins whenever it is sent, because then the host has actually said.
const BACKOFF_BASE_MS = 60 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;

const RATE_LIMITED = [403, 429];

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// `Retry-After` is either a number of seconds or an HTTP date. Anything else -- and there is no
// header at all in the common case -- means the caller decides.
const retryAfterMs = (value) => {
  if (!value) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;

  return Math.max(0, at - Date.now());
};

// What `allVersions.json` says, as something with questions rather than keys.
//
// It carries `gameVersion` and `localeVersion` -- the repository's own commit points, updated only
// once every file for that version has uploaded -- alongside one entry per published file. The
// per-file entries exist to expose partial upload state, not per-file change granularity, so they
// are read as a cross-check on a file about to be fetched rather than as a change signal.
//
// **File names come from here rather than from this code.** The repository renamed its primary
// artifacts within the last quarter -- `Loc_ENG_US.txt.json` became `Loc_ENG_US.txt.json.br`, and
// the plain variants now 404 -- so a hard-coded name is a liability against a repository that has
// already demonstrated it will move. Matching a pattern against the manifest's own keys makes the
// next rename a no-op.
class VersionManifest {
  constructor(contents = {}) {
    this.gameVersion = contents.gameVersion;
    this.localeVersion = contents.localeVersion;

    // Everything that is not one of the three scalars is a published file and its version.
    this.files = Object.fromEntries(
      Object.entries(contents).filter(([key]) => /\.[a-z0-9]+$/i.test(key))
    );
  }

  // Every published file whose name matches, newest naming first is not a thing the manifest
  // expresses, so a caller that can accept more than one name has to choose between them itself.
  matching(pattern) {
    return Object.entries(this.files)
      .filter(([name]) => pattern.test(name))
      .map(([name, version]) => ({ name, version }));
  }

  // The one published file matching, or a refusal naming what was actually published. A pattern
  // that matches nothing means the repository has renamed something again and this service needs
  // to be told about it; a pattern that matches several means it is mid-migration and publishing
  // both names, which is what happened for three months during the brotli changeover. Preferring
  // the compressed name in that case is right for both: it is the one that survived.
  one(pattern, description) {
    const matches = this.matching(pattern);

    if (matches.length === 0) {
      throw new Error(
        `The gamedata repository publishes no ${description}: nothing in ${MANIFEST_FILE} matches ` +
        `${pattern}. It has renamed its files before, so this most likely means this service needs ` +
        `updating rather than that the repository is broken.`
      );
    }

    if (matches.length === 1) return matches[0];

    return matches.find(({ name }) => name.endsWith(BROTLI_SUFFIX)) || matches[0];
  }
}

class GamedataRepository {
  constructor({ url } = {}) {
    this.url = String(url || DEFAULT_URL).replace(/\/+$/, '');

    // One entry per conditionally-fetched file, keyed by the Accept-Encoding it was fetched with.
    this._etags = new Map();
    this._manifest = null;

    this._backoffUntil = 0;
    this._backoffAttempts = 0;
  }

  describe() {
    return `the swgoh-utils/gamedata repository at ${this.url}`;
  }

  // The manifest as last read. Fetched on first use, and then only when `refreshManifest` asks --
  // an update that follows a change check has already read it, and reading it twice for one update
  // is a request that answers a question nobody asked.
  async manifest() {
    if (this._manifest) return this._manifest;

    return this.refreshManifest();
  }

  // Re-reads the manifest, conditionally. This is the change check, and on the overwhelmingly
  // common poll where nothing has moved it is a 304 with no body at all -- measured: zero bytes
  // against 900 for the full response.
  //
  // A 304 answers with the manifest already held, so it is essential that a tag is never remembered
  // for a response this never managed to parse: that would answer every future poll with a 304 and
  // nothing to return for it. Hence `commit`, called only once the body has actually become a
  // manifest.
  async refreshManifest() {
    const response = await this._get(MANIFEST_FILE, { conditional: true });

    if (response.notModified) return this._manifest;

    const contents = await this._json(MANIFEST_FILE, response);
    this._manifest = new VersionManifest(contents);
    response.commit();

    return this._manifest;
  }

  // A published file, parsed. Buffered rather than streamed, deliberately: the files read this way
  // are small enough that streaming them would cost complexity and save nothing, and the one that
  // is not -- localization, at ~30 MB decoded per language -- is read through `open` instead.
  async getJson(fileName) {
    return this._json(fileName, await this._get(fileName));
  }

  // A published file as a decoded stream, for content too large to hold. The body arrives with
  // whatever transport encoding was negotiated already removed, and with the file's own compression
  // -- the `.br` suffix -- removed too, so a caller reads plain bytes and never has to know which
  // name the manifest gave it.
  async open(fileName) {
    const { stream } = await this._get(fileName);

    return stream;
  }

  async _json(fileName, { stream }) {
    const chunks = [];

    let body;
    try {
      for await (const chunk of stream) chunks.push(chunk);
      body = Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      // A connection dropped part way through, or a body that would not decompress. Named, because
      // an unadorned zlib message says nothing about which file or which host.
      throw new Error(`${fileName} from ${this.describe()} could not be read: ${error.message}`);
    }

    try {
      return JSON.parse(body);
    } catch (error) {
      // A truncated body, or an error page served with a 200, both land here. Neither is worth
      // quoting in full, and the first hundred characters are enough to tell them apart.
      throw new Error(
        `${fileName} from ${this.describe()} is not the JSON it should be (${error.message}). ` +
        `The response began: ${JSON.stringify(body.slice(0, 100))}`
      );
    }
  }

  // One request, with the retries and the backoff window around it. Resolves to either
  // `{ notModified: true }` or `{ stream, commit }`, where the stream is fully decoded and `commit`
  // remembers this response's entity tag for the next conditional request.
  async _get(fileName, { conditional = false } = {}) {
    this._assertNotBackedOff(fileName);

    let lastError;

    for (let attempt = 0; attempt <= TRANSIENT_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await delay(TRANSIENT_DELAYS_MS[attempt - 1]);

      try {
        return await this._attempt(fileName, conditional);
      } catch (error) {
        // A backoff window has just opened, or was already open. Retrying into it is exactly the
        // tight retry the window exists to prevent. A deliberate refusal -- a 404, say -- is not
        // worth asking again either.
        if (error.backoff || error.permanent) throw error;
        lastError = error;
      }
    }

    // Named on the way out. A bare 'socket hang up' or 'ECONNREFUSED' in a log says nothing about
    // which host would not answer, and this one is reached from a poller that also talks to
    // swgoh-comlink.
    throw new Error(`${fileName} could not be fetched from ${this.describe()}: ${lastError.message}`);
  }

  _assertNotBackedOff(fileName) {
    const remaining = this._backoffUntil - Date.now();
    if (remaining <= 0) return;

    const error = new Error(
      `Not fetching ${fileName}: ${this.describe()} refused an earlier request as rate limited or ` +
      `forbidden, so requests are paused for another ${Math.ceil(remaining / 1000)}s. The next ` +
      `update check after that will try again.`
    );
    error.backoff = true;

    throw error;
  }

  // Opens the window, and widens it if this is not the first refusal. Nothing about raw file
  // serving says how long to wait -- it publishes no rate-limit headers at all -- so `Retry-After`
  // is used when it is sent and a doubling guess when it is not.
  _backOff(fileName, statusCode, headers) {
    const stated = retryAfterMs(headers['retry-after']);
    const guessed = Math.min(BACKOFF_BASE_MS * Math.pow(2, this._backoffAttempts), BACKOFF_MAX_MS);
    const wait = Math.min(stated === undefined ? guessed : stated, BACKOFF_MAX_MS);

    this._backoffAttempts++;
    this._backoffUntil = Date.now() + wait;

    const error = new Error(
      `${this.describe()} answered ${statusCode} for ${fileName}. That is the host asking to be ` +
      `left alone, and it publishes no rate limit accounting to say for how long, so requests are ` +
      `paused for ${Math.ceil(wait / 1000)}s${stated === undefined ? '' : ' (its own Retry-After)'} ` +
      `rather than retried. The service keeps serving the data it already has.`
    );
    error.backoff = true;

    return error;
  }

  async _attempt(fileName, conditional) {
    const acceptEncoding = acceptEncodingFor(fileName);
    const key = `${acceptEncoding}\n${fileName}`;

    const headers = { 'accept-encoding': acceptEncoding };
    // Only ever replayed against the encoding it was issued for. See the note at the top of the
    // file: the same file has a different tag per encoding, and presenting the wrong one returns
    // the whole body with nothing to indicate that the conditional request did nothing.
    if (conditional && this._etags.has(key)) headers['if-none-match'] = this._etags.get(key);

    const response = await this._request(`${this.url}/${fileName}`, headers);

    if (response.statusCode === 304) {
      response.resume();
      this._succeeded();
      return { notModified: true };
    }

    if (RATE_LIMITED.includes(response.statusCode)) {
      response.resume();
      throw this._backOff(fileName, response.statusCode, response.headers);
    }

    if (response.statusCode !== 200) {
      response.resume();
      const error = new Error(`${this.describe()} answered ${response.statusCode} for ${fileName}`);
      // A 404 will still be a 404 in half a second. Only a server error or a dropped connection is
      // worth another attempt; anything the host answered deliberately is answered once.
      error.permanent = response.statusCode < 500;
      throw error;
    }

    this._succeeded();

    return {
      stream: this._decode(fileName, response),
      // Remembering the tag is the caller's call, and it makes it once the body has turned into
      // something usable. A tag remembered for a body that would not parse would be replayed on
      // the next poll, answered with a 304, and there would be nothing to return for it.
      commit: () => {
        if (conditional && response.headers.etag) this._etags.set(key, response.headers.etag);
      }
    };
  }

  _succeeded() {
    this._backoffUntil = 0;
    this._backoffAttempts = 0;
  }

  // Transport encoding first -- what the server chose to apply for this request -- then the file's
  // own, which the manifest announced as part of its name. They are different things: one is
  // negotiated and appears in a header, the other is part of what was published, and a file can
  // carry both.
  _decode(fileName, response) {
    const transforms = [];

    switch (response.headers['content-encoding']) {
      case 'gzip': transforms.push(zlib.createGunzip()); break;
      case 'deflate': transforms.push(zlib.createInflate()); break;
      case 'br': transforms.push(zlib.createBrotliDecompress()); break;
    }

    if (fileName.endsWith(BROTLI_SUFFIX)) {
      // 64 KB chunks, which is what the streaming decode was measured at: enough that the decoder
      // is not called per handful of bytes, small enough that what is resident stays a rounding
      // error against the ~30 MB a language decodes to.
      transforms.push(zlib.createBrotliDecompress({ chunkSize: 64 * 1024 }));
    }

    if (transforms.length === 0) return response;

    let stream = response;
    for (const transform of transforms) stream = stream.pipe(transform);

    // `pipe` does not forward errors. Without this, a connection dropped mid-body emits an error on
    // a stream nobody is listening to, which takes the whole process down rather than failing one
    // update -- the opposite of "a bad update costs freshness, not availability". Everything
    // upstream reports through the tail, which is the only stream the caller ever sees.
    const tail = transforms[transforms.length - 1];
    for (const upstream of [response, ...transforms.slice(0, -1)]) {
      upstream.on('error', (error) => tail.destroy(error));
    }

    return tail;
  }

  // The bare request. No redirects are followed and no Authorization header is ever sent: a token
  // buys nothing on a raw file host and changes the CDN cache key, which makes things slower rather
  // than faster.
  _request(url, headers) {
    return new Promise((resolve, reject) => {
      const transport = url.startsWith('http://') ? http : https;
      const request = transport.get(url, { headers: headers }, resolve);

      request.setTimeout(REQUEST_TIMEOUT_MS, () => {
        request.destroy(new Error(`${url} did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`));
      });

      request.on('error', reject);
    });
  }
}

module.exports = { GamedataRepository, VersionManifest, DEFAULT_URL, MANIFEST_FILE };
