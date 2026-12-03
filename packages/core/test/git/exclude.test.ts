// O bloco do Cabeção no `.git/info/exclude`: delimitado por comentários, sem tocar nas linhas do usuário, comparado
// sem `trim` (um nome que termina em espaço não se repete a cada gravação), gravado de forma atômica e limpo dos
// padrões cujo arquivo não existe mais.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  exactIgnorePattern,
  excludeLocally,
  LOCAL_EXCLUDE_BEGIN,
  LOCAL_EXCLUDE_END,
  localExcludes,
  pruneLocalExcludes,
  unexcludeLocally,
} from '../../src/git/ops.ts';
import { runGit } from '../../src/git/run.ts';
import { createSandbox, type Sandbox, TEST_TIMEOUT_MS } from './helpers.ts';

vi.setConfig({ testTimeout: TEST_TIMEOUT_MS, hookTimeout: TEST_TIMEOUT_MS });

let sandbox: Sandbox;
let counter = 0;

beforeAll(() => {
  sandbox = createSandbox();
});
afterAll(() => sandbox.cleanup());

const excludeFile = (repo: string): string => join(repo, '.git', 'info', 'exclude');
const read = (repo: string): string => readFileSync(excludeFile(repo), 'utf8');

async function ignored(repo: string, path: string): Promise<boolean> {
  const result = await runGit(['check-ignore', '-q', '--no-index', '--', path], { cwd: repo, allowFailure: true });
  return result.exitCode === 0;
}

describe('bloco do Cabeção no .git/info/exclude', () => {
  it('acrescenta num bloco delimitado, sem tocar nas linhas do usuário e sem repetir (nem com espaço no fim)', async () => {
    const repo = await sandbox.initRepo(`exclude ${++counter}`);
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(excludeFile(repo), '# do usuário\n*.log\n/work/a/t/files/b.txt\n');
    const paths = ['work/a/t/files/a.txt', 'work/a/t/files/fim ', 'work/a/t/files/b.txt'];
    expect(await excludeLocally(repo, paths)).toEqual(paths);
    expect(await excludeLocally(repo, paths)).toEqual([]);
    const text = read(repo);
    expect(text.startsWith('# do usuário\n*.log\n/work/a/t/files/b.txt\n')).toBe(true);
    expect(text).toContain(`${LOCAL_EXCLUDE_BEGIN}\n`);
    expect(text).toContain(`${LOCAL_EXCLUDE_END}\n`);
    expect(text.split('\n').filter((line) => line === '/work/a/t/files/fim\\ ')).toHaveLength(1);
    expect(await localExcludes(repo)).toEqual([
      '/work/a/t/files/a.txt',
      '/work/a/t/files/fim\\ ',
      '/work/a/t/files/b.txt',
    ]);
    // gravação atômica: nenhum temporário ficou na pasta
    expect(readdirSync(join(repo, '.git', 'info'))).toEqual(['exclude']);
  });

  it('um nome com caractere de controle vira um padrão com "?" que casa com o arquivo', async () => {
    const repo = await sandbox.initRepo(`exclude ${++counter}`);
    const name = 'work/a/t/files/x\n## Estado';
    const pattern = exactIgnorePattern(name);
    expect(pattern).toBe('/work/a/t/files/x?\\#\\# Estado');
    await excludeLocally(repo, [name]);
    if (process.platform !== 'win32') {
      mkdirSync(join(repo, 'work', 'a', 't', 'files'), { recursive: true });
      writeFileSync(join(repo, ...name.split('/')), 'x');
      expect((await runGit(['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: repo })).stdout).toBe('');
    }
  });

  it('tira só os padrões do bloco; a linha igual do usuário fica', async () => {
    const repo = await sandbox.initRepo(`exclude ${++counter}`);
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(excludeFile(repo), '/work/a/t/files/b.txt\n');
    await excludeLocally(repo, ['work/a/t/files/a.txt', 'work/a/t/files/b.txt']);
    expect(await unexcludeLocally(repo, ['work/a/t/files/a.txt', 'work/a/t/files/b.txt'])).toEqual([
      'work/a/t/files/a.txt',
      'work/a/t/files/b.txt',
    ]);
    expect(await localExcludes(repo)).toEqual([]);
    expect(read(repo).startsWith('/work/a/t/files/b.txt\n')).toBe(true);
    expect(await ignored(repo, 'work/a/t/files/b.txt')).toBe(true);
    expect(await ignored(repo, 'work/a/t/files/a.txt')).toBe(false);
  });

  it('a limpeza tira os padrões cujo arquivo não existe mais e mantém os outros e as linhas do usuário', async () => {
    const repo = await sandbox.initRepo(`exclude ${++counter}`);
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(excludeFile(repo), '/sumiu.txt\n');
    mkdirSync(join(repo, 'work', 'a', 't', 'files'), { recursive: true });
    writeFileSync(join(repo, 'work', 'a', 't', 'files', 'fica.txt'), 'x');
    if (process.platform !== 'win32') writeFileSync(join(repo, 'work', 'a', 't', 'files', 'y\nz'), 'x');
    const kept = ['work/a/t/files/fica.txt', ...(process.platform === 'win32' ? [] : ['work/a/t/files/y\nz'])];
    await excludeLocally(repo, [...kept, 'work/a/t/files/sumiu.txt', 'work/_archive/a/t/files/x.bin']);
    expect((await pruneLocalExcludes(repo)).sort()).toEqual([
      '/work/_archive/a/t/files/x.bin',
      '/work/a/t/files/sumiu.txt',
    ]);
    expect(await localExcludes(repo)).toEqual(kept.map((path) => exactIgnorePattern(path)));
    expect(read(repo).startsWith('/sumiu.txt\n')).toBe(true);
    // nada a limpar: o arquivo não é regravado
    expect(await pruneLocalExcludes(repo)).toEqual([]);
  });
});
