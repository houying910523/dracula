import type { Config } from '../config';
import type { CodexEndpointConfig } from './types';

export class CodexAppServer {
  constructor(private readonly config: Config) {}

  async start(): Promise<void> {
    throw new Error('CodexAppServer.start is not implemented');
  }

  async stop(): Promise<void> {
    throw new Error('CodexAppServer.stop is not implemented');
  }

  endpoint(): CodexEndpointConfig {
    throw new Error('CodexAppServer.endpoint is not implemented');
  }
}
