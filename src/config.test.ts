import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from './config';

const ENV_KEYS = [
  'DRACULA_CONFIG',
  'DRACULA_DB',
  'LARK_APP_ID',
  'LARK_APP_SECRET',
  'CODEX_BIN',
] as const;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dracula-config-'));
  const workspace = join(dir, 'workspace');
  const project = join(dir, 'project');
  const configPath = join(dir, 'config.json');
  await mkdir(workspace);
  await mkdir(project);
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return { dir, workspace, project, configPath };
}

function env(t: TestContext, values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  Object.assign(process.env, values);
}

void test('loadConfig merges json and env and normalizes directories', async (t) => {
  const files = await fixture(t);
  await writeFile(
    files.configPath,
    JSON.stringify({
      defaultWorkspace: files.workspace,
      projects: [
        {
          name: 'dracula',
          workspace: files.project,
        },
      ],
      databasePath: '.data/dracula.sqlite',
    }),
  );
  env(t, {
    DRACULA_CONFIG: files.configPath,
    LARK_APP_ID: 'app-id',
    LARK_APP_SECRET: 'app-secret',
  });

  assert.deepEqual(await loadConfig(), {
    defaultWorkspace: await realpath(files.workspace),
    projects: [{ name: 'dracula', workspace: await realpath(files.project) }],
    databasePath: '.data/dracula.sqlite',
    larkAppId: 'app-id',
    larkAppSecret: 'app-secret',
    larkHost: 'https://fsopen.bytedance.net',
    codexBin: 'codex',
    codexTransport: undefined,
  });
});

void test('loadConfig accepts optional codex settings', async (t) => {
  const files = await fixture(t);
  await writeFile(
    files.configPath,
    JSON.stringify({
      defaultWorkspace: files.workspace,
      projects: [],
      codexTransport: 'websocket',
    }),
  );
  env(t, {
    DRACULA_CONFIG: files.configPath,
    DRACULA_DB: `${files.dir}/dracula.sqlite`,
    LARK_APP_ID: 'app-id',
    LARK_APP_SECRET: 'app-secret',
    CODEX_BIN: '/opt/codex',
  });

  const config = await loadConfig();
  assert.equal(config.databasePath, `${files.dir}/dracula.sqlite`);
  assert.equal(config.codexBin, '/opt/codex');
  assert.equal(config.codexTransport, 'websocket');
  assert.deepEqual(config.projects, []);
});

void test('loadConfig prefers json databasePath over environment', async (t) => {
  const files = await fixture(t);
  const jsonPath = `${files.dir}/from-config.sqlite`;
  const envPath = `${files.dir}/from-env.sqlite`;
  await writeFile(
    files.configPath,
    JSON.stringify({
      defaultWorkspace: files.workspace,
      projects: [],
      databasePath: jsonPath,
    }),
  );
  env(t, {
    DRACULA_CONFIG: files.configPath,
    DRACULA_DB: envPath,
    LARK_APP_ID: 'app-id',
    LARK_APP_SECRET: 'app-secret',
  });

  assert.equal((await loadConfig()).databasePath, jsonPath);
});

void test('loadConfig requires lark credentials from env', async (t) => {
  const files = await fixture(t);
  await writeFile(
    files.configPath,
    JSON.stringify({ defaultWorkspace: files.workspace, projects: [] }),
  );
  env(t, { DRACULA_CONFIG: files.configPath, LARK_APP_SECRET: 'app-secret' });

  await assert.rejects(loadConfig(), /LARK_APP_ID is required/);
});

void test('loadConfig rejects invalid json config', async (t) => {
  const files = await fixture(t);
  await writeFile(
    files.configPath,
    JSON.stringify({
      defaultWorkspace: files.workspace,
      projects: [],
      codexTransport: 'tcp',
    }),
  );
  env(t, {
    DRACULA_CONFIG: files.configPath,
    LARK_APP_ID: 'app-id',
    LARK_APP_SECRET: 'app-secret',
  });

  await assert.rejects(loadConfig(), /codexTransport/);
});

void test('loadConfig rejects paths that are not directories', async (t) => {
  const files = await fixture(t);
  const filePath = join(files.dir, 'not-a-dir');
  await writeFile(filePath, 'x');
  await writeFile(
    files.configPath,
    JSON.stringify({
      defaultWorkspace: filePath,
      projects: [],
    }),
  );
  env(t, {
    DRACULA_CONFIG: files.configPath,
    LARK_APP_ID: 'app-id',
    LARK_APP_SECRET: 'app-secret',
  });

  await assert.rejects(loadConfig(), /defaultWorkspace must be a directory/);
});

void test('loadConfig reports the project key for missing project directories', async (t) => {
  const files = await fixture(t);
  await writeFile(
    files.configPath,
    JSON.stringify({
      defaultWorkspace: files.workspace,
      projects: [{ name: 'missing', workspace: join(files.dir, 'missing') }],
    }),
  );
  env(t, {
    DRACULA_CONFIG: files.configPath,
    LARK_APP_ID: 'app-id',
    LARK_APP_SECRET: 'app-secret',
  });

  await assert.rejects(loadConfig(), /projects\.missing\.workspace must be an existing directory/);
});
