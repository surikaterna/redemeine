import { createServer, type Server } from 'node:http';
import { promisify } from 'node:util';

export type RunnerPhase = 'starting' | 'ready' | 'draining';

export function runnerHealth(phase: () => RunnerPhase, onFailure: () => void) {
  const server = createServer({ maxHeaderSize: 2048, headersTimeout: 2000, requestTimeout: 2000, connectionsCheckingInterval: 1000 }, (req, res) => {
    const current = phase();
    const status = req.method !== 'GET' ? 405 : req.url === '/live' ? 200 : req.url !== '/ready' ? 404 : current === 'ready' ? 200 : 503;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
    res.end(status === 404 || status === 405 ? '{}' : JSON.stringify({ phase: current }));
  });
  server.maxConnections = 16;
  server.maxHeadersCount = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(2000, (socket) => socket.destroy());
  return {
    listen: (port: number) => listen(server, port, onFailure),
    async close() {
      if (!server.listening) return;
      const closed = promisify(server.close).call(server);
      server.closeAllConnections();
      await closed;
    }
  };
}

function listen(server: Server, port: number, onFailure: () => void) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', onFailure);
      resolve();
    });
  });
}
