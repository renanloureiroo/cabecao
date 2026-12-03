// `scripts/build-plugin.mjs` numa cópia temporária com a mesma estrutura do repositório (`CABECAO_PLUGIN_REPO`): um
// arquivo que saiu da fonte do plugin (`integrations/claude-code-source/`) sai do plugin no build, e o `--check` acusa
// o arquivo a mais. Nada do repositório de verdade é tocado.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../../scripts/build-plugin.mjs', import.meta.url));

let repo: string;

async function put(rel: string, content: string): Promise<void> {
  const path = join(repo, ...rel.split('/'));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

function build(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CABECAO_PLUGIN_REPO: repo },
    timeout: 60_000,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const manifest = (version: string) => `{\n  "name": "cabecao",\n  "version": "${version}",\n  "x": 1\n}\n`;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'cabecao-build-plugin-'));
  await put('packages/cli/package.json', JSON.stringify({ name: 'cabecao', version: '9.9.9' }));
  await put('packages/cli/dist/cabecao.mjs', '// bundle\n');
  await put('integrations/skills/uma/SKILL.md', '# uma\n');
  await put('integrations/claude-code-source/.claude-plugin/plugin.json', manifest('0.0.0'));
  await put('integrations/claude-code-source/hooks/hooks.json', '{}\n');
  await put('integrations/claude-code-source/hooks/extra.sh', 'echo\n');
  await put('integrations/claude-code-source/README.md', '# plugin\n');
  await put('integrations/claude-code/.claude-plugin/plugin.json', manifest('0.0.0'));
  await put('integrations/claude-code/.mcp.json', '{}\n');
  await put('integrations/mcpb/manifest.json', manifest('0.0.0'));
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('build-plugin', () => {
  it('o que saiu da fonte sai do plugin, e o --check acusa o arquivo a mais', async () => {
    expect(build().status).toBe(0);
    expect(build('--check').status).toBe(0);
    expect(existsSync(join(repo, 'integrations', 'claude-code', 'hooks', 'extra.sh'))).toBe(true);

    // saiu da fonte: o build.json ainda o lista
    await rm(join(repo, 'integrations', 'claude-code-source', 'hooks', 'extra.sh'));
    const stale = build('--check');
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain('hooks/extra.sh');

    // o build tira do plugin; o .mcp.json da raiz, que não vem da fonte, fica
    expect(build().status).toBe(0);
    expect(existsSync(join(repo, 'integrations', 'claude-code', 'hooks', 'extra.sh'))).toBe(false);
    expect(existsSync(join(repo, 'integrations', 'claude-code', '.mcp.json'))).toBe(true);
    expect(build('--check').status).toBe(0);

    // um arquivo a mais numa pasta da fonte, sem estar em build.json nenhum: o --check também acusa
    await put('integrations/claude-code/hooks/sobra.json', '{}\n');
    expect(build('--check').status).toBe(1);
    expect(build().status).toBe(0);
    expect(existsSync(join(repo, 'integrations', 'claude-code', 'hooks', 'sobra.json'))).toBe(false);
    expect(await readFile(join(repo, 'integrations', 'claude-code', 'hooks', 'hooks.json'), 'utf8')).toBe('{}\n');
  });
});
