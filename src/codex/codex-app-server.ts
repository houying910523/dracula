import type { Config } from '../config';
import type { EventDispatcher } from '../event-dispatcher';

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

  async endpoint(): Promise<string> {
    throw new Error('CodexAppServer.endpoint is not implemented');
  }
}
