import { connect, type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders } from 'node:http2';

export interface PersistentRequest {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

interface SessionEntry {
  session: ClientHttp2Session;
  retired: boolean;
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Small persistent HTTP/2 client for Node's GenerateContent SSE endpoint.
 * Sessions are shared per origin; aborting one request never kills the pool.
 * No credentials or request payloads are written to logs by this class.
 */
export class PersistentHttp2Transport {
  private readonly sessions = new Map<string, SessionEntry>();
  private closed = false;

  warm(url: URL): void {
    if (this.closed) return;
    try {
      this.sessionFor(url);
    } catch {
      // A later real request reports the connection error through its normal
      // provider error path. Pre-warming must never create an unhandled rejection.
    }
  }

  async request(url: URL, init: PersistentRequest): Promise<Response> {
    if (this.closed) throw new Error('HTTP/2 transport is closed');
    if (init.signal.aborted) throw abortError();
    const entry = this.sessionFor(url);
    const session = entry.session;

    return new Promise<Response>((resolve, reject) => {
      let request: ClientHttp2Stream;
      let responseResolved = false;
      let bodyDone = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const cleanup = () => init.signal.removeEventListener('abort', onAbort);
      const closeBody = () => {
        if (bodyDone) return;
        bodyDone = true;
        cleanup();
        try { streamController?.close(); } catch { /* already terminated by abort/error/cancel */ }
      };
      const errorBody = (error: Error) => {
        if (bodyDone) return;
        bodyDone = true;
        cleanup();
        try { streamController?.error(error); } catch { /* already terminated */ }
      };
      const onAbort = () => {
        cleanup();
        const error = abortError();
        if (!responseResolved) {
          responseResolved = true;
          reject(error);
        }
        errorBody(error);
        request.destroy();
      };

      try {
        const headers: Record<string, string | number> = {
          ':method': init.method,
          ':path': `${url.pathname}${url.search}`,
        };
        for (const [name, value] of Object.entries(init.headers)) {
          const normalized = name.toLowerCase();
          if (normalized.startsWith(':')) throw new Error('Application headers cannot override HTTP/2 pseudo-headers');
          headers[normalized] = value;
        }
        if (!Object.keys(headers).some((key) => key === 'content-length')) {
          headers['content-length'] = Buffer.byteLength(init.body);
        }
        request = session.request(headers);
      } catch (error) {
        reject(error);
        return;
      }

      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          streamController = controller;
          request.on('data', (chunk: Buffer | Uint8Array) => {
            if (bodyDone) return;
            try {
              controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            } catch (error) {
              errorBody(error instanceof Error ? error : new Error(String(error)));
              request.destroy();
            }
          });
          request.once('end', closeBody);
          request.once('aborted', () => {
            const error = abortError();
            errorBody(error);
            failBeforeResponse(error);
          });
          request.once('error', (error) => {
            errorBody(error);
            failBeforeResponse(error);
          });
          request.once('close', () => {
            // Node can report an RST_STREAM before headers as close only.
            if (bodyDone && responseResolved) return;
            const error = new Error(responseResolved
              ? 'HTTP/2 stream closed before the response body completed'
              : 'HTTP/2 stream closed before response headers');
            if (!bodyDone) errorBody(error);
            failBeforeResponse(error);
          });
        },
        cancel: (reason) => {
          bodyDone = true;
          cleanup();
          request.destroy(reason instanceof Error ? reason : undefined);
        },
      });

      const failBeforeResponse = (error: Error) => {
        cleanup();
        if (responseResolved) return;
        responseResolved = true;
        reject(error);
      };
      request.once('error', failBeforeResponse);
      request.once('response', (incoming: IncomingHttpHeaders) => {
        if (responseResolved) return;
        responseResolved = true;
        const status = Number(incoming[':status'] ?? 502);
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming)) {
          if (name.startsWith(':') || value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else headers.set(name, String(value));
        }
        const responseBody = status === 204 || status === 304 ? null : body;
        resolve(new Response(responseBody, {
          status: Number.isInteger(status) && status >= 200 && status <= 599 ? status : 502,
          headers,
        }));
      });

      init.signal.addEventListener('abort', onAbort, { once: true });
      if (init.signal.aborted) onAbort();
      else request.end(init.body);
    });
  }

  close(): void {
    this.closed = true;
    for (const { session } of this.sessions.values()) {
      session.close();
      session.destroy();
    }
    this.sessions.clear();
  }

  private sessionFor(url: URL): SessionEntry {
    if (this.closed) throw new Error('HTTP/2 transport is closed');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Unsupported HTTP/2 origin protocol: ${url.protocol}`);
    }
    const key = url.origin;
    const existing = this.sessions.get(key);
    if (existing && !existing.retired && !existing.session.closed && !existing.session.destroyed) return existing;

    const session = connect(key, {
      settings: { enablePush: false },
    });
    const entry: SessionEntry = { session, retired: false };
    this.sessions.set(key, entry);
    session.on('goaway', () => { entry.retired = true; });
    session.on('error', () => {
      entry.retired = true;
      if (this.sessions.get(key) === entry) this.sessions.delete(key);
    });
    session.on('close', () => {
      if (this.sessions.get(key) === entry) this.sessions.delete(key);
    });
    return entry;
  }
}
