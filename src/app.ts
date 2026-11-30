import { CodexAppServer } from './codex/codex-app-server';
import { CodexRpcEngine } from './codex/codex-rpc-engine';
import type { Config } from './config';

export class App {
  constructor(private readonly config: Config) {}

  async start(): Promise<void> {
    const codexAppServer = new CodexAppServer(this.config);
    const codexRpcEngine = new CodexRpcEngine(codexAppServer.endpoint);

    await codexAppServer.start();
    await codexRpcEngine.connect();
  }

  async stop(): Promise<void> {}
}
