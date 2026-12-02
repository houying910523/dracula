import { type CodexEndpoint, createCodexEndpoint } from './codex-endpoint';
import type {
  CodexEndpointConfig,
  RpcId,
  ThreadReference,
  TurnInput,
  TurnReference,
} from './types';

export class CodexRpcEngine {
  private codexEndpoint: CodexEndpoint;
  constructor(endpointConfig: () => CodexEndpointConfig) {
    this.codexEndpoint = createCodexEndpoint(endpointConfig(), {
      onFrame: this.onMessage,
      onClose: (error: Error) => {
        // TODO:
      },
    });
  }

  async connect(): Promise<void> {
    await this.codexEndpoint.connect();
  }

  onMessage(msg: string): void {}

  async listThread(): Promise<ThreadReference[]> {
    // this.codexEndpoint.sendFrame()
    throw new Error('CodexRpcEngine.listThread is not implemented');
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
