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

const methodSchema = z.enum([
  'thread/list',
  'thread/start',
  'thread/resume',
  'thread/read',
  'thread/turns/list',
  'thread/items/list',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
]);
const notificationSchema = z.enum([
  'turn/started',
  'turn/plan/updated',
  'item/started',
  'item/completed',
  'turn/completed',
  'serverRequest/resolved',
  'thread/status/changed',
  'error',
]);
const requestSchema = z.enum([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
]);
const idSchema = z.union([z.string(), z.number().int()]);
const threadSchema = z.looseObject({ id: z.string().min(1), cwd: z.string().min(1) });
const turnSchema = z.looseObject({
  id: z.string().min(1),
  items: z.array(z.unknown()),
  itemsView: z.enum(['notLoaded', 'summary', 'full']),
});
const cursorSchema = z.string().nullable();

function parse<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CodexProtocolError(`Invalid Codex payload: ${method}`);
  return result.data;
}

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

export class CodexRpcEngine {
  private codexEndpoint?: CodexEndpoint;
  private serverEpoch?: string;
  private connecting?: Promise<void>;
  private disconnected = false;
  private readonly pendingServerRequests = new Map<RpcId, 'pending' | 'responding'>();
  private readonly steeringThreads = new Set<string>();
  private readonly logger = pino({ level: 'info' });

  constructor(
    private readonly endpointConfig: () => CodexEndpointConfig,
    private readonly dispatch?: (event: CodexEvent) => void,
  ) {}

  private endpoint(): CodexEndpoint {
    if (this.codexEndpoint) return this.codexEndpoint;
    const config = this.endpointConfig();
    this.serverEpoch = config.serverEpoch;
    const endpoint = createCodexEndpoint(config, {
      onFrame: (frame) => {
        if (this.codexEndpoint === endpoint) this.onMessage(frame);
      },
      onClose: (error) => {
        if (this.codexEndpoint === endpoint) this.onClose(error);
      },
      onResponse: (rpcId, method, outcome) => {
        const parsed = methodSchema.safeParse(method);
        if (this.codexEndpoint === endpoint && parsed.success) {
          this.dispatch?.({
            type: 'codex.rpc.completed',
            serverEpoch: config.serverEpoch,
            rpcId,
            method: parsed.data,
            outcome,
          });
        }
      },
      onTimeout: (rpcId, method) => {
        const parsed = methodSchema.safeParse(method);
        if (this.codexEndpoint === endpoint && parsed.success) {
          this.dispatch?.({
            type: 'codex.rpc.timeout',
            serverEpoch: config.serverEpoch,
            rpcId,
            method: parsed.data,
          });
        }
      },
    });
    this.codexEndpoint = endpoint;
    return endpoint;
  }

  async connect(): Promise<void> {
    if (this.connecting) return this.connecting;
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
      this.pendingServerRequests.clear();
      await previous.disconnect();
      if (this.disconnected) throw new CodexGatewayError('Codex connection closed');
    }
    await this.endpoint().connect();
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.pendingServerRequests.clear();
    await this.codexEndpoint?.disconnect();
    await this.connecting?.catch(() => {});
  }

  isConnected(): boolean {
    return this.codexEndpoint?.isConnected() ?? false;
  }

  async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.disconnected) throw new CodexGatewayError('Codex is not connected');
    return this.endpoint().request<T>(method, params);
  }

  private ready() {
    const endpoint = this.codexEndpoint;
    const serverEpoch = this.serverEpoch;
    if (!endpoint?.isConnected() || !serverEpoch || this.disconnected) {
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
    const result = await endpoint.request(method, params);
    if (this.ready().endpoint !== endpoint)
      throw new CodexGatewayError('Codex server epoch changed');
    return { result, serverEpoch };
  }

  onMessage(frame: string): void {
    const endpoint = this.codexEndpoint;
    const serverEpoch = this.serverEpoch;
    if (!endpoint || !serverEpoch || this.disconnected) return;
    const payload = parse(
      z.object({
        id: idSchema.optional(),
        method: z.string(),
        params: z.unknown(),
      }),
      JSON.parse(frame),
      'event',
    );
    if (payload.id !== undefined) {
      const method = requestSchema.safeParse(payload.method);
      if (!method.success || !this.dispatch) {
        this.logger.warn(
          { method: payload.method, serverEpoch },
          'Unsupported Codex server request',
        );
        void endpoint
          .respondError(payload.id, {
            code: -32601,
            message: `Unsupported server request: ${payload.method}`,
          })
          .catch((error: unknown) =>
            this.logger.error({ error, serverEpoch }, 'Codex response failed'),
          );
        return;
      }
      if (this.pendingServerRequests.has(payload.id)) return;
      this.pendingServerRequests.set(payload.id, 'pending');
      this.dispatch({
        type: 'codex.request',
        serverEpoch,
        rpcId: payload.id,
        method: method.data,
        params: payload.params,
      });
      return;
    }
    const method = notificationSchema.safeParse(payload.method);
    if (!method.success) {
      if (
        !payload.method.includes('reasoning') &&
        !payload.method.endsWith('delta') &&
        !payload.method.endsWith('Delta')
      ) {
        this.logger.debug({ method: payload.method, serverEpoch }, 'Ignoring Codex notification');
      }
      return;
    }
    if (method.data === 'serverRequest/resolved') {
      const params = parse(z.object({ requestId: idSchema }), payload.params, method.data);
      this.pendingServerRequests.delete(params.requestId);
    }
    this.dispatch?.({
      type: 'codex.notification',
      serverEpoch,
      method: method.data,
      params: payload.params,
    });
  }

  onClose(error: Error): void {
    this.pendingServerRequests.clear();
    if (this.serverEpoch) {
      this.logger.warn(
        { serverEpoch: this.serverEpoch, reason: error.message },
        'Codex connection closed',
      );
      this.dispatch?.({
        type: 'appServer.unavailable',
        serverEpoch: this.serverEpoch,
        reason: error.message,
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
    return threads.map((thread) => ({ serverEpoch, threadId: thread.id, cwd: thread.cwd }));
  }

  async startThread(cwd: string): Promise<ThreadReference> {
    parse(z.string().min(1), cwd, 'thread/start cwd');
    const { result, serverEpoch } = await this.call('thread/start', {
      cwd,
      ephemeral: false,
    } satisfies ThreadStartParams);
    const { thread } = parse(z.object({ thread: threadSchema }), result, 'thread/start');
    if (thread.cwd !== cwd) throw new CodexProtocolError('thread/start returned a different cwd');
    return { serverEpoch, threadId: thread.id, cwd: thread.cwd };
  }

  async resumeThread(threadId: string): Promise<ThreadReference> {
    const { result, serverEpoch } = await this.call('thread/resume', {
      threadId,
    } satisfies ThreadResumeParams);
    const { thread } = parse(z.object({ thread: threadSchema }), result, 'thread/resume');
    if (thread.id !== threadId)
      throw new CodexProtocolError('thread/resume returned a different thread');
    return { serverEpoch, threadId: thread.id, cwd: thread.cwd };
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
    if (this.steeringThreads.has(threadId))
      throw new CodexGatewayError('A turn/steer request is already pending for this thread');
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
      if (turnId !== expectedTurnId)
        throw new CodexProtocolError('turn/steer returned a different turn');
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
    if (response.thread.id !== threadId)
      throw new CodexProtocolError('thread/read returned a different thread');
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
      if (turn.itemsView === 'full') continue;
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
      if (cursor !== null && cursors.has(cursor))
        throw new CodexProtocolError(`Repeated ${method} cursor`);
      if (cursor !== null) cursors.add(cursor);
    } while (cursor !== null);
    return values;
  }

  async respond(serverEpoch: string, requestId: RpcId, response: unknown): Promise<void> {
    const current = this.ready();
    if (serverEpoch !== current.serverEpoch)
      throw new CodexGatewayError('Cannot respond to an old Codex server epoch');
    if (this.pendingServerRequests.get(requestId) !== 'pending')
      throw new CodexProtocolError('Codex server request is not pending');
    if (response === undefined)
      throw new CodexProtocolError('Codex server response must have a result');
    // Consume before writing: a failed write may already have reached Codex and must not be replayed.
    this.pendingServerRequests.set(requestId, 'responding');
    await current.endpoint.respond(requestId, response);
  }
}
