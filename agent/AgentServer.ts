import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { SignalMessage } from '../src/shared/realProtocol';
import type { AgentRuntime } from './AgentRuntime';
import type { AgentConfig } from './config';
import { selectedModel, selectedProvider, validateLiveConfig } from './config';
import { PeerSession } from './PeerSession';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

export class AgentServer {
  private http: Server;
  private wss: WebSocketServer;
  private peer: PeerSession | null = null;
  private closing = false;

  constructor(private readonly config: AgentConfig, private readonly runtime: AgentRuntime) {
    this.http = createServer((request, response) => void this.handleHttp(request, response));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
    this.http.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://agent.local');
      if (url.pathname !== '/agent/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => this.acceptSocket(ws));
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolveListen, reject) => {
      this.http.once('error', reject);
      this.http.listen(this.config.port, this.config.host, () => resolveListen());
    });
    const missing = this.config.dryRun ? [] : validateLiveConfig(this.config);
    console.log(`Cuebolt agent host listening on http://${this.config.host}:${this.config.port}`);
    console.log(`Mode: ${this.config.dryRun ? 'DRY RUN (no OS input)' : 'LIVE'}`);
    if (missing.length) console.warn(`Live configuration incomplete: ${missing.join(', ')}`);
  }

  async close(): Promise<void> {
    this.closing = true;
    const peer = this.peer;
    if (peer) await peer.close();
    this.peer = null;
    await this.runtime.stop();
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    await new Promise<void>((resolveClose) => this.http.close(() => resolveClose()));
  }

  private acceptSocket(socket: WebSocket): void {
    if (this.closing) {
      socket.close(1013, 'Host shutting down');
      return;
    }
    let authenticated = false;
    const authTimer = setTimeout(() => socket.close(1008, 'Authentication timeout'), 10_000);
    socket.on('message', (raw) => {
      void (async () => {
        let message: SignalMessage;
        try {
          message = JSON.parse(raw.toString()) as SignalMessage;
        } catch {
          socket.send(JSON.stringify({ type: 'signal-error', message: 'Invalid signaling JSON' }));
          return;
        }
        if (!authenticated) {
          if (message.type !== 'hello' || message.protocol !== 1 || !this.codeMatches(message.pairingCode)) {
            socket.send(JSON.stringify({ type: 'signal-error', message: 'Pairing code rejected' }));
            socket.close(1008, 'Pairing required');
            return;
          }
          authenticated = true;
          clearTimeout(authTimer);
          if (this.peer) {
            socket.send(JSON.stringify({ type: 'signal-error', message: 'Another console is already connected' }));
            socket.close(1013, 'Busy');
            return;
          }
          const peer = new PeerSession(socket, this.config, this.runtime, (closed) => {
            if (this.peer === closed) this.peer = null;
          });
          this.peer = peer;
          socket.send(JSON.stringify({ type: 'welcome', clientId: peer.clientId, dryRun: this.config.dryRun } satisfies SignalMessage));
          socket.on('close', () => void peer.close());
          return;
        }
        if (!this.peer) return;
        try {
          await this.peer.handle(message);
        } catch (error) {
          socket.send(JSON.stringify({ type: 'signal-error', message: errorMessage(error) } satisfies SignalMessage));
        }
      })();
    });
    socket.on('close', () => clearTimeout(authTimer));
  }

  private codeMatches(received = ''): boolean {
    if (!this.config.pairingCode) return this.config.dryRun;
    const expectedHash = createHash('sha256').update(this.config.pairingCode).digest();
    const receivedHash = createHash('sha256').update(received).digest();
    return timingSafeEqual(expectedHash, receivedHash);
  }

  private async handleHttp(request: any, response: any): Promise<void> {
    if (this.closing) {
      response.writeHead(503, { 'content-type': 'text/plain' });
      response.end('Host shutting down');
      return;
    }
    const url = new URL(request.url ?? '/', 'http://agent.local');
    if (url.pathname === '/agent/health' || url.pathname === '/agent/config') {
      const missing = this.config.dryRun ? [] : validateLiveConfig(this.config);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({
        ok: true,
        dryRun: this.config.dryRun,
        running: this.runtime.isRunning,
        mode: this.runtime.mode,
        native: this.runtime.nativeState,
        model: this.config.dryRun ? 'loopback' : selectedModel(this.config),
        provider: this.config.dryRun ? 'dry-run' : selectedProvider(this.config),
        stt: this.config.dryRun ? 'typed-input-only' : this.config.deepgram.model,
        iceServers: this.config.iceServers,
        requireApproval: this.config.requireApproval,
        missingLiveConfig: missing,
      }));
      return;
    }
    if (url.pathname.startsWith('/agent/')) {
      response.writeHead(404).end();
      return;
    }
    if (!this.config.serveConsole) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Console serving is disabled. Use the Vite dev server.');
      return;
    }
    this.serveStatic(url.pathname, response);
  }

  private serveStatic(pathname: string, response: any): void {
    const root = resolve('dist');
    const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const file = resolve(root, relative);
    if (!file.startsWith(`${root}${sep}`) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end('Not found');
      return;
    }
    response.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; media-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:",
    });
    createReadStream(file).pipe(response);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
