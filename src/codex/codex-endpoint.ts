import { createInterface, type Interface } from 'node:readline';
import { pino } from 'pino';
import { WebSocket } from 'ws';
import type {
  CodexEndpointConfig,
  CodexStdioEndpointConfig,
  CodexWebsocketEndpointConfig,
  EndpointCallback,
} from './types';

export class CodexProtocolError extends Error {}
export class CodexGatewayError extends Error {}

export interface CodexEndpoint {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  sendFrame(frame: string): Promise<void>;
}

abstract class RpcEndpoint<T = CodexEndpointConfig> implements CodexEndpoint {
  protected abstract readonly kind: CodexEndpointConfig['kind'];
  private active = false;
  private connected = false;
  private connecting?: Promise<void>;
  private intentionallyClosed = false;
  private reconnectTimer?: NodeJS.Timeout;
  private readonly logger = pino({ level: 'info' });

  constructor(
    protected readonly endpointConfig: T,
    private readonly callback: EndpointCallback,
  ) {}

  protected abstract openTransport(): Promise<void>;
  protected abstract closeTransport(): Promise<void>;
  protected abstract writeFrame(frame: string): Promise<void>;

  async connect(): Promise<void> {
    if (this.connecting) {
      return this.connecting;
    }
    if (this.connected) {
      return;
    }
    this.intentionallyClosed = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.active = true;
    this.connecting = this.openConnection()
      .catch(async (error: unknown) => {
        this.clearConnection();
        await this.closeTransport();
        this.scheduleReconnect();
        throw error;
      })
      .then(() => this.callback.onOpen?.())
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  private async openConnection(): Promise<void> {
    await this.openTransport();
    if (!this.active) {
      throw new CodexGatewayError('Codex connection closed');
    }
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.intentionallyClosed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.clearConnection();
    await this.closeTransport();
    await this.connecting?.catch(() => {});
  }

  isConnected(): boolean {
    return this.connected;
  }

  async sendFrame(frame: string): Promise<void> {
    if (!this.connected) {
      throw new CodexGatewayError('Codex is not connected');
    }
    try {
      await this.writeFrame(frame);
    } catch (cause) {
      this.handleClose(cause instanceof Error ? cause : new Error('Codex write failed', { cause }));
      throw cause;
    }
  }

  protected readonly handleMessage = (frame: string): void => {
    this.callback.onFrame(frame);
  };

  protected readonly handleClose = (error: Error): void => {
    if (!this.active) {
      return;
    }
    this.clearConnection();
    void this.closeTransport();
    this.scheduleReconnect();
    this.callback.onClose(error);
  };

  private clearConnection(): void {
    this.active = false;
    this.connected = false;
  }

  private scheduleReconnect(): void {
    if (this.kind !== 'websocket' || this.reconnectTimer || this.intentionallyClosed) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch((error: unknown) => {
        this.logger.error({ error }, 'Failed to reconnect Codex WebSocket');
      });
    }, 3_000);
  }
}

class CodexStdioEndpoint extends RpcEndpoint<CodexStdioEndpointConfig> {
  private lines?: Interface;
  private readonly writes = new Set<(error: Error) => void>();

  protected readonly kind = 'stdio';
  private config?: CodexStdioEndpointConfig;

  protected async openTransport(): Promise<void> {
    const config = this.endpointConfig;
    this.config = config;
    const { stdin, stdout } = config;
    if (!stdin.writable || !stdout.readable) {
      throw new CodexGatewayError('Codex stdio is closed');
    }
    stdin.on('error', this.handleClose);
    stdin.on('close', this.onClose);
    stdin.on('finish', this.onClose);
    stdout.on('close', this.onClose);
    this.lines = createInterface({ input: stdout, crlfDelay: Infinity, terminal: false });
    this.lines.on('line', this.handleMessage);
    this.lines.on('close', this.onClose);
    this.lines.on('error', this.handleClose);
  }

  protected async closeTransport(): Promise<void> {
    const lines = this.lines;
    if (!lines || !this.config) {
      return;
    }
    this.lines = undefined;
    lines.off('line', this.handleMessage);
    lines.off('close', this.onClose);
    lines.close();
    lines.off('error', this.handleClose);
    const { stdin, stdout } = this.config;
    stdin.off('error', this.handleClose);
    stdin.off('close', this.onClose);
    stdin.off('finish', this.onClose);
    stdout.off('close', this.onClose);
    const error = new CodexGatewayError('Codex stdio closed');
    for (const reject of this.writes) {
      reject(error);
    }
    this.writes.clear();
  }

  protected async writeFrame(frame: string): Promise<void> {
    const config = this.config;
    if (!this.lines || !config) {
      throw new CodexGatewayError('Codex stdio is not connected');
    }
    await new Promise<void>((resolve, reject) => {
      this.writes.add(reject);
      try {
        // The write callback waits for flushing, including when write() returns false.
        config.stdin.write(`${frame}\n`, (error?: Error | null) => {
          this.writes.delete(reject);
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      } catch (error) {
        this.writes.delete(reject);
        reject(error);
      }
    });
  }

  private readonly onClose = (): void => {
    this.handleClose(new CodexGatewayError('Codex stdio closed'));
  };
}

class CodexWebsocketEndpoint extends RpcEndpoint<CodexWebsocketEndpointConfig> {
  private ws?: WebSocket;
  protected readonly kind = 'websocket';

  protected async openTransport(): Promise<void> {
    const config = this.endpointConfig;
    const ws = new WebSocket(config.url, { handshakeTimeout: 10_000 });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.on('message', (payload) => {
        if (this.ws !== ws) {
          return;
        }
        this.handleMessage(this.toMessageString(payload));
      });
      const close = (error: Error) => {
        reject(error);
        if (this.ws !== ws) {
          return;
        }
        this.ws = undefined;
        if (ws.readyState !== WebSocket.CLOSED) {
          ws.terminate();
        }
        this.handleClose(error);
      };
      ws.on('error', close);
      ws.on('close', () => close(new CodexGatewayError('Codex WebSocket closed')));
    });
  }

  protected async closeTransport(): Promise<void> {
    const ws = this.ws;
    if (!ws) {
      return;
    }
    this.ws = undefined;
    if (ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws.once('close', resolve);
        ws.terminate();
      });
    }
  }

  protected async writeFrame(frame: string): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new CodexGatewayError('Codex WebSocket is not connected');
    }
    await new Promise<void>((resolve, reject) => {
      ws.send(frame, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  private toMessageString(payload: WebSocket.RawData): string {
    if (payload instanceof ArrayBuffer) {
      return Buffer.from(payload).toString('utf8');
    }

    if (Array.isArray(payload)) {
      return Buffer.concat(payload).toString('utf8');
    }

    return payload.toString('utf8');
  }
}

export function createCodexEndpoint(
  config: CodexEndpointConfig,
  callback: EndpointCallback,
): CodexEndpoint {
  const kind = config.kind;
  if (kind === 'stdio') {
    return new CodexStdioEndpoint(config, callback);
  } else if (kind === 'websocket') {
    return new CodexWebsocketEndpoint(config, callback);
  } else {
    throw new Error('unsupported codex endpoint type');
  }
}
