export type EndpointCallback = {
  onFrame(frame: string): void;
  onClose(error: Error): void;
  onResponse?(rpcId: RpcId, method: string, outcome: RpcOutcome): void;
  onTimeout?(rpcId: RpcId, method: string): void;
};

export type RpcOutcome =
  { ok: true; result: unknown } | { ok: false; error: { code: number; message: string } };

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
export type AppServerState = 'stopped' | 'starting' | 'ready' | 'stopping' | 'backoff';

// 以下是项目侧关联信息，不是 Codex wire schema。
export type ThreadReference = {
  serverEpoch: string;
  threadId: string;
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

// 事件保留原始协议载荷，由消费方按具体业务语义收窄。
export type CodexEventMap = {
  'appServer.ready': { serverEpoch: string };
  'appServer.unavailable': { serverEpoch: string; reason: string };
  'appServer.exited': { serverEpoch: string; exitCode: number | null; signal: string | null };
  'codex.notification': {
    serverEpoch: string;
    method:
      | 'turn/started'
      | 'turn/plan/updated'
      | 'item/started'
      | 'item/completed'
      | 'turn/completed'
      | 'serverRequest/resolved'
      | 'thread/status/changed'
      | 'error';
    params: unknown;
  };
  'codex.request': {
    serverEpoch: string;
    rpcId: RpcId;
    method:
      | 'item/commandExecution/requestApproval'
      | 'item/fileChange/requestApproval'
      | 'item/permissions/requestApproval'
      | 'item/tool/requestUserInput'
      | 'mcpServer/elicitation/request';
    params: unknown;
  };
  'codex.rpc.completed': {
    serverEpoch: string;
    rpcId: RpcId;
    method: CodexMethod;
    outcome: RpcOutcome;
  };
  'codex.rpc.timeout': { serverEpoch: string; rpcId: RpcId; method: CodexMethod };
};

export type CodexEvent = {
  [K in keyof CodexEventMap]: { type: K } & CodexEventMap[K];
}[keyof CodexEventMap];
