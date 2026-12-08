import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { thread } from './client.mjs';

// HTTP thread endpoints are the public boundary. Only the gateway and other
// trusted backends hold the Terse credential that can address arbitrary actors.
export function createGateway(credentials, connect = thread) {
  const digest = text => createHash('sha256').update(text).digest();
  const tokens = Object.entries(credentials).map(([id, token]) => {
    if (!id || typeof token !== 'string' || !token) throw new Error('Invalid gateway credential');
    return { id, hash: digest(token) };
  });
  return createServer(async (req, res) => {
    try {
      const route = /^\/threads\/([A-Za-z0-9._-]{1,128})(?:\/([^?]*))?(\?.*)?$/.exec(req.url);
      if (!route) { res.writeHead(404).end(); return; }
      const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '');
      const hash = bearer && digest(bearer[1]);
      const credential = hash && tokens.find(entry => timingSafeEqual(hash, entry.hash));
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const headers = Object.fromEntries(Object.entries(req.headers)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value]));
      const path = (route[2] ?? '') + (route[3] ?? '');
      const reply = await connect(route[1]).endpoint({
        path, method: req.method, headers, url: 'http://' + req.headers.host + req.url,
        caller: credential ? { id: credential.id } : null,
        body: body.length ? Buffer.concat(body).toString('base64') : null,
      });
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(reply.body, 'base64'));
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const credentials = JSON.parse(process.env.THREAD_BEARERS ?? '{}');
  const port = Number(process.env.PORT ?? 7132);
  createGateway(credentials).listen(port, process.env.HOST ?? '0.0.0.0', () => console.log('Thread endpoints listening on port ' + port));
}
