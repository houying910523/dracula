import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const schemaDir = mkdtempSync(join(tmpdir(), 'dracula-codex-schema-'));
try {
  execFileSync(
    'npx',
    [
      '--yes',
      '@openai/codex@0.172.0',
      'app-server',
      'generate-json-schema',
      '--experimental',
      '--out',
      schemaDir,
    ],
    { stdio: 'inherit' },
  );
  execFileSync(
    'npx',
    [
      '--yes',
      '@openai/codex@0.172.0',
      'app-server',
      'generate-ts',
      '--experimental',
      '--out',
      'src/codex/protocol',
      '--prettier',
      'node_modules/.bin/prettier',
    ],
    { stdio: 'inherit' },
  );
  copyFileSync(
    join(schemaDir, 'codex_app_server_protocol.schemas.json'),
    'src/codex/protocol/schema.json',
  );
} finally {
  rmSync(schemaDir, { recursive: true, force: true });
}
