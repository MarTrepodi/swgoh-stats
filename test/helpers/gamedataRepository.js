// A stand-in for raw.githubusercontent.com, faithful in the ways that decide whether this service's
// fetching actually works against the real thing.
//
// It negotiates gzip, and -- the part that matters most -- **it issues a different entity tag per
// content encoding and only honours a matching one.** The real host sends
// `Vary: Authorization,Accept-Encoding` and was measured returning a strong tag for an identity
// request and a weak one for a gzip-capable request; presenting the wrong one returns 200 with the
// whole body and nothing anywhere says the conditional request did nothing. So does this one, which
// is what makes a 304 in a test proof rather than assertion.
//
// `files` maps a path to either a value (serialised as JSON), a Buffer (served verbatim, which is
// how the compressed variants are supplied), `{ status, headers }` for a host that is refusing to
// serve, or `{ drop: value }` for a connection that dies part way through a body.

const http = require('http');
const zlib = require('zlib');
const { createHash } = require('crypto');
const { once } = require('events');

const startRepository = async (files) => {
  const requests = [];

  const server = http.createServer((request, response) => {
    const name = request.url.replace(/^\//, '');
    const acceptEncoding = request.headers['accept-encoding'] || '';
    const gzip = /gzip/.test(acceptEncoding);

    requests.push({
      path: request.url,
      acceptEncoding: acceptEncoding,
      ifNoneMatch: request.headers['if-none-match']
    });

    const file = files[name];

    if (file === undefined) {
      response.writeHead(404).end('404: Not Found');
      return;
    }

    if (file && file.status) {
      response.writeHead(file.status, file.headers || {}).end('');
      return;
    }

    // A connection that dies part way through a compressed body: half a gzip stream and then the
    // socket goes away. The decoder notices; the point is what happens next.
    if (file && file.drop) {
      const body = zlib.gzipSync(Buffer.from(JSON.stringify(file.drop), 'utf8'));
      response.writeHead(200, {
        etag: '"partial"',
        'content-encoding': 'gzip',
        'content-length': body.length
      });
      // Flushed before the socket goes, so the client gets headers and half a body rather than a
      // connection that never produced a response at all -- the failure has to land in the decoder.
      response.write(body.subarray(0, Math.floor(body.length / 2)), () => response.socket.destroy());
      return;
    }

    const raw = Buffer.isBuffer(file) ? file : Buffer.from(JSON.stringify(file), 'utf8');
    const body = gzip ? zlib.gzipSync(raw) : raw;
    // Weak for the negotiated encoding, strong for identity, exactly as the real host was measured
    // to do -- and, critically, a different value for each.
    const etag = gzip
      ? `W/"${createHash('sha256').update(body).digest('hex')}"`
      : `"${createHash('sha256').update(body).digest('hex')}"`;

    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, { etag: etag, vary: 'Authorization,Accept-Encoding' }).end();
      return;
    }

    response.writeHead(200, {
      etag: etag,
      vary: 'Authorization,Accept-Encoding',
      ...(gzip ? { 'content-encoding': 'gzip' } : {})
    }).end(body);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    files: files,
    requests: requests,
    close: async () => { server.close(); await once(server, 'close'); }
  };
};

module.exports = { startRepository };
