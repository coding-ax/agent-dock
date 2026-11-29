import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { resolveHerdrBinary } from './installer.js';
import { resolveHerdrSocketPath } from './protocol.js';
import { HerdrSocketClient } from './socket-client.js';

export interface HerdrTerminalFrame {
  type: 'output' | 'exit';
  data?: string;
  exitCode?: number;
}

export interface HerdrTerminalBridgeOptions {
  paneId: string;
  binaryPath?: string;
  socketPath?: string;
  sessionName?: string;
  /** Default `'control'` (interactive `--takeover`); `'observe'` is read-only. */
  mode?: 'control' | 'observe';
  onFrame(frame: HerdrTerminalFrame): void;
  /** Optional custom client for socket-backed fallback mode. */
  client?: HerdrSocketClient;
  /** Poll interval in ms when falling back to socket ANSI snapshot mode. Default 250ms. */
  fallbackPollMs?: number;
}

export interface HerdrTerminalBridgeHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  readonly transport: 'herdr-cli-stream' | 'herdr-socket-fallback';
}

/**
 * Attaches an AgentDock Web Terminal WebSocket directly to a live Herdr Agent PTY pane.
 *
 * Primary path: spawns `herdr [--session <name>] terminal session control <paneId> --takeover`
 * (or `observe`), decoding NDJSON `terminal.frame` base64 ANSI chunks into raw xterm output
 * and forwarding `terminal.input` / `terminal.resize` JSON frames.
 *
 * Fallback path (when `herdr` CLI binary is unavailable or talking to a pure UDS server):
 * streams `pane.read({ source: 'visible', format: 'ansi', strip_ansi: false })` over the
 * Herdr Unix socket and forwards keystrokes via `pane.send_text` / `pane.send_keys`.
 */
export function attachHerdrTerminal(options: HerdrTerminalBridgeOptions): HerdrTerminalBridgeHandle {
  const binaryPath = options.binaryPath?.trim() || 'herdr';
  const sessionName = options.sessionName?.trim() || undefined;
  const socketPath = resolveHerdrSocketPath({
    socketPath: options.socketPath,
    sessionName
  });
  const mode = options.mode ?? 'control';
  const resolvedBinary = resolveHerdrBinary({ binaryPath });

  if (!options.client && resolvedBinary.found && resolvedBinary.resolvedPath) {
    const args = [
      ...(sessionName ? ['--session', sessionName] : []),
      'terminal',
      'session',
      mode,
      options.paneId,
      ...(mode === 'control' ? ['--takeover'] : [])
    ];
    const child: ChildProcessWithoutNullStreams = spawn(resolvedBinary.resolvedPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(options.socketPath?.trim() ? { HERDR_SOCKET_PATH: socketPath } : {})
      }
    });

    let closed = false;
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', line => {
      if (closed || !line.trim()) return;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.type === 'terminal.frame' || msg.event === 'terminal.frame') {
          const b64 = typeof msg.bytes === 'string'
            ? msg.bytes
            : typeof msg.data === 'string'
              ? msg.data
              : typeof (msg.payload as Record<string, unknown> | undefined)?.bytes === 'string'
                ? String((msg.payload as Record<string, unknown>).bytes)
                : typeof (msg.payload as Record<string, unknown> | undefined)?.data === 'string'
                  ? String((msg.payload as Record<string, unknown>).data)
                  : '';
          if (b64) {
            options.onFrame({ type: 'output', data: Buffer.from(b64, 'base64').toString('utf8') });
          }
          return;
        }
        if (typeof msg.text === 'string') {
          options.onFrame({ type: 'output', data: msg.text });
        }
      } catch {
        // Non-JSON raw line
        options.onFrame({ type: 'output', data: `${line}\r\n` });
      }
    });

    child.stderr.on('data', chunk => {
      if (closed) return;
      const text = chunk.toString('utf8').trim();
      if (text) options.onFrame({ type: 'output', data: `\r\n\x1b[33m[herdr] ${text}\x1b[0m\r\n` });
    });

    child.once('exit', code => {
      if (closed) return;
      closed = true;
      rl.close();
      options.onFrame({ type: 'exit', exitCode: code ?? 0 });
    });

    return {
      transport: 'herdr-cli-stream',
      write(data: string) {
        if (closed || mode !== 'control' || !child.stdin.writable) return;
        const encoded = Buffer.from(data, 'utf8').toString('base64');
        child.stdin.write(`${JSON.stringify({ type: 'terminal.input', bytes: encoded })}\n`);
      },
      resize(cols: number, rows: number) {
        if (closed || mode !== 'control' || !child.stdin.writable) return;
        child.stdin.write(`${JSON.stringify({ type: 'terminal.resize', cols, rows })}\n`);
      },
      close() {
        if (closed) return;
        closed = true;
        rl.close();
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    };
  }

  // Socket fallback bridge (also supports real UDS mock servers and headless environments)
  const client = options.client ?? new HerdrSocketClient({ socketPath });
  let closed = false;
  let lastRevision = -1;
  let lastRendered = '';

  const poll = async () => {
    if (closed) return;
    try {
      const read = await client.paneRead({
        pane_id: options.paneId,
        source: 'visible',
        format: 'ansi',
        strip_ansi: false
      });
      if (closed) return;
      if (read.revision !== lastRevision || read.text !== lastRendered) {
        lastRevision = read.revision;
        lastRendered = read.text;
        options.onFrame({ type: 'output', data: `\x1b[2J\x1b[H${read.text.replace(/\r?\n/g, '\r\n')}` });
      }
    } catch (error) {
      if (closed) return;
      const msg = error instanceof Error ? error.message : String(error);
      options.onFrame({ type: 'output', data: `\r\n\x1b[90m[herdr socket] ${msg}\x1b[0m\r\n` });
    }
  };

  void poll();
  const timer = setInterval(() => void poll(), options.fallbackPollMs ?? 250);
  timer.unref?.();

  return {
    transport: 'herdr-socket-fallback',
    write(data: string) {
      if (closed || mode !== 'control') return;
      if (data === '\x03') {
        void client.paneSendKeys(options.paneId, ['ctrl+c']).catch(() => undefined);
      } else if (data === '\x1b') {
        void client.paneSendKeys(options.paneId, ['esc']).catch(() => undefined);
      } else if (data === '\r' || data === '\n') {
        void client.paneSendKeys(options.paneId, ['enter']).catch(() => undefined);
      } else {
        void client.paneSendText(options.paneId, data).catch(() => undefined);
      }
    },
    resize(_cols: number, _rows: number) {
      // Socket pane resize uses directional deltas; no-op in fallback mode
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
    }
  };
}
