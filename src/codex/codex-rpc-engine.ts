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
  id: number;
  params: Record<string, unknown>;
  method?: string;
};
export class CodexProtocolError extends Error {}
export class CodexGatewayError extends Error {}

class CodexEndpoint {
  private ws?: WebSocket;
  private nextId = 1;
  private connected = false;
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

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    this.intentionallyClosed = false;
    this.ws = await this.openSocket();

    await this.send('initialize', {
      clientInfo: {
        name: 'codex_vscode',
        title: 'Codex VS Code Extension',
        version: '0.1.0',
      },
    });

    this.connected = true;
    this.onMessage(
      JSON.stringify({
        source: 'codex-gateway',
        method: 'initialized',
      }),
    );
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
    this.ws = undefined;

    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  }

  async send<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    responseId?: number,
  ): Promise<T> {
    await this.connect();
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

  async sendRequest(id: number, method: string, params: Record<string, unknown>): Promise<unknown> {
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
      this.ws?.send(payload, (error?: Error) => {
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
    console.log(payload);
    const pending = this.pendingRequests.get(id);
    if (pending) {
      pending.resolve(payload.result);
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(id);
    } else {
      this.onMessage(message);
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  private openSocket(): Promise<WebSocket> {
    return new Promise<WebSocket>((resolve) => {
      const endpoint = this.endpoint();
      this.logger.info({ wsUrl: endpoint }, 'Connecting to Codex WebSocket');

      const ws = new WebSocket(endpoint, { handshakeTimeout: 10_000 });

      ws.on('open', () => {
        this.logger.info('Connected to Codex WebSocket');
        this.connected = true;
        resolve(ws);
      });

      ws.on('message', (payload) => {
        this.handleMessage(this.toMessageString(payload));
      });

      ws.on('error', (error) => {
        this.logger.error(
          {
            error,
          },
          'Codex WebSocket error',
        );
      });

      ws.on('close', () => {
        this.connected = false;
        this.logger.warn('Codex WebSocket closed');
        if (!this.intentionallyClosed) {
          this.scheduleReconnect();
        }
      });
      return ws;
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
