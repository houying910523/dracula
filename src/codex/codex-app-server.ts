import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import type { Config } from '../config';
import type { CodexEndpointConfig } from './types';

abstract class ProcessRunner {
  protected child?: ChildProcessWithoutNullStreams;
  protected closed?: Promise<void>;
  protected readonly logger = pino({ level: 'info' });
  protected serverEpoch?: string;
  protected stderr: Buffer;

  constructor(private readonly codexBin: string) {
    this.stderr = Buffer.alloc(0);
  }

  abstract listen(): string;

  abstract endpoint(): CodexEndpointConfig;

  abstract kind(): string;

  async launch(): Promise<void> {
    const serverEpoch = randomUUID();
    const child = spawn(this.codexBin, ['app-server', '--listen', this.listen()], {
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.closed = new Promise<void>((resolve) => {
      child.once('close', (code, exitSignal) => {
        this.child = undefined;
        this.closed = undefined;
        this.logger.info({ serverEpoch, code, signal: exitSignal }, 'Codex app-server closed');
        resolve();
      });
    });
    let timeout: NodeJS.Timeout | undefined;
    try {
      this.serverEpoch = await new Promise<string>((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Codex app-server startup timeout')), 10_000);
        child.once('error', reject);
        child.once('exit', (code, signal) => {
          // Descendants can keep the pipes open after the app-server itself exits.
          signalGroup(child, 'SIGKILL');
          reject(new Error(`Codex app-server exited (code=${code}, signal=${signal})`));
        });
        child.stderr.on('data', (chunk) => {
          this.stderr = Buffer.concat([this.stderr, chunk]).subarray(-8192);
        });
        child.stdout.resume();
        resolve(serverEpoch);
      });
      this.logger.info(
        {
          serverEpoch,
          childPid: child.pid,
          transport: this.kind(),
          stderr: this.stderr.toString(),
        },
        'Codex app-server started',
      );
    } catch (error) {
      await this.terminate();
      throw new Error(
        `Codex app-server startup failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  async terminate(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const timeout = setTimeout(() => signalGroup(child, 'SIGKILL'), 3000);
    try {
      signalGroup(child, 'SIGTERM');
      await this.closed;
    } finally {
      clearTimeout(timeout);
    }
  }
}

class CodexStdioProcessRunner extends ProcessRunner {
  kind(): 'stdio' {
    return 'stdio';
  }

  listen(): string {
    return 'stdio://';
  }

  endpoint(): CodexEndpointConfig {
    if (this.child) {
      return {
        kind: this.kind(),
        stdin: this.child.stdin,
        stdout: this.child.stdout,
        serverEpoch: this.serverEpoch ?? '',
      };
    }
    throw new Error('unresolved stdio endpoint config');
  }
}

class CodexWebSocketProcessRunner extends ProcessRunner {
  listen(): string {
    return 'ws://127.0.0.1:0';
  }

  endpoint(): CodexEndpointConfig {
    const address = this.stderr
      .toString('utf8')
      .match(/listening on: (ws:\/\/127\.0\.0\.1:(\d+))\r?\n/);
    if (address && Number(address[2]) > 0 && Number(address[2]) <= 65535) {
      return {
        kind: this.kind(),
        url: address[1],
        serverEpoch: this.serverEpoch ?? '',
      };
    }
    throw new Error('unresolved websocket endpoint config');
  }

  kind(): 'websocket' {
    return 'websocket';
  }
}

export class CodexAppServer {
  private changing = false;
  private processRunner?: ProcessRunner;

  constructor(private readonly config: Config) {}

  async start(): Promise<void> {
    if (this.changing) throw new Error('CodexAppServer start/stop is in progress');
    if (this.processRunner) return;
    this.changing = true;
    try {
      this.processRunner = this.createProcessRunner();
      await this.processRunner.launch();
    } finally {
      this.changing = false;
    }
  }

  async stop(): Promise<void> {
    if (this.changing) throw new Error('CodexAppServer start/stop is in progress');
    this.changing = true;
    try {
      if (this.processRunner) {
        await this.processRunner.terminate();
        this.processRunner = undefined;
      }
    } finally {
      this.changing = false;
    }
  }

  endpoint(): CodexEndpointConfig {
    if (!this.processRunner) throw new Error('CodexAppServer is not ready');
    return this.processRunner.endpoint();
  }

  createProcessRunner(): ProcessRunner {
    const transport = this.config.codexTransport ?? 'stdio';
    if (transport === 'stdio') return new CodexStdioProcessRunner(this.config.codexBin);
    if (transport === 'websocket') return new CodexWebSocketProcessRunner(this.config.codexBin);
    throw new Error('unsupported codex transport kind');
  }
}

function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
