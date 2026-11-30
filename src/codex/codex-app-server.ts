import type { Config } from '../config';
import type { EventDispatcher } from '../event-dispatcher';
import type { RpcId, ThreadReference, TurnInput, TurnReference } from './types';

export class CodexAppServer {
  constructor(
    private readonly config: Config,
    private readonly dispatcher: EventDispatcher,
  ) {}

  async start(): Promise<void> {
    throw new Error('CodexAppServer.start is not implemented');
  }

  async stop(): Promise<void> {
    throw new Error('CodexAppServer.stop is not implemented');
  }

  async startThread(cwd: string): Promise<ThreadReference> {
    throw new Error('CodexAppServer.startThread is not implemented');
  }

  async resumeThread(threadId: string): Promise<ThreadReference> {
    throw new Error('CodexAppServer.resumeThread is not implemented');
  }

  async startTurn(
    threadId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference> {
    throw new Error('CodexAppServer.startTurn is not implemented');
  }

  async steerTurn(
    threadId: string,
    expectedTurnId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference> {
    throw new Error('CodexAppServer.steerTurn is not implemented');
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    throw new Error('CodexAppServer.interruptTurn is not implemented');
  }

  async readThread(threadId: string): Promise<unknown> {
    throw new Error('CodexAppServer.readThread is not implemented');
  }

  async respond(serverEpoch: string, requestId: RpcId, response: unknown): Promise<void> {
    throw new Error('CodexAppServer.respond is not implemented');
  }
}
