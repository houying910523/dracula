import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CodexAppServer } from './codex/codex-app-server';
import { CodexRpcEngine } from './codex/codex-rpc-engine';
import type { Config } from './config';
import { EventDispatcher } from './event/event-dispatcher';
import { LarkTransport } from './lark/lark';
import * as larkCardRenderer from './lark/lark-card-renderer';
import { Store } from './store/store';
import { EventType } from './event/types';
import { pino } from 'pino';

export class App {
  private readonly codexAppServer: CodexAppServer;
  private readonly codexRpcEngine: CodexRpcEngine;
  private readonly eventDispatcher: EventDispatcher;
  private readonly database: DatabaseSync;
  private readonly larkTransport: LarkTransport;

  constructor(config: Config) {
    const logger = pino({ level: 'info' });
    this.eventDispatcher = new EventDispatcher();

    mkdirSync(dirname(config.databasePath), { recursive: true });
    this.database = new DatabaseSync(config.databasePath);
    const store = new Store(this.database, randomUUID());
    this.codexAppServer = new CodexAppServer(config);
    this.codexRpcEngine = new CodexRpcEngine(
      () => this.codexAppServer.endpoint(),
      (event) => this.eventDispatcher.dispatch(event),
    );
    this.larkTransport = new LarkTransport(config, store, this.eventDispatcher, larkCardRenderer);

    this.eventDispatcher.handle(EventType['lark.input.received'], (event) => logger.info(event));
  }

  async start(): Promise<void> {
    try {
      await this.eventDispatcher.start();
      await this.codexAppServer.start();
      await this.codexRpcEngine.connect();
      await this.larkTransport.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      await this.larkTransport.stop();
      await this.eventDispatcher.stop();
      await this.codexRpcEngine.disconnect();
    } finally {
      try {
        await this.codexAppServer.stop();
      } finally {
        this.database.close();
      }
    }
  }
}
