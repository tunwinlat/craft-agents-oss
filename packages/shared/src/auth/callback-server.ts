import { createHash, timingSafeEqual } from 'crypto';
import { createServer as createHttpServer, type Server } from 'http';
import { URL } from 'url';
import { CALLBACK_PAGE_HEADERS, generateCallbackPage, type AppType } from './callback-page.ts';

// Re-export for backwards compatibility
export { generateCallbackPage, type AppType } from './callback-page.ts';

const START_PORT = 6477;
const MAX_PORT_ATTEMPTS = 100;
/** With `requireState`, give up after this many refused callbacks (stray or forged requests). */
export const MAX_REJECTED_CALLBACKS = 20;

export interface CallbackPayload {
  // For now just the query params. In the future we may extend this with other request properties.
  query: Record<string, string>;
}

export interface CallbackServer {
  promise: Promise<CallbackPayload>;
  url: string;
  /** Close the callback server. Call this on component unmount to clean up. */
  close: () => void | Promise<void>;
  /**
   * Set the OAuth `state` this sign-in sent to the provider. Only meaningful with
   * `requireState: true`: call it before opening the browser. Callbacks whose `state` is
   * missing, different or already used are refused and the server keeps waiting.
   */
  expectState: (state: string) => void;
}

/** Why a callback's `state` was refused, or 'ok'. */
export type CallbackStateCheck = 'ok' | 'not-ready' | 'missing' | 'mismatch' | 'replayed';

/** Constant-time string comparison (hashing first makes the lengths equal). */
function statesEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

/**
 * Single-use check of the `state` an OAuth provider sends back against the one we sent
 * (RFC 6749 §10.12). The first matching callback is accepted; anything after it is a replay.
 */
export function createCallbackStateVerifier(): {
  expect: (state: string) => void;
  check: (received: string | undefined) => CallbackStateCheck;
} {
  let expected: string | null = null;
  let used = false;
  return {
    expect: (state: string) => {
      if (!state) throw new Error('OAuth state must not be empty');
      expected = state;
      used = false;
    },
    check: (received) => {
      if (expected === null) return 'not-ready';
      if (used) return 'replayed';
      if (!received) return 'missing';
      if (!statesEqual(received, expected)) return 'mismatch';
      used = true;
      return 'ok';
    },
  };
}

const STATE_REJECTION_DETAIL: Record<Exclude<CallbackStateCheck, 'ok'>, string> = {
  'not-ready': 'no sign-in is waiting for this response.',
  missing: 'the response has no state parameter, so it can\'t be matched to your sign-in.',
  mismatch: 'the response doesn\'t match the sign-in in progress.',
  replayed: 'this response was already used.',
};

/**
 * Attempt to bind an HTTP server to the given port.
 * Resolves on success, rejects on error (e.g. EADDRINUSE).
 */
function tryBind(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Use 'localhost' consistently for both the bind address and the URL
    // that callers construct (avoids subtle mismatches between 127.0.0.1 and localhost).
    server.listen(port, 'localhost', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

export interface CreateCallbackServerOptions {
  appType?: AppType;
  /** Deep link URL to redirect to after successful auth (e.g., craftagents://auth-complete) */
  deeplinkUrl?: string;
  /** Fixed port to bind to. If set, only that port is tried (no range scanning). */
  port?: number;
  /** URL paths to accept as callbacks. Default: ['/callback', '/oauth/callback']. */
  callbackPaths?: string[];
  /**
   * Accept only callbacks carrying the `state` passed to `expectState()`, once. Refused
   * callbacks get an error page and don't end the wait, so a forged request can neither
   * inject a code nor cancel the real sign-in. Without this, the first callback wins
   * and the caller must check `state` itself.
   */
  requireState?: boolean;
}

/**
 * Creates an OAuth callback server by binding directly to a port in the range
 * START_PORT .. START_PORT + MAX_PORT_ATTEMPTS - 1.
 *
 * Unlike a check-then-bind approach, this eliminates the TOCTOU race condition
 * by attempting to bind the real server on each candidate port. If the port is
 * already in use (EADDRINUSE), the server is closed and the next port is tried.
 */
export async function createCallbackServer(options?: CreateCallbackServerOptions): Promise<CallbackServer> {
  const appType = options?.appType ?? 'terminal';
  const deeplinkUrl = options?.deeplinkUrl;
  const allowedPaths = new Set(options?.callbackPaths ?? ['/callback', '/oauth/callback']);
  const requireState = options?.requireState === true;
  const stateVerifier = createCallbackStateVerifier();
  let rejectedCallbacks = 0;

  let server: Server | null = null;
  let boundPort: number | null = null;
  let resolveCallback: ((payload: CallbackPayload) => void) | null = null;
  let rejectCallback: ((error: Error) => void) | null = null;

  const callbackPromise = new Promise<CallbackPayload>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  // Build the request handler. It closes over `boundPort` which is set before
  // any requests can arrive (the browser isn't opened until after we return).
  const requestHandler = async (req: import('http').IncomingMessage, res: import('http').ServerResponse) => {
    // Refused requests (unknown path, bad state) leave the server listening for the real callback
    let refused = false;
    try {
      const url = new URL(req.url || '/', `http://localhost:${boundPort}`);

      if (!allowedPaths.has(url.pathname)) {
        refused = true;
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Not found');
        return;
      }

      const query: Record<string, string> = {};
      url.searchParams.forEach((value, key) => {
        query[key] = value;
      });

      if (requireState) {
        const check = stateVerifier.check(query.state);
        if (check !== 'ok') {
          refused = true;
          // Refuse without ending the wait: the provider's real redirect may still arrive.
          res.writeHead(400, CALLBACK_PAGE_HEADERS);
          res.end(generateCallbackPage({
            title: 'Sign-in Response Rejected',
            isSuccess: false,
            errorDetail: `${STATE_REJECTION_DETAIL[check]} Close this tab and start the sign-in again from the app if it doesn't complete.`,
            appType,
          }));
          rejectedCallbacks++;
          if (rejectedCallbacks >= MAX_REJECTED_CALLBACKS) {
            // Bounded: stop listening and fail the sign-in rather than wait on a flood
            refused = false;
            rejectCallback?.(new Error('Too many invalid sign-in responses. Try signing in again.'));
          }
          return;
        }
      }

      const payload: CallbackPayload = {
        query,
      };

      // Check if this looks like a successful auth callback
      const hasCode = !!query.code;
      const hasError = !!query.error;

      // Send a styled success/error page
      const html = generateCallbackPage({
        title: hasError ? 'Authorization Failed' : 'Authorization Complete',
        isSuccess: hasCode && !hasError,
        errorDetail: query.error_description || query.error,
        appType,
        deeplinkUrl: (hasCode && !hasError) ? deeplinkUrl : undefined,
      });

      res.writeHead(200, CALLBACK_PAGE_HEADERS);
      res.end(html);

      if (server) {
        server.close();
        server = null;
      }

      if (resolveCallback) {
        resolveCallback(payload);
      }
    } catch (error) {
      const html = generateCallbackPage({
        title: 'Error',
        isSuccess: false,
        errorDetail: error instanceof Error ? error.message : 'Internal Server Error',
        appType,
      });

      res.writeHead(500, CALLBACK_PAGE_HEADERS);
      res.end(html);

      if (rejectCallback) {
        rejectCallback(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      if (server && !refused) {
        server.close();
        server = null;
      }
    }
  };

  // Port selection: fixed port (options.port) or scan default range.
  const fixedPort = options?.port;
  const portStart = fixedPort ?? START_PORT;
  const portAttempts = fixedPort != null ? 1 : MAX_PORT_ATTEMPTS;

  for (let i = 0; i < portAttempts; i++) {
    const port = portStart + i;
    const candidate = createHttpServer(requestHandler);

    try {
      await tryBind(candidate, port);
      // Bind succeeded — wire up the error handler for runtime errors
      // and propagate them to the callback promise.
      server = candidate;
      boundPort = port;
      server.on('error', (err) => {
        rejectCallback?.(err instanceof Error ? err : new Error(String(err)));
      });
      break;
    } catch (err: unknown) {
      // Port in use — close the candidate and try the next one
      candidate.close();
      const isAddressInUse =
        err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
      if (!isAddressInUse) {
        // Unexpected error (e.g. permission denied) — propagate immediately
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  if (server === null || boundPort === null) {
    if (fixedPort != null) {
      throw new Error(`Port ${fixedPort} is already in use`);
    }
    throw new Error(`No available port found in range ${START_PORT}-${START_PORT + MAX_PORT_ATTEMPTS - 1}`);
  }

  const callbackUrl = `http://localhost:${boundPort}`;

  return {
    promise: callbackPromise,
    url: callbackUrl,
    close: () => {
      if (server) {
        server.close();
        server = null;
      }
    },
    expectState: (state: string) => stateVerifier.expect(state),
  };
}
