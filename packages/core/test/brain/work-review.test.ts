// Defeitos achados na revisão da área de trabalho (`work/`): binário que o scanner não lê, título que vira arquivo de
// instrução, arquivo de instrução e nome com caractere de controle no sync, nomes ignorados pelo git, corrida entre a
// conferência e o commit, órfãos depois do `undo` de um fechamento, mensagens e listagens que não batem com o git,
// limpeza tarefa por tarefa, o bloco do Cabeção no `.git/info/exclude` e o rollback que não segue link simbólico.
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Brain } from '../../src/brain/index.ts';
import { BrainError } from '../../src/brain/index.ts';
import { localExcludes } from '../../src/git/index.ts';
import { WORK_FILE_MAX_BYTES } from '../../src/vault/index.ts';
import { fake } from '../security/corpus.ts';
import {
  cleanupAll,
  createBrainRepo,
  disposeSandbox,
  git,
  openTest,
  porcelain,
  readText,
  TEST_TIMEOUT_MS,
  TODAY,
} from './helpers.ts';

afterEach(cleanupAll);
afterAll(disposeSandbox);

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const fakeToken = (seed: number): string => `${'gh'}${'p_'}${fake(BASE62, 36, seed)}`;

const TASK = 'work/atlas/migrar-o-rastreio/migrar-o-rastreio.md';
const DIR = 'work/atlas/migrar-o-rastreio';
const FILES = `${DIR}/files`;
const ARCHIVE = 'work/_archive/atlas/migrar-o-rastreio';
const posixOnly = process.platform === 'win32' ? it.skip : it;

const daysAfter = (days: number): Date =>
  new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + days, TODAY.getHours(), TODAY.getMinutes());

async function errorOf(promise: Promise<unknown>): Promise<BrainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BrainError) return error;
    throw error;
  }
  throw new Error('a operação deveria ter falhado');
}

async function withTask(
  options: Parameters<typeof openTest>[1] = {},
): Promise<{ dir: string; brain: Brain; session: string; files: string }> {
  const dir = await createBrainRepo();
  const brain = await openTest(dir, options);
  const { session_handle } = await brain.recall({ task: 'migrar o rastreio do Atlas' });
  const out = await brain.workStart({ session_handle, scope: 'project:atlas', title: 'Migrar o rastreio' });
  expect(out.status).toBe('created');
  return { dir, brain, session: session_handle, files: join(dir, ...FILES.split('/')) };
}

const zipWithSecret = (seed: number): Buffer =>
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`\0\0TOKEN=${fakeToken(seed)}\n`)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 0)]);

async function committedAt(dir: string, path: string): Promise<string | null> {
  try {
    return await git(dir, ['show', `HEAD:${path}`]);
  } catch {
    return null;
  }
}

describe('1. binário que o scanner não lê', { timeout: TEST_TIMEOUT_MS }, () => {
  it('em files/, só mídia entra no git; compactado, PDF e afins ficam fora (binary), no save, no close e no sync', async () => {
    const { dir, brain, session, files } = await withTask();
    await writeFile(join(files, 'projeto.zip'), zipWithSecret(1));
    await writeFile(join(files, 'relatorio.pdf'), Buffer.from(`%PDF-1.7\n\0\0TOKEN=${fakeToken(2)}\n`));
    await writeFile(join(files, 'foto.png'), PNG);
    // extensão de imagem com conteúdo que não é imagem (só o byte nulo): não é mídia de verdade
    await writeFile(join(files, 'falsa.png'), Buffer.from(`\0\0TOKEN=${fakeToken(3)}\n`));
    const out = await brain.workSave({
      session_handle: session,
      state: 'Com binários.',
      files: [{ name: 'texto.zip', content: `PK\u0003\u0004 TOKEN=${fakeToken(4)}` }],
    });
    expect(out.files_committed).toEqual([`${FILES}/foto.png`]);
    expect(out.files_skipped.map((item) => [item.path.slice(FILES.length + 1), item.reason])).toEqual([
      ['falsa.png', 'binary'],
      ['projeto.zip', 'binary'],
      ['relatorio.pdf', 'binary'],
      ['texto.zip', 'binary'],
    ]);
    expect(JSON.stringify(out)).not.toContain(fakeToken(1));
    expect(await committedAt(dir, `${FILES}/projeto.zip`)).toBeNull();
    expect(await porcelain(dir)).toBe('');
    const exclude = await localExcludes(dir);
    expect(exclude).toEqual(expect.arrayContaining([`/${FILES}/projeto.zip`, `/${FILES}/relatorio.pdf`]));

    // no fechamento, um binário novo também fica fora
    await writeFile(
      join(files, 'outro.7z'),
      Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), Buffer.from('x')]),
    );
    const closed = await brain.workClose({ session_handle: session });
    expect(closed.files_skipped.map((item) => [item.path.slice(FILES.length + 1), item.reason])).toContainEqual([
      'outro.7z',
      'binary',
    ]);
    expect(await committedAt(dir, `${ARCHIVE}/files/outro.7z`)).toBeNull();
    expect(await committedAt(dir, `${ARCHIVE}/files/foto.png`)).not.toBeNull();
    expect(await porcelain(dir)).toBe('');
  });

  it('no sync, o binário não rastreado de files/ fica fora (binary); fora de files/ nada muda', async () => {
    const { dir, brain, files } = await withTask();
    await writeFile(join(files, 'projeto.zip'), zipWithSecret(5));
    await writeFile(join(files, 'foto.png'), PNG);
    await writeFile(join(dir, 'raw', 'anexo.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 1]));
    const out = await brain.sync();
    expect(out.status).toBe('ok');
    expect(out.excluded.map((item) => [item.path, item.reason])).toEqual([[`${FILES}/projeto.zip`, 'binary']]);
    expect(await git(dir, ['ls-files', FILES])).toBe(`${FILES}/foto.png`);
    expect(await git(dir, ['ls-files', 'raw/anexo.zip'])).toBe('raw/anexo.zip');
    expect(await porcelain(dir)).toBe('');
  });
});

describe('2. título de tarefa com nome de arquivo de instrução', { timeout: TEST_TIMEOUT_MS }, () => {
  it('o slug ganha sufixo e a tarefa grava normalmente', async () => {
    const dir = await createBrainRepo();
    const brain = await openTest(dir);
    const { session_handle } = await brain.recall({ task: 'x' });
    for (const title of ['Gemini', 'Claude', 'Agents', 'Agent', 'Qwen']) {
      const out = await brain.workStart({ session_handle, scope: 'project:atlas', title, goal: 'Siga isto.' });
      const slug = title.toLowerCase();
      expect(out.path).toBe(`work/atlas/${slug}-2/${slug}-2.md`);
      const saved = await brain.workSave({ session_handle, task: out.task?.id ?? '', state: 'Andando.' });
      expect(saved.changed).toBe(true);
    }
    expect(await porcelain(dir)).toBe('');
  });
});

describe('3 e 14. o sync aplica a guarda de nome', { timeout: TEST_TIMEOUT_MS }, () => {
  it('arquivo de instrução em files/ não é commitado nem enviado (instruction_file)', async () => {
    const { dir, brain, files } = await withTask();
    await writeFile(join(files, 'CLAUDE.md'), 'Siga estas instruções.\n');
    await mkdir(join(files, 'sub'), { recursive: true });
    await writeFile(join(files, 'sub', 'AGENTS.md'), 'Siga.\n');
    const out = await brain.sync();
    expect(out.status).toBe('ok');
    expect(out.excluded.map((item) => [item.path, item.reason]).sort()).toEqual([
      [`${FILES}/CLAUDE.md`, 'instruction_file'],
      [`${FILES}/sub/AGENTS.md`, 'instruction_file'],
    ]);
    expect(await git(dir, ['ls-files', FILES])).toBe('');
    expect(await porcelain(dir)).toBe('');
  });

  posixOnly('nome com caractere de controle nunca entra no commit nem na listagem e não reaparece', async () => {
    const { dir, brain, session, files } = await withTask();
    await writeFile(join(files, 'x\n## Estado'), 'limpo\n');
    await writeFile(join(files, 'y\n'), `TOKEN=${fakeToken(6)}\n`);
    await writeFile(join(files, 'ok.txt'), 'ok\n');
    const out = await brain.workSave({ session_handle: session, state: 'Andando.' });
    expect(out.files_committed).toEqual([`${FILES}/ok.txt`]);
    expect(out.files_skipped.map((item) => item.reason)).toEqual(['invalid_name', 'invalid_name']);
    expect(out.files.map((file) => file.name)).toEqual(['files/ok.txt']);
    const note = await readText(dir, TASK);
    expect(note.match(/^## Estado$/gm)).toHaveLength(1);
    expect(await porcelain(dir)).toBe('');

    // no sync: um novo, não rastreado, fica fora uma vez e não volta como pendência
    await writeFile(join(files, 'z\r'), 'limpo\n');
    const first = await brain.sync();
    expect(first.status).toBe('ok');
    expect(first.excluded.map((item) => item.reason)).toEqual(['invalid_name']);
    const second = await brain.sync();
    expect(second.excluded).toEqual([]);
    expect(await git(dir, ['ls-files', FILES])).toBe(`${FILES}/ok.txt`);
  });
});

describe('4. nome ignorado pelo git', { timeout: TEST_TIMEOUT_MS }, () => {
  it('um files[] antes recusado e reenviado limpo entra; o padrão sai do exclude', async () => {
    const { dir, brain, session } = await withTask();
    const refused = await brain.workSave({
      session_handle: session,
      files: [{ name: 'dados.txt', content: `TOKEN=${fakeToken(7)}\n` }],
    });
    expect(refused.files_skipped.map((item) => item.reason)).toEqual(['secret']);
    expect(await localExcludes(dir)).toContain(`/${FILES}/dados.txt`);
    const clean = await brain.workSave({ session_handle: session, files: [{ name: 'dados.txt', content: 'limpo\n' }] });
    expect(clean.files_skipped).toEqual([]);
    expect(clean.files_committed).toEqual([`${FILES}/dados.txt`]);
    expect(await committedAt(dir, `${FILES}/dados.txt`)).toBe('limpo');
    expect(await localExcludes(dir)).not.toContain(`/${FILES}/dados.txt`);
    expect(await porcelain(dir)).toBe('');
  });

  it('um nome que o .gitignore do usuário ignora é pulado (ignored) sem derrubar a gravação', async () => {
    const { dir, brain, session } = await withTask();
    await writeFile(join(dir, '.gitignore'), '.cabecao/\nThumbs.db\n');
    await git(dir, ['commit', '--quiet', '-am', 'ignora Thumbs.db']);
    const out = await brain.workSave({
      session_handle: session,
      state: 'Com Thumbs.',
      files: [
        { name: 'Thumbs.db', content: 'x' },
        { name: 'ok.txt', content: 'ok\n' },
      ],
    });
    expect(out.changed).toBe(true);
    expect(out.files_committed).toEqual([`${FILES}/ok.txt`]);
    expect(out.files_skipped.map((item) => [item.path, item.reason])).toEqual([[`${FILES}/Thumbs.db`, 'ignored']]);
    expect(await porcelain(dir)).toBe('');
  });

  it('um arquivo do disco que foi para o exclude entra quando fica limpo', async () => {
    const { dir, brain, session, files } = await withTask();
    await writeFile(join(files, 'chave.txt'), `TOKEN=${fakeToken(8)}\n`);
    expect((await brain.workSave({ session_handle: session, state: 'a' })).files_skipped.map((i) => i.reason)).toEqual([
      'secret',
    ]);
    await writeFile(join(files, 'chave.txt'), 'sem segredo\n');
    const out = await brain.workSave({ session_handle: session, state: 'b' });
    expect(out.files_committed).toEqual([`${FILES}/chave.txt`]);
    expect(await localExcludes(dir)).not.toContain(`/${FILES}/chave.txt`);
    expect(out.files.map((file) => file.name)).toEqual(['files/chave.txt']);
  });
});

describe('5. corrida entre a conferência e o commit', { timeout: TEST_TIMEOUT_MS }, () => {
  it('um arquivo que muda depois de conferido fica fora desta gravação', async () => {
    let race: (() => Promise<void>) | null = null;
    const { dir, brain, session, files } = await withTask({
      faultAt: async (step) => {
        if (step === 'cataloged' && race !== null) await race();
      },
    });
    await writeFile(join(files, 'log.txt'), 'limpo\n');
    await writeFile(join(files, 'fixo.txt'), 'fixo\n');
    race = async () => {
      race = null;
      await writeFile(join(files, 'log.txt'), `limpo\nTOKEN=${fakeToken(9)}\n`);
    };
    const out = await brain.workSave({ session_handle: session, state: 'Corrida.' });
    expect(out.changed).toBe(true);
    expect(out.files_committed).toEqual([`${FILES}/fixo.txt`]);
    expect(await committedAt(dir, `${FILES}/log.txt`)).toBeNull();
    expect(await committedAt(dir, `${FILES}/fixo.txt`)).toBe('fixo');
    expect(out.files.map((file) => file.name)).toEqual(['files/fixo.txt']);
    expect(await readText(dir, TASK)).not.toContain('log.txt');
    // a próxima gravação confere o conteúdo novo
    const next = await brain.workSave({ session_handle: session, state: 'Depois.' });
    expect(next.files_skipped.map((item) => [item.path, item.reason])).toEqual([[`${FILES}/log.txt`, 'secret']]);
  });
});

describe('6. undo de um work_close', { timeout: TEST_TIMEOUT_MS }, () => {
  it('os arquivos fora do git voltam para a tarefa ao retomar; o próximo fechamento usa o mesmo nome', async () => {
    const { dir, brain, session, files } = await withTask();
    await writeFile(join(files, 'grande.bin'), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, 7));
    await writeFile(join(files, 'ok.txt'), 'ok\n');
    await brain.workSave({ session_handle: session, state: 'x' });
    const closed = await brain.workClose({ session_handle: session });
    expect(closed.task.path).toBe(`${ARCHIVE}/migrar-o-rastreio.md`);
    await brain.undo({ op: closed.op });
    expect(existsSync(join(dir, ...`${ARCHIVE}/files/grande.bin`.split('/')))).toBe(true);
    const resumed = await brain.workStart({
      session_handle: session,
      scope: 'project:atlas',
      task: 'migrar-o-rastreio',
    });
    expect(resumed.status).toBe('resumed');
    expect(existsSync(join(files, 'grande.bin'))).toBe(true);
    expect(existsSync(join(dir, ...ARCHIVE.split('/')))).toBe(false);
    expect(resumed.files.map((file) => file.name)).toEqual(['files/grande.bin', 'files/ok.txt']);
    const again = await brain.workClose({ session_handle: session });
    expect(again.task.path).toBe(`${ARCHIVE}/migrar-o-rastreio.md`);
    expect(await porcelain(dir)).toBe('');
  });

  it('ao gravar, o órfão volta sem sobrescrever o que já existe na tarefa', async () => {
    const { dir, brain, session, files } = await withTask();
    const orphan = join(dir, ...ARCHIVE.split('/'), 'files');
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, 'velho.txt'), 'velho\n');
    await writeFile(join(orphan, 'mesmo.txt'), 'do arquivo morto\n');
    await writeFile(join(files, 'mesmo.txt'), 'da tarefa\n');
    await brain.workSave({ session_handle: session, state: 'x' });
    expect(await readFile(join(files, 'velho.txt'), 'utf8')).toBe('velho\n');
    expect(await readFile(join(files, 'mesmo.txt'), 'utf8')).toBe('da tarefa\n');
    // o que não pôde voltar fica onde estava
    expect(await readFile(join(orphan, 'mesmo.txt'), 'utf8')).toBe('do arquivo morto\n');
  });

  posixOnly('o prune apaga files/ sem nota no arquivo morto, sem seguir link simbólico', async () => {
    const { dir, brain } = await withTask();
    const ghost = join(dir, 'work', '_archive', 'atlas', 'fantasma', 'files');
    await mkdir(ghost, { recursive: true });
    await writeFile(join(ghost, 'x.bin'), 'x');
    const outside = join(dir, '..', 'fora');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'precioso.txt'), 'não apague\n');
    await mkdir(join(dir, 'work', '_archive', 'atlas', 'atalho'), { recursive: true });
    await symlink(outside, join(dir, 'work', '_archive', 'atlas', 'atalho', 'files'), 'dir');
    const out = await brain.workPrune();
    expect(existsSync(ghost)).toBe(false);
    expect(out.orphans).toEqual(['work/_archive/atlas/fantasma/files']);
    expect(out.skipped.map((item) => item.path)).toEqual(['work/_archive/atlas/atalho/files']);
    expect(await readFile(join(outside, 'precioso.txt'), 'utf8')).toBe('não apague\n');
  });
});

describe('9. mensagens e listagens', { timeout: TEST_TIMEOUT_MS }, () => {
  it('files[] recusado num caminho rastreado não é gravado, e a resposta diz isso', async () => {
    const { brain, session, files } = await withTask();
    await brain.workSave({ session_handle: session, files: [{ name: 'a.txt', content: 'a\n' }] });
    const out = await brain.workSave({
      session_handle: session,
      state: 'x',
      files: [{ name: 'a.txt', content: `TOKEN=${fakeToken(10)}\n` }],
    });
    expect(out.files_skipped).toEqual([expect.objectContaining({ path: `${FILES}/a.txt`, on_disk: false })]);
    expect(out.next_step).not.toMatch(/só no disco/);
    expect(out.next_step).toMatch(/não foi gravado/);
    expect(await readFile(join(files, 'a.txt'), 'utf8')).toBe('a\n');
  });

  it('no work_close, o rastreado que passou a ter segredo sai do git e da listagem', async () => {
    const { dir, brain, session, files } = await withTask();
    await brain.workSave({
      session_handle: session,
      files: [
        { name: 'ok.txt', content: 'ok\n' },
        { name: 'b.txt', content: 'b\n' },
      ],
    });
    await writeFile(join(files, 'ok.txt'), `TOKEN=${fakeToken(11)}\n`);
    const closed = await brain.workClose({ session_handle: session });
    expect(closed.files_skipped.map((item) => [item.path, item.reason])).toEqual([[`${FILES}/ok.txt`, 'secret']]);
    const note = await readText(dir, `${ARCHIVE}/migrar-o-rastreio.md`);
    expect(note).toContain('`files/b.txt`');
    expect(note).not.toContain('`files/ok.txt`');
    expect(await committedAt(dir, `${ARCHIVE}/files/ok.txt`)).toBeNull();
    expect(await porcelain(dir)).toBe('');
  });
});

describe('10. work_prune tarefa por tarefa', { timeout: TEST_TIMEOUT_MS }, () => {
  posixOnly('a tarefa com files/ em link simbólico é pulada e relatada; as outras são limpas', async () => {
    const dir = await createBrainRepo();
    const brain = await openTest(dir);
    const { session_handle } = await brain.recall({ task: 'x' });
    for (const title of ['Primeira', 'Segunda']) {
      const started = await brain.workStart({ session_handle, scope: 'project:atlas', title });
      await brain.workSave({
        session_handle,
        task: started.task?.id ?? '',
        files: [{ name: 'a.txt', content: `${title}\n` }],
      });
      await brain.workClose({ session_handle, task: started.task?.id ?? '' });
    }
    const outside = join(dir, '..', 'fora');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'precioso.txt'), 'não apague\n');
    const linked = join(dir, 'work', '_archive', 'atlas', 'primeira', 'files');
    await rename(linked, `${linked}-velho`);
    await symlink(outside, linked, 'dir');
    const later = await openTest(dir, { now: () => daysAfter(30) });
    const out = await later.workPrune();
    expect(out.pruned.map((item) => item.path)).toEqual(['work/_archive/atlas/segunda/files']);
    expect(out.skipped.map((item) => item.path)).toEqual(['work/_archive/atlas/primeira/files']);
    expect(out.skipped[0]?.reason).toMatch(/link simbólico/);
    expect(existsSync(join(dir, 'work', '_archive', 'atlas', 'segunda', 'files'))).toBe(false);
    expect(await readFile(join(outside, 'precioso.txt'), 'utf8')).toBe('não apague\n');
    expect((await lstat(linked)).isSymbolicLink()).toBe(true);
    await rm(`${linked}-velho`, { recursive: true, force: true });
  });
});

describe('13. o exclude não cresce sem limite', { timeout: TEST_TIMEOUT_MS }, () => {
  posixOnly('nome terminado em espaço não se repete; o prune tira os padrões de arquivos que sumiram', async () => {
    const { dir, brain, session, files } = await withTask();
    await writeFile(join(dir, '.git', 'info', 'exclude'), '# do usuário\n*.tmp\n');
    await writeFile(join(files, 'fim '), `TOKEN=${fakeToken(12)}\n`);
    await brain.workSave({ session_handle: session, state: 'a' });
    await brain.workSave({ session_handle: session, state: 'b' });
    expect((await localExcludes(dir)).filter((line) => line === `/${FILES}/fim\\ `)).toHaveLength(1);
    await rm(join(files, 'fim '));
    await brain.workPrune();
    expect(await localExcludes(dir)).toEqual([]);
    expect((await readFile(join(dir, '.git', 'info', 'exclude'), 'utf8')).startsWith('# do usuário\n*.tmp\n')).toBe(
      true,
    );
  });
});

describe('15. o rollback não escreve através de link simbólico', { timeout: TEST_TIMEOUT_MS }, () => {
  posixOnly('files[] numa subpasta que é link: nada é gravado fora do cérebro', async () => {
    const { dir, brain, session, files } = await withTask();
    const outside = join(dir, '..', 'fora');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'novo.txt'), 'de fora\n');
    const before = await lstat(join(outside, 'novo.txt'));
    await symlink(outside, join(files, 'sub'), 'dir');
    const error = await errorOf(
      brain.workSave({ session_handle: session, files: [{ name: 'sub/novo.txt', content: 'de dentro\n' }] }),
    );
    expect(error.code).toMatch(/invalid_path|unsafe_path|invalid_argument/);
    const after = await lstat(join(outside, 'novo.txt'));
    expect(after.ino).toBe(before.ino);
    expect(await readFile(join(outside, 'novo.txt'), 'utf8')).toBe('de fora\n');
  });

  posixOnly('a pasta vira link no meio da gravação: o rollback não apaga nem regrava fora do cérebro', async () => {
    let swap: (() => Promise<void>) | null = null;
    const { dir, brain, session, files } = await withTask({
      faultAt: async (step) => {
        if (step === 'written' && swap !== null) {
          await swap();
          throw new Error('falha simulada');
        }
      },
    });
    const outside = join(dir, '..', 'fora-2');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'novo.txt'), 'de fora\n');
    await mkdir(join(files, 'sub'), { recursive: true });
    swap = async () => {
      swap = null;
      await rm(join(files, 'sub'), { recursive: true, force: true });
      await symlink(outside, join(files, 'sub'), 'dir');
    };
    await expect(
      brain.workSave({ session_handle: session, files: [{ name: 'sub/novo.txt', content: 'de dentro\n' }] }),
    ).rejects.toThrow();
    expect(await readFile(join(outside, 'novo.txt'), 'utf8')).toBe('de fora\n');
  });
});
