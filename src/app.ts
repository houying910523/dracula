import { CodexAppServer } from './codex/codex-app-server';
import { CodexRpcEngine } from './codex/codex-rpc-engine';
import type { Config } from './config';

export class App {
  private readonly codexAppServer: CodexAppServer;
  private readonly codexRpcEngine: CodexRpcEngine;

  constructor(config: Config) {
    this.codexAppServer = new CodexAppServer(config);
    this.codexRpcEngine = new CodexRpcEngine(() => this.codexAppServer.endpoint());
  }

  async start(): Promise<void> {
    try {
      await this.codexAppServer.start();
      await this.codexRpcEngine.connect();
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
