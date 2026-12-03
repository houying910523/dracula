import type { XEvent } from '../event/types';

export type EndpointCallback = {
  onOpen?(): Promise<void>;
  onFrame(frame: string): void;
  onClose(error: Error): void;
};

export type CodexStdioEndpointConfig = {
  kind: 'stdio';
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  serverEpoch: string;
};

export type CodexWebsocketEndpointConfig = {
  kind: 'websocket';
  url: string;
  serverEpoch: string;
};

export type CodexEndpointConfig = CodexStdioEndpointConfig | CodexWebsocketEndpointConfig;

export type RpcId = string | number;

// 以下是项目侧关联信息，不是 Codex wire schema。
export type ThreadReference = {
  serverEpoch: string;
  threadId: string;
  name: string | null;
  cwd: string;
};

export type TurnReference = {
  serverEpoch: string;
  threadId: string;
  turnId: string;
};

export type TurnInput = {
  messageId: string;
  senderOpenId: string;
  text: string;
};

export type CodexMethod =
  | 'thread/list'
  | 'thread/start'
  | 'thread/resume'
  | 'thread/read'
  | 'thread/turns/list'
  | 'thread/items/list'
  | 'turn/start'
  | 'turn/steer'
  | 'turn/interrupt';

export type CodexEvent = XEvent;
