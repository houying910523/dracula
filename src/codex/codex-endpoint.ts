import { createInterface, type Interface } from 'node:readline';
import { pino } from 'pino';
import { WebSocket } from 'ws';
import type {
  CodexEndpointConfig,
  CodexStdioEndpointConfig,
  CodexWebsocketEndpointConfig,
  EndpointCallback,
  RpcId,
} from './types';

export class CodexProtocolError extends Error {}
export class CodexGatewayError extends Error {}

export interface CodexEndpoint {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  respond(requestId: RpcId, result: unknown): Promise<void>;
  respondError(requestId: RpcId, error: { code: number; message: string }): Promise<void>;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  timeout: NodeJS.Timeout;
};

abstract class RpcEndpoint<T = CodexEndpointConfig> implements CodexEndpoint {
  protected abstract readonly kind: CodexEndpointConfig['kind'];
  private nextId = 1;
  private active = false;
  private connected = false;
  private connecting?: Promise<void>;
  private intentionallyClosed = false;
  private readonly pendingRequests = new Map<number, PendingRequest>();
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
    if (this.connecting) return this.connecting;
    if (this.connected) return;
    this.intentionallyClosed = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.active = true;
    this.connecting = this.initialize()
      .catch(async (error: unknown) => {
        this.clearConnection(new CodexGatewayError('Codex initialization failed'));
        await this.closeTransport();
        this.scheduleReconnect();
        throw error;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  private async initialize(): Promise<void> {
    await this.openTransport();
    if (!this.active) throw new CodexGatewayError('Codex connection closed');
    await this.requestForResponse('initialize', {
      clientInfo: {
        name: 'dracula',
        version: '0.1.0',
      },
      capabilities: {
        experimentalApi: true,
        requiredHumanApproval: true,
        requestAttestation: false,
      },
    });
    await this.writeFrame(JSON.stringify({ method: 'initialized' }));
    if (!this.active) throw new CodexGatewayError('Codex connection closed');
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.intentionallyClosed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.clearConnection(new CodexGatewayError('Codex connection closed'));
    await this.closeTransport();
    await this.connecting?.catch(() => {});
  }

  isConnected(): boolean {
    return this.connected;
  }

  async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.intentionallyClosed) throw new CodexGatewayError('Codex is not connected');
    if (!this.connected) await this.connect();
    return this.requestForResponse<T>(method, params);
  }

  async respond(requestId: RpcId, result: unknown): Promise<void> {
    if (!this.connected) throw new CodexGatewayError('Codex is not connected');
    await this.writeFrame(JSON.stringify({ id: requestId, result }));
  }

  async respondError(requestId: RpcId, error: { code: number; message: string }): Promise<void> {
    if (!this.connected) throw new CodexGatewayError('Codex is not connected');
    await this.writeFrame(JSON.stringify({ id: requestId, error }));
  }

  private async requestForResponse<T>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    if (!this.active) throw new CodexGatewayError('Codex is not connected');
    const id = this.nextId++;
    const frame = JSON.stringify({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new CodexProtocolError(`Codex request timed out: ${method}`));
        this.callback.onTimeout?.(id, method);
      }, 30_000);
      this.pendingRequests.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        method,
        timeout,
      });
      this.writeFrame(frame).catch((error: unknown) => {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(error);
      });
    });
  }

  protected readonly handleMessage = (frame: string): void => {
    let payload: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(frame);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Expected an RPC object');
      }
      payload = value as Record<string, unknown>;
      if ('method' in payload) {
        if (
          typeof payload.method !== 'string' ||
          ('id' in payload && typeof payload.id !== 'number' && typeof payload.id !== 'string')
        ) {
          throw new Error('Invalid RPC method or id');
        }
      } else if (
        (typeof payload.id !== 'number' && typeof payload.id !== 'string') ||
        'result' in payload === 'error' in payload
      ) {
        throw new Error('Invalid RPC response');
      }
      if ('error' in payload) {
        const error = payload.error;
        if (
          !error ||
          typeof error !== 'object' ||
          !('code' in error) ||
          typeof error.code !== 'number' ||
          !('message' in error) ||
          typeof error.message !== 'string'
        ) {
          throw new Error('Invalid RPC error');
        }
      }
    } catch (cause) {
      this.handleClose(new CodexProtocolError('Invalid Codex RPC frame', { cause }));
      return;
    }
    if ('method' in payload) {
      try {
        this.callback.onFrame(frame);
      } catch (cause) {
        this.handleClose(new CodexProtocolError('Codex event dispatch failed', { cause }));
      }
      return;
    }
    if (typeof payload.id !== 'number') return;
    const pending = this.pendingRequests.get(payload.id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingRequests.delete(payload.id);
    const outcome =
      'error' in payload
        ? { ok: false as const, error: payload.error as { code: number; message: string } }
        : { ok: true as const, result: payload.result };
    try {
      this.callback.onResponse?.(payload.id, pending.method, outcome);
    } catch (cause) {
      const error = new CodexProtocolError('Codex response dispatch failed', { cause });
      pending.reject(error);
      this.handleClose(error);
      return;
    }
    if ('error' in payload) {
      const error = payload.error as { code: number; message: string };
      pending.reject(
        new CodexProtocolError(
          `Codex request failed: ${pending.method} (${error.code}): ${error.message}`,
          { cause: error },
        ),
      );
    } else {
      pending.resolve(payload.result);
    }
  };

  protected readonly handleClose = (error: Error): void => {
    if (!this.active) return;
    this.clearConnection(error);
    void this.closeTransport();
    this.callback.onClose(error);
    this.scheduleReconnect();
  };

  private clearConnection(error: Error): void {
    this.active = false;
    this.connected = false;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  private scheduleReconnect(): void {
    if (this.kind !== 'websocket' || this.reconnectTimer || this.intentionallyClosed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch((error: unknown) => {
        this.logger.error({ error }, 'Failed to reconnect Codex WebSocket');
        this.scheduleReconnect();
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
    if (!lines || !this.config) return;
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
    for (const reject of this.writes) reject(error);
    this.writes.clear();
  }

  protected async writeFrame(frame: string): Promise<void> {
    const config = this.config;
    if (!this.lines || !config) throw new CodexGatewayError('Codex stdio is not connected');
    await new Promise<void>((resolve, reject) => {
      this.writes.add(reject);
      try {
        // The write callback waits for flushing, including when write() returns false.
        config.stdin.write(`${frame}\n`, (error?: Error | null) => {
          this.writes.delete(reject);
          if (error) reject(error);
          else resolve();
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
        if (this.ws !== ws) return;
        this.handleMessage(this.toMessageString(payload));
      });
      const close = (error: Error) => {
        reject(error);
        if (this.ws !== ws) return;
        this.ws = undefined;
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
        this.handleClose(error);
      };
      ws.on('error', close);
      ws.on('close', () => close(new CodexGatewayError('Codex WebSocket closed')));
    });
  }

  protected async closeTransport(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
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
        if (error) reject(error);
        else resolve();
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
