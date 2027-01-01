// Google blocks sign-in inside app windows, so this opens the site's
// /app-sign-in page in the normal browser. That page posts Google's ID token
// back to a one-time server here, reachable only from this computer.
const http = require('http');
const crypto = require('crypto');

const TIMEOUT = 10 * 60 * 1000;
const MAX_BODY = 16 * 1024; // an ID token is about 1 KB

const randomHex = () => crypto.randomBytes(32).toString('hex');

function sameText(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = function createGoogleSignIn({ site, openExternal, onSignedIn, timeout = TIMEOUT }) {
  let cancel = null;

  // Resolves to { idToken, nonce }, or null if it timed out or was started again
  return function signIn() {
    cancel?.();

    return new Promise((resolve, reject) => {
      // The site's page only gets the hash. Supabase checks the original, so the
      // token can't be used by anything that sees it on the way back.
      const nonce = randomHex();
      const hashedNonce = crypto.createHash('sha256').update(nonce).digest('hex');
      const state = randomHex();
      let timer;
      let settled = false;

      const finish = (settle, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cancel === stop) cancel = null;
        server.close();
        settle(value);
      };
      const stop = () => finish(resolve, null);

      const server = http.createServer((req, res) => {
        const reply = (status, headers = {}) => {
          res.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close', ...headers });
          res.end();
        };
        // Checking Host stops other websites reaching this through their own domain
        if (req.headers.host !== `127.0.0.1:${server.address()?.port}`) return reply(403);
        if (req.method !== 'POST' || req.url !== '/') return reply(404);

        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > MAX_BODY) req.destroy();
        });
        req.on('end', () => {
          const form = new URLSearchParams(body);
          const idToken = form.get('idToken');
          if (settled || !idToken || !sameText(form.get('state') || '', state)) return reply(403);
          reply(303, { Location: `${site}/app-sign-in#done` });
          finish(resolve, { idToken, nonce });
          onSignedIn?.();
        });
      });

      cancel = stop;
      server.on('error', (err) => finish(reject, err));
      server.listen(0, '127.0.0.1', () => {
        if (settled) return server.close();
        timer = setTimeout(stop, timeout);
        const params = new URLSearchParams({ port: server.address().port, state, nonce: hashedNonce });
        Promise.resolve(openExternal(`${site}/app-sign-in#${params}`)).catch((err) => finish(reject, err));
      });
    });
  };
};
