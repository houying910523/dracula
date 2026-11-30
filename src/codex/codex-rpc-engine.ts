import { pino, type Logger } from 'pino';
import { WebSocket } from 'ws';
import type { EventDispatcher } from '../event-dispatcher';
import type { RpcId, ThreadReference, TurnInput, TurnReference } from './types';

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  id: number;
  method: string;
  timeout: NodeJS.Timeout;
};
type CodexRequest = {
  jsonrpc: string;
  id?: number;
  params?: Record<string, unknown>;
  method?: string;
};
export class CodexProtocolError extends Error {}
export class CodexGatewayError extends Error {}

class CodexEndpoint {
  private ws?: WebSocket;
  private nextId = 1;
  private connected = false;
  private connecting?: Promise<void>;
  private intentionallyClosed = false;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private reconnectTimer?: NodeJS.Timeout;
  private logger: Logger;

  constructor(
    private readonly endpoint: () => string,
    private readonly onMessage: (msg: string) => void,
  ) {
    this.logger = pino({
      level: 'info',
    });
  }

  connect(): Promise<void> {
    if (this.connecting) {
      return this.connecting;
    }
    if (this.connected) {
      return Promise.resolve();
    }

    this.intentionallyClosed = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.connecting = this.initialize().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async initialize(): Promise<void> {
    let ws: WebSocket | undefined;
    try {
      ws = await this.openSocket();
      await this.request('initialize', {
        clientInfo: {
          name: 'codex_vscode',
          title: 'Codex VS Code Extension',
          version: '0.1.0',
        },
      });
      await this.sendRequest(undefined, 'initialized');
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        throw new CodexGatewayError('Codex WebSocket closed during initialization');
      }
      this.connected = true;
    } catch (error) {
      if (ws) {
        this.closeSocket(ws, new CodexGatewayError('Codex initialization failed'));
      }
      this.scheduleReconnect();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.intentionallyClosed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    if (!this.ws) {
      this.connected = false;
      return;
    }

    const ws = this.ws;
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      this.closeSocket(ws, new CodexGatewayError('Codex WebSocket closed'));
    });
    await this.connecting?.catch(() => {});
  }

  async send<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    responseId?: number,
  ): Promise<T> {
    await this.connect();
    return this.request<T>(method, params, responseId);
  }

  private request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    responseId?: number,
  ): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new CodexGatewayError('Codex WebSocket is not connected');
    }
    const id = responseId ?? this.nextId++;

    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new CodexProtocolError(`Codex request timed out: ${method}`));
      }, 20_000);

      this.pendingRequests.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        id,
        method,
        timeout,
      });
      this.sendRequest(id, method, params).catch((error) => {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(error);
      });
    });
  }

  async sendRequest(
    id: number | undefined,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new CodexGatewayError('Codex WebSocket is not connected');
    }
    const response: CodexRequest = {
      jsonrpc: '2.0',
      id: id,
      params: params,
    };
    if (method) {
      response.method = method;
    }
    const payload = JSON.stringify(response);
    return new Promise((resolve, reject) => {
      ws.send(payload, (error?: Error) => {
        if (error) {
          reject(error);
        } else {
          resolve(payload);
        }
      });
    });
  }

  handleMessage(message: string): void {
    const payload = JSON.parse(message);
    const id: number = payload.id;
    const pending = this.pendingRequests.get(id);
    if (pending) {
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(id);
      if ('error' in payload) {
        pending.reject(
          new CodexProtocolError(
            `Codex request failed: ${pending.method} (${payload.error?.code}): ${payload.error?.message}`,
            { cause: payload.error },
          ),
        );
      } else {
        pending.resolve(payload.result);
      }
    } else {
      this.onMessage(message);
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  private openSocket(): Promise<WebSocket> {
    return new Promise<WebSocket>((resolve, reject) => {
      const endpoint = this.endpoint();
      this.logger.info({ wsUrl: endpoint }, 'Connecting to Codex WebSocket');

      const ws = new WebSocket(endpoint, { handshakeTimeout: 10_000 });
      this.ws = ws;

      ws.on('open', () => {
        this.logger.info('Connected to Codex WebSocket');
        resolve(ws);
      });

      ws.on('message', (payload) => {
        if (this.ws === ws) {
          this.handleMessage(this.toMessageString(payload));
        }
      });

      ws.on('error', (error) => {
        this.logger.error(
          {
            error,
          },
          'Codex WebSocket error',
        );
        reject(error);
        this.closeSocket(ws, error);
      });

      ws.on('close', () => {
        this.logger.warn('Codex WebSocket closed');
        const error = new CodexGatewayError('Codex WebSocket closed');
        reject(error);
        this.closeSocket(ws, error);
      });
    });
  }

  private closeSocket(ws: WebSocket, error: Error): void {
    if (this.ws !== ws) {
      return;
    }
    this.ws = undefined;
    this.connected = false;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    if (ws.readyState !== WebSocket.CLOSED) {
      ws.terminate();
    }
    this.scheduleReconnect();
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

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.intentionallyClosed) {
      return;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch((error) => {
        this.logger.error(
          {
            error,
          },
          'Failed to reconnect Codex WebSocket',
        );
        this.scheduleReconnect();
      });
    }, 3_000);
  }
}

export class CodexRpcEngine {
  private readonly codexEndpoint: CodexEndpoint;

  constructor(
    private readonly endpoint: () => string,
    private readonly dispatcher: EventDispatcher,
  ) {
    this.codexEndpoint = new CodexEndpoint(this.endpoint, this.onMessage);
  }

  onMessage(msg: string): void {}

  async connect(): Promise<void> {
    await this.codexEndpoint.connect();
  }

  async startThread(cwd: string): Promise<ThreadReference> {
    throw new Error('CodexRpcEngine.startThread is not implemented');
  }

  async resumeThread(threadId: string): Promise<ThreadReference> {
    throw new Error('CodexRpcEngine.resumeThread is not implemented');
  }

  async startTurn(
    threadId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference> {
    throw new Error('CodexRpcEngine.startTurn is not implemented');
  }

  async steerTurn(
    threadId: string,
    expectedTurnId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference> {
    throw new Error('CodexRpcEngine.steerTurn is not implemented');
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    throw new Error('CodexRpcEngine.interruptTurn is not implemented');
  }

  async readThread(threadId: string): Promise<unknown> {
    throw new Error('CodexRpcEngine.readThread is not implemented');
  }

  async respond(serverEpoch: string, requestId: RpcId, response: unknown): Promise<void> {
    throw new Error('CodexRpcEngine.respond is not implemented');
  }
}
