import { CodexAppServer } from './codex/codex-app-server';
import { CodexRpcEngine } from './codex/codex-rpc-engine';
import type { Config } from './config';
import { EventDispatcher } from './event/event-dispatcher';

export class App {
  private readonly codexAppServer: CodexAppServer;
  private readonly codexRpcEngine: CodexRpcEngine;
  private readonly eventDispatcher: EventDispatcher;

  constructor(config: Config) {
    this.eventDispatcher = new EventDispatcher();
    this.codexAppServer = new CodexAppServer(config);
    this.codexRpcEngine = new CodexRpcEngine(
      () => this.codexAppServer.endpoint(),
      (event) => this.eventDispatcher.dispatch(event),
    );
  }

  async start(): Promise<void> {
    try {
      await this.codexAppServer.start();
      await this.codexRpcEngine.connect();
      await this.eventDispatcher.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      await this.codexRpcEngine.disconnect();
    } finally {
      await this.codexAppServer.stop();
    }
  }
}
