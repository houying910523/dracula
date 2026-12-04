import { pino } from 'pino';
import { z } from 'zod';
import {
  type CodexEndpoint,
  CodexGatewayError,
  CodexProtocolError,
  createCodexEndpoint,
} from './codex-endpoint';
import type {
  ThreadItemsListParams,
  ThreadListParams,
  ThreadReadParams,
  ThreadResumeParams,
  ThreadStartParams,
  ThreadTurnsListParams,
  TurnInterruptParams,
  TurnStartParams,
  TurnSteerParams,
  UserInput,
} from './protocol/v2';
import type {
  CodexEndpointConfig,
  CodexEvent,
  CodexMethod,
  RpcId,
  ThreadReference,
  TurnInput,
  TurnReference,
} from './types';
import {
  cursorSchema,
  idSchema,
  notificationSchema,
  parse,
  requestSchema,
  rpcMessageSchema,
  threadSchema,
  turnSchema,
} from './schema';
import { EventType } from '../event/types';

function textInput(input: readonly TurnInput[]): UserInput[] {
  const messages = parse(
    z
      .array(
        z.object({
          messageId: z.string().min(1),
          senderOpenId: z.string().min(1),
          text: z.string().min(1),
        }),
      )
      .min(1),
    input,
    'turn input',
  );
  return messages.map(({ messageId, senderOpenId, text }) => ({
    type: 'text',
    text: `[sender: ${senderOpenId}; message: ${messageId}]\n${text}`,
    text_elements: [],
  }));
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  timeout: NodeJS.Timeout;
};

export class CodexRpcEngine {
  private codexEndpoint?: CodexEndpoint;
  private serverEpoch?: string;
  private connecting?: Promise<void>;
  private disconnected = false;
  private initialized = false;
  private nextId = 1;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly pendingServerRequests = new Map<RpcId, 'pending' | 'responding'>();
  private readonly steeringThreads = new Set<string>();
  private readonly logger = pino({ level: 'info' });

  constructor(
    private readonly endpointConfig: () => CodexEndpointConfig,
    private readonly dispatch: (event: CodexEvent) => void,
  ) {}

  private endpoint(): CodexEndpoint {
    if (this.codexEndpoint) {
      return this.codexEndpoint;
    }
    const config = this.endpointConfig();
    this.serverEpoch = config.serverEpoch;
    const endpoint = createCodexEndpoint(config, {
      onOpen: () => this.initialize(endpoint),
      onFrame: (frame) => {
        if (this.codexEndpoint === endpoint) {
          this.handleMessage(frame);
        }
      },
      onClose: (error) => {
        if (this.codexEndpoint === endpoint) {
          this.onClose(error);
        }
      },
    });
    this.codexEndpoint = endpoint;
    return endpoint;
  }

  async connect(): Promise<void> {
    if (this.connecting) {
      return this.connecting;
    }
    this.disconnected = false;
    this.connecting = this.connectEndpoint().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connectEndpoint(): Promise<void> {
    if (this.codexEndpoint && this.endpointConfig().serverEpoch !== this.serverEpoch) {
      const previous = this.codexEndpoint;
      this.codexEndpoint = undefined;
      this.clearRequests(new CodexGatewayError('Codex server epoch changed'));
      await previous.disconnect();
      if (this.disconnected) {
        throw new CodexGatewayError('Codex connection closed');
      }
    }
    await this.endpoint().connect();
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.clearRequests(new CodexGatewayError('Codex connection closed'));
    await this.codexEndpoint?.disconnect();
    await this.connecting?.catch(() => {});
  }

  isConnected(): boolean {
    return this.initialized && (this.codexEndpoint?.isConnected() ?? false);
  }

  private async initialize(endpoint: CodexEndpoint): Promise<void> {
    this.initialized = false;
    try {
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
      await endpoint.sendFrame(JSON.stringify({ method: 'initialized' }));
      if (this.disconnected || this.codexEndpoint !== endpoint || !endpoint.isConnected()) {
        throw new CodexGatewayError('Codex connection closed');
      }
      this.initialized = true;
    } catch (error) {
      this.clearRequests(new CodexGatewayError('Codex initialization failed'));
      if (endpoint.isConnected()) {
        this.stopEndpoint(
          error instanceof Error
            ? error
            : new CodexProtocolError('Codex initialization failed', { cause: error }),
        );
      }
      throw error;
    }
  }

  private async requestForResponse<T>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    const endpoint = this.codexEndpoint;
    if (!endpoint?.isConnected() || this.disconnected) {
      throw new CodexGatewayError('Codex is not connected');
    }
    const id = this.nextId++;
    const frame = JSON.stringify({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new CodexProtocolError(`Codex request timed out: ${method}`));
      }, 30_000);
      this.pendingRequests.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        method,
        timeout,
      });
      endpoint.sendFrame(frame).catch((error: unknown) => {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(error);
      });
    });
  }

  private handleMessage(frame: string): void {
    let payload: z.infer<typeof rpcMessageSchema>;
    try {
      payload = parse(rpcMessageSchema, JSON.parse(frame), 'RPC frame');
    } catch (cause) {
      this.stopEndpoint(new CodexProtocolError('Invalid Codex RPC frame', { cause }));
      return;
    }
    if (payload.method === undefined) {
      this.handleClientResponse(payload);
    } else if (payload.id !== undefined) {
      this.handleServerRequest(payload.id, payload.method, payload.params);
    } else {
      this.handleNotification(payload.method, payload.params);
    }
  }

  private handleClientResponse(payload: z.infer<typeof rpcMessageSchema>): void {
    if (typeof payload.id !== 'number') {
      return;
    }
    const pending = this.pendingRequests.get(payload.id);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingRequests.delete(payload.id);
    if (payload.error !== undefined) {
      const error = payload.error;
      pending.reject(
        new CodexProtocolError(
          `Codex request failed: ${pending.method} (${error.code}): ${error.message}`,
          { cause: error },
        ),
      );
    } else {
      pending.resolve(payload.result);
    }
  }

  private stopEndpoint(error: Error): void {
    this.disconnected = true;
    void this.codexEndpoint?.disconnect().catch((cause: unknown) => {
      this.logger.error({ error: cause }, 'Failed to close Codex connection');
    });
    this.onClose(error);
  }

  private clearRequests(error: Error): void {
    this.initialized = false;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    this.pendingServerRequests.clear();
  }

  private ready() {
    const endpoint = this.codexEndpoint;
    const serverEpoch = this.serverEpoch;
    if (!endpoint || !this.isConnected() || !serverEpoch || this.disconnected) {
      throw new CodexGatewayError('Codex is not connected');
    }
    if (this.endpointConfig().serverEpoch !== serverEpoch) {
      throw new CodexGatewayError('Codex server epoch changed; connect again');
    }
    return { endpoint, serverEpoch };
  }

  private async call(method: CodexMethod, params: Record<string, unknown>, expectedEpoch?: string) {
    const { endpoint, serverEpoch } = this.ready();
    if (expectedEpoch !== undefined && serverEpoch !== expectedEpoch) {
      throw new CodexGatewayError('Codex server epoch changed');
    }
    const result = await this.requestForResponse(method, params);
    if (this.ready().endpoint !== endpoint) {
      throw new CodexGatewayError('Codex server epoch changed');
    }
    return { result, serverEpoch };
  }

  private handleServerRequest(requestId: RpcId, methodName: string, params: unknown): void {
    const endpoint = this.codexEndpoint;
    const serverEpoch = this.serverEpoch;
    if (!endpoint || !serverEpoch || this.disconnected) {
      return;
    }
    const method = requestSchema.safeParse(methodName);
    if (!method.success) {
      this.logger.warn({ method: methodName, serverEpoch }, 'Unsupported Codex server request');
      void endpoint
        .sendFrame(
          JSON.stringify({
            id: requestId,
            error: { code: -32601, message: `Unsupported server request: ${methodName}` },
          }),
        )
        .catch((error: unknown) =>
          this.logger.error({ error, serverEpoch }, 'Codex response failed'),
        );
      return;
    }
    if (this.pendingServerRequests.has(requestId)) {
      return;
    }
    this.pendingServerRequests.set(requestId, 'pending');
    this.dispatch({
      eventType: EventType['codex.request'],
      payload: {
        serverEpoch,
        rpcId: requestId,
        method: method.data,
        params,
      },
    });
  }

  private handleNotification(methodName: string, params: unknown): void {
    const serverEpoch = this.serverEpoch;
    if (!this.codexEndpoint || !serverEpoch || this.disconnected) {
      return;
    }
    const method = notificationSchema.safeParse(methodName);
    if (!method.success) {
      if (
        !methodName.includes('reasoning') &&
        !methodName.endsWith('delta') &&
        !methodName.endsWith('Delta')
      ) {
        this.logger.debug({ method: methodName, serverEpoch }, 'Ignoring Codex notification');
      }
      return;
    }
    if (method.data === 'serverRequest/resolved') {
      const resolved = z.object({ requestId: idSchema }).safeParse(params);
      if (!resolved.success) {
        this.stopEndpoint(
          new CodexProtocolError('Invalid Codex payload: serverRequest/resolved', {
            cause: resolved.error,
          }),
        );
        return;
      }
      this.pendingServerRequests.delete(resolved.data.requestId);
    }
    this.dispatch({
      eventType: EventType['codex.notification'],
      payload: {
        serverEpoch,
        method: method.data,
        params,
      },
    });
  }

  onClose(error: Error): void {
    this.clearRequests(error);
    if (this.serverEpoch) {
      this.logger.warn(
        { serverEpoch: this.serverEpoch, reason: error.message },
        'Codex connection closed',
      );
      this.dispatch({
        eventType: EventType['appServer.unavailable'],
        payload: {
          serverEpoch: this.serverEpoch,
          reason: error.message,
        },
      });
    }
  }

  async listThread(): Promise<ThreadReference[]> {
    const { serverEpoch } = this.ready();
    const threads = await this.readPages(
      'thread/list',
      {} satisfies ThreadListParams,
      threadSchema,
      serverEpoch,
    );
    return threads.map((thread) => ({
      serverEpoch,
      threadId: thread.id,
      cwd: thread.cwd,
      name: thread.name ?? null,
    }));
  }

  async startThread(cwd: string): Promise<ThreadReference> {
    parse(z.string().min(1), cwd, 'thread/start cwd');
    const { result, serverEpoch } = await this.call('thread/start', {
      cwd,
      ephemeral: false,
    } satisfies ThreadStartParams);
    const { thread } = parse(z.object({ thread: threadSchema }), result, 'thread/start');
    if (thread.cwd !== cwd) {
      throw new CodexProtocolError('thread/start returned a different cwd');
    }
    return { serverEpoch, threadId: thread.id, cwd: thread.cwd, name: thread.name ?? null };
  }

  async resumeThread(threadId: string): Promise<ThreadReference> {
    const { result, serverEpoch } = await this.call('thread/resume', {
      threadId,
    } satisfies ThreadResumeParams);
    const { thread } = parse(z.object({ thread: threadSchema }), result, 'thread/resume');
    if (thread.id !== threadId) {
      throw new CodexProtocolError('thread/resume returned a different thread');
    }
    return { serverEpoch, threadId: thread.id, cwd: thread.cwd, name: thread.name ?? null };
  }

  async startTurn(
    threadId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference> {
    parse(z.string().min(1), operationId, 'turn/start operationId');
    const { result, serverEpoch } = await this.call('turn/start', {
      threadId,
      input: textInput(input),
      clientUserMessageId: operationId,
    } satisfies TurnStartParams);
    const { turn } = parse(
      z.object({ turn: z.object({ id: z.string().min(1) }) }),
      result,
      'turn/start',
    );
    return { serverEpoch, threadId, turnId: turn.id };
  }

  async steerTurn(
    threadId: string,
    expectedTurnId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference> {
    if (this.steeringThreads.has(threadId)) {
      throw new CodexGatewayError('A turn/steer request is already pending for this thread');
    }
    parse(z.string().min(1), operationId, 'turn/steer operationId');
    this.steeringThreads.add(threadId);
    try {
      const { result, serverEpoch } = await this.call('turn/steer', {
        threadId,
        expectedTurnId,
        input: textInput(input),
        clientUserMessageId: operationId,
      } satisfies TurnSteerParams);
      const { turnId } = parse(z.object({ turnId: z.string().min(1) }), result, 'turn/steer');
      if (turnId !== expectedTurnId) {
        throw new CodexProtocolError('turn/steer returned a different turn');
      }
      return { serverEpoch, threadId, turnId };
    } finally {
      this.steeringThreads.delete(threadId);
    }
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.call('turn/interrupt', { threadId, turnId } satisfies TurnInterruptParams);
  }

  async readThread(threadId: string): Promise<unknown> {
    const { result, serverEpoch } = await this.call('thread/read', {
      threadId,
      includeTurns: true,
    } satisfies ThreadReadParams);
    const response = parse(
      z.looseObject({
        thread: threadSchema.extend({
          turns: z.array(turnSchema),
          historyMode: z.enum(['legacy', 'paginated']),
        }),
      }),
      result,
      'thread/read',
    );
    if (response.thread.id !== threadId) {
      throw new CodexProtocolError('thread/read returned a different thread');
    }
    if (response.thread.historyMode === 'paginated') {
      response.thread.turns = await this.readPages(
        'thread/turns/list',
        {
          threadId,
          sortDirection: 'asc',
          itemsView: 'full',
        } satisfies ThreadTurnsListParams,
        turnSchema,
        serverEpoch,
      );
    }
    for (const turn of response.thread.turns) {
      if (turn.itemsView === 'full') {
        continue;
      }
      const entries = await this.readPages(
        'thread/items/list',
        {
          threadId,
          turnId: turn.id,
          sortDirection: 'asc',
        } satisfies ThreadItemsListParams,
        z.object({ turnId: z.literal(turn.id), item: z.unknown() }),
        serverEpoch,
      );
      turn.items = entries.map((entry) => entry.item);
      turn.itemsView = 'full';
    }
    return response;
  }

  private async readPages<T>(
    method: 'thread/list' | 'thread/turns/list' | 'thread/items/list',
    params: Record<string, unknown>,
    schema: z.ZodType<T>,
    serverEpoch: string,
  ): Promise<T[]> {
    const values: T[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const { result } = await this.call(method, { ...params, cursor }, serverEpoch);
      const page = parse(
        z.object({ data: z.array(schema), nextCursor: cursorSchema }),
        result,
        method,
      );
      values.push(...page.data);
      cursor = page.nextCursor;
      if (cursor !== null && cursors.has(cursor)) {
        throw new CodexProtocolError(`Repeated ${method} cursor`);
      }
      if (cursor !== null) {
        cursors.add(cursor);
      }
    } while (cursor !== null);
    return values;
  }

  async respond(serverEpoch: string, requestId: RpcId, response: unknown): Promise<void> {
    const current = this.ready();
    if (serverEpoch !== current.serverEpoch) {
      throw new CodexGatewayError('Cannot respond to an old Codex server epoch');
    }
    if (this.pendingServerRequests.get(requestId) !== 'pending') {
      throw new CodexProtocolError('Codex server request is not pending');
    }
    if (response === undefined) {
      throw new CodexProtocolError('Codex server response must have a result');
    }
    // Consume before writing: a failed write may already have reached Codex and must not be replayed.
    this.pendingServerRequests.set(requestId, 'responding');
    await current.endpoint.sendFrame(JSON.stringify({ id: requestId, result: response }));
  }
}
