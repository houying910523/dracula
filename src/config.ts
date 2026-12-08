import { readFile, realpath, stat } from 'node:fs/promises';
import { z } from 'zod';

export type Project = {
  name: string;
  workspace: string;
};

export type Config = {
  defaultWorkspace: string;
  projects: Project[];
  databasePath: string;
  larkAppId: string;
  larkAppSecret: string;
  larkHost?: string;
  codexBin: string;
  codexTransport?: 'stdio' | 'websocket';
};

const projectSchema = z.object({
  name: z.string().min(1),
  workspace: z.string().min(1),
});

const configJsonSchema = z.object({
  defaultWorkspace: z.string().min(1),
  projects: z.array(projectSchema),
  databasePath: z.string().min(1).optional(),
  larkHost: z.string().optional(),
  codexTransport: z.enum(['stdio', 'websocket']).optional(),
});

// 合并 JSON 与环境变量，校验配置并将目录规范化为 realpath。
export async function loadConfig(): Promise<Config> {
  const configPath = process.env.DRACULA_CONFIG ?? 'config.json';
  const json = configJsonSchema.parse(JSON.parse(await readFile(configPath, 'utf8')));
  const larkAppId = requiredEnv('LARK_APP_ID');
  const larkAppSecret = requiredEnv('LARK_APP_SECRET');

  return {
    defaultWorkspace: await realDirectory(json.defaultWorkspace, 'defaultWorkspace'),
    projects: await realProjects(json.projects),
    databasePath:
      json.databasePath ?? process.env.DRACULA_DB ?? `${process.env.HOME}/.dracula/dracula.db`,
    larkAppId,
    larkAppSecret,
    larkHost: json.larkHost ?? 'https://fsopen.bytedance.net',
    codexBin: process.env.CODEX_BIN || 'codex',
    codexTransport: json.codexTransport,
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function realProjects(projects: Project[]): Promise<Project[]> {
  return Promise.all(
    projects.map(async (project) => ({
      name: project.name,
      workspace: await realDirectory(project.workspace, `projects.${project.name}.workspace`),
    })),
  );
}

async function realDirectory(path: string, label: string): Promise<string> {
  try {
    const resolved = await realpath(path);
    if (!(await stat(resolved)).isDirectory()) {
      throw new Error(`${label} must be a directory: ${path}`);
    }
    return resolved;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${label} must be`)) {
      throw error;
    }
    throw new Error(`${label} must be an existing directory: ${path}`, { cause: error });
  }
}
