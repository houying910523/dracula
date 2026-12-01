export type Config = {
  ownerOpenId: string;
  botOpenId: string;
  defaultWorkspace: string;
  projects: Record<string, string>;
  larkAppId: string;
  larkAppSecret: string;
  codexBin: string;
  codexTransport?: 'stdio' | 'websocket';
};

export type Project = {
  name: string;
  cwd: string;
};

// 合并 JSON 与环境变量，校验配置并将目录规范化为 realpath。
export async function loadConfig(): Promise<Config> {
  throw new Error('loadConfig is not implemented');
}
