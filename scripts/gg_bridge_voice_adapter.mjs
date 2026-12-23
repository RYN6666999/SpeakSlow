/**
 * GG Bridge (:7677) <-> speakslow-core (/tmp/speakslow-core.sock) Adapter
 * Zero external dependencies. Drop-in route handler for GG local Bridge.
 *
 * Routes:
 *   GET  /voice-core/status  -> sends {"cmd":"status"} and returns latest JSON event
 *   POST /voice-core/start   -> sends {"cmd":"start"}
 *   POST /voice-core/stop    -> sends {"cmd":"stop"}
 *   POST /voice-core/cancel  -> sends {"cmd":"cancel"}
 *   GET  /voice-core/events  -> Server-Sent Events (SSE) stream of JSONL state updates
 */
import net from 'node:net';

export const DEFAULT_SOCKET_PATH = process.env.SPEAKSLOW_IPC_SOCKET || '/tmp/speakslow-core.sock';

export function sendVoiceCommand(cmd, socketPath = DEFAULT_SOCKET_PATH, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`voice-core IPC timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    client.on('connect', () => {
      client.write(`${JSON.stringify({ cmd })}\n`);
    });

    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buffer.slice(0, nl).trim();
        client.end();
        try {
          resolve(JSON.parse(line));
        } catch {
          resolve({ raw: line });
        }
      }
    });

    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export async function handleVoiceCoreRoute(req, res, socketPath = DEFAULT_SOCKET_PATH) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (!url.pathname.startsWith('/voice-core/')) return false;

  const action = url.pathname.slice('/voice-core/'.length);

  if (req.method === 'GET' && action === 'events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const upstream = net.createConnection(socketPath);
    let buf = '';
    upstream.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) res.write(`data: ${line}\n\n`);
      }
    });
    upstream.on('error', (err) => {
      res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
      res.end();
    });
    req.on('close', () => upstream.destroy());
    return true;
  }

  const cmdMap = {
    status: 'status',
    start: 'start',
    stop: 'stop',
    cancel: 'cancel',
  };
  const cmd = cmdMap[action];
  if (!cmd) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'unknown voice-core action' }));
    return true;
  }

  try {
    const reply = await sendVoiceCommand(cmd, socketPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, event: reply }));
  } catch (err) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: err.message }));
  }
  return true;
}
