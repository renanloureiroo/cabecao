// `cabecao work` (start, save, close, list, prune), a limpeza da área de trabalho no `cabecao sync`, a seção de tarefas
// em andamento no `recall` (terminal e hook, com a branch da pasta do projeto) e a contagem no `status`.
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Brain, RecallOutput } from '@cabecao/core';
import { DATA_NOTICE, WORK_FILE_MAX_BYTES } from '@cabecao/core';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessOf } from '../src/access.ts';
import { currentBranch } from '../src/commands/recall.ts';
import { syncText } from '../src/commands/sync.ts';
import { workSaveText } from '../src/commands/work.ts';
import { renderHookBriefing } from '../src/hook/briefing.ts';
import {
  brainRepo,
  closeOpened,
  disposeSandbox,
  freshDir,
  git,
  machine,
  openAsAgent,
  parseJson,
  readNote,
  TEST_TIMEOUT_MS,
  writeNote,
} from './helpers.ts';

let brain: string;
let m: ReturnType<typeof machine>;

beforeEach(async () => {
  brain = await brainRepo();
  m = machine();
});

afterEach(closeOpened);
afterAll(disposeSandbox);

const TASK = 'work/atlas/migrar-o-rastreio/migrar-o-rastreio.md';
const FILES = 'work/atlas/migrar-o-rastreio/files';
const stdin = (text: string) => ({ readStdin: async () => text });
const porcelain = () => git(brain, ['status', '--porcelain']);

async function session(): Promise<string> {
  return String(parseJson(await m.cabecao(['recall', 'rastreio', '--brain', brain, '--json'])).data.session_handle);
}

/** Pasta de um projeto chamado `name` (sem `.git`: o projeto é a própria pasta). */
async function projectDir(name: string): Promise<string> {
  const dir = join(freshDir('projetos'), name);
  await mkdir(dir, { recursive: true });
  return dir;
}

interface HookJson {
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

describe('cabecao work', { timeout: TEST_TIMEOUT_MS }, () => {
  it('start, save, close e list: as tools pela linha de comando, como agente, com texto e --json', async () => {
    const id = await session();
    // sem tarefa nem título: a lista para escolher, sem gravar nada
    const head = await git(brain, ['rev-parse', 'HEAD']);
    const choose = await m.cabecao(['work', 'start', '--session', id, '--scope', 'project:atlas', '--brain', brain]);
    expect(choose.code).toBe(0);
    expect(choose.stdout).toContain('Nenhuma tarefa foi retomada nem criada.');
    expect(await git(brain, ['rev-parse', 'HEAD'])).toBe(head);

    const created = parseJson(
      await m.cabecao([
        'work',
        'start',
        '--session',
        id,
        '--scope',
        'project:atlas',
        '--title',
        'Migrar o rastreio',
        '--goal',
        'Ler em lote.',
        '--branch',
        'feat/rastreio',
        '--ticket',
        'ATL-42',
        '--brain',
        brain,
        '--json',
      ]),
    );
    expect(created).toMatchObject({ ok: true, command: 'work' });
    expect(created.data).toMatchObject({ status: 'created', path: TASK });
    expect(created.data.files_dir).toBe(join(brain, ...FILES.split('/')));
    const note = await readNote(brain, TASK);
    expect(note).toContain('origin: agent:cli-agent');
    expect(note).toContain('Ticket: ATL-42 · Branch: feat/rastreio');

    // retomar pelo ticket mostra a nota inteira como dado
    const resumed = await m.cabecao([
      'work',
      'start',
      '--session',
      id,
      '--scope',
      'project:atlas',
      '--ticket',
      'ATL-42',
      '--brain',
      brain,
    ]);
    expect(resumed.stdout).toContain('Tarefa retomada: Migrar o rastreio');
    expect(resumed.stdout).toContain(`Aviso: ${DATA_NOTICE}`);
    expect(resumed.stdout).toContain('## Objetivo');

    // save sem --task: a tarefa ativa da sessão; arquivo novo em files/ vai junto
    await writeFile(join(brain, ...FILES.split('/'), 'lote.csv'), 'id;lote\n1;10\n');
    const saved = await m.cabecao([
      'work',
      'save',
      '--session',
      id,
      '--state',
      'Metade migrada.',
      '--done',
      'Migrei o faturamento.',
      '--next',
      'Migrar a auditoria',
      '--next',
      'Remover a fila antiga',
      '--finding',
      'O lote máximo é 10.',
      '--decision',
      'Lotes de 10.',
      '--gotcha',
      'A réplica atrasa.',
      '--brain',
      brain,
    ]);
    expect(saved.code, saved.stderr).toBe(0);
    expect(saved.stdout).toMatch(/Andamento gravado: work\/atlas\/migrar-o-rastreio\/migrar-o-rastreio\.md/);
    expect(saved.stdout).toContain(`  ${FILES}/lote.csv`);
    const text = await readNote(brain, TASK);
    expect(text).toContain('## Estado\n\nMetade migrada.\n');
    expect(text).toContain('- Migrar a auditoria\n- Remover a fila antiga\n');
    expect(text).toMatch(/· agent:cli-agent · Migrei o faturamento\./);
    expect(await porcelain()).toBe('');

    // de novo, igual: nada muda
    const same = await m.cabecao(['work', 'save', '--session', id, '--state', 'Metade migrada.', '--brain', brain]);
    expect(same.stdout).toContain('nada foi gravado');

    const listed = await m.cabecao(['work', 'list', '--brain', brain]);
    expect(listed.stdout).toContain('Tarefas abertas (1)');
    expect(listed.stdout).toContain(
      'Migrar o rastreio  (atlas/migrar-o-rastreio · branch feat/rastreio · ticket ATL-42',
    );
    expect(listed.stdout).toContain('próximo passo: Migrar a auditoria');

    const closed = await m.cabecao(['work', 'close', '--session', id, '--state', 'Tudo migrado.', '--brain', brain]);
    expect(closed.code, closed.stderr).toBe(0);
    expect(closed.stdout).toContain(
      'Tarefa fechada: Migrar o rastreio, arquivada em work/_archive/atlas/migrar-o-rastreio/',
    );
    expect(closed.stdout).toContain('    - O lote máximo é 10.');
    expect(closed.stdout).toMatch(/Próximo passo: .*remember/);
    expect((await m.cabecao(['work', 'list', '--brain', brain])).stdout).toBe('Nenhuma tarefa aberta.\n');
    const all = parseJson(await m.cabecao(['work', 'list', '--closed', '--brain', brain, '--json']));
    expect(all.data.tasks.map((task: { status: string }) => task.status)).toEqual(['closed']);
  });

  it('--json-input com os campos da tool (inclusive files); erros de uso e de entrada', async () => {
    const id = await session();
    const usage = async (args: string[]) => (await m.cabecao(['work', ...args, '--brain', brain])).code;
    expect(await usage([])).toBe(2);
    expect(await usage(['começar'])).toBe(2);
    expect((await m.cabecao(['work', 'strat', '--brain', brain])).stderr).toContain('Você quis dizer "work start"?');
    expect(await usage(['start', '--scope', 'project:atlas', '--title', 'x'])).toBe(2);
    expect(await usage(['list', '--state', 'x'])).toBe(2);
    expect(await usage(['close', '--session', id, '--finding', 'x'])).toBe(2);
    expect(await usage(['list', '--limit', '0'])).toBe(2);
    expect(await usage(['list', 'extra'])).toBe(2);
    // --json-input não se mistura com as opções da tool
    expect(
      (await m.cabecao(['work', 'save', '--json-input', '--state', 'x', '--brain', brain], stdin('{}'))).code,
    ).toBe(2);

    const started = await m.cabecao(
      ['work', 'start', '--json-input', '--brain', brain, '--json'],
      stdin(JSON.stringify({ session_handle: id, scope: 'global', title: 'Relatório semanal', userConfirmed: true })),
    );
    expect(parseJson(started).data.status).toBe('created');
    const saved = parseJson(
      await m.cabecao(
        ['work', 'save', '--json-input', '--brain', brain, '--json'],
        stdin(
          JSON.stringify({
            session_handle: id,
            state: 'Rascunho pronto.',
            files: [{ name: 'rascunho.md', content: '# Rascunho\n' }],
          }),
        ),
      ),
    );
    expect(saved.data.files_committed).toEqual(['work/_global/relatorio-semanal/files/rascunho.md']);
    expect(await readNote(brain, 'work/_global/relatorio-semanal/files/rascunho.md')).toBe('# Rascunho\n');

    // o mesmo teto da tool: estado acima de 4.000 caracteres
    const big = await m.cabecao([
      'work',
      'save',
      '--session',
      id,
      '--state',
      'x'.repeat(4001),
      '--brain',
      brain,
      '--json',
    ]);
    expect(big.code).toBe(1);
    expect(parseJson(big).error.code).toBe('invalid_argument');
    expect(parseJson(big).error.message).toMatch(/4\.000/);
    // escopo reservado e sessão que não veio do recall: erros do núcleo
    const reserved = await m.cabecao([
      'work',
      'start',
      '--session',
      id,
      '--scope',
      'project:_global',
      '--brain',
      brain,
      '--json',
    ]);
    expect(parseJson(reserved).error.code).toBe('invalid_argument');
    const fake = await m.cabecao([
      'work',
      'save',
      '--session',
      'sessao-falsa',
      '--state',
      'x',
      '--brain',
      brain,
      '--json',
    ]);
    expect(parseJson(fake).error.code).toBe('invalid_argument');
  });

  it('classe de acesso: start, save, close e list são memória; prune é administração', () => {
    for (const action of ['start', 'save', 'close', 'list']) expect(accessOf('work', [action])).toBe('memory');
    expect(accessOf('work', ['prune'])).toBe('admin');
    expect(accessOf('work', [])).toBe('memory');
  });

  it('save no terminal: o motivo de um arquivo fora do commit aparece uma vez só', () => {
    const text = workSaveText({
      op: '01M8X0QMZMD2W07VSV066W3BNR',
      commit: 'a43b6fe157a43b6fe157a43b6fe157a43b6fe157',
      changed: true,
      task: { id: '01M8X0QMNRYATD17GA6741ESV1', title: 'T', slug: 't', project: 'atlas', path: TASK },
      files_committed: [],
      files_skipped: [
        {
          path: `${FILES}/teste.env`,
          reason: 'secret',
          detail: 'possível segredo (linha 1: regra github-token (Token do GitHub))',
          on_disk: true,
        },
        {
          path: `${FILES}/grande.bin`,
          reason: 'too_large',
          detail: '5,7 MB; o limite é 5,0 MB por arquivo',
          on_disk: true,
        },
      ],
      files: [],
      warnings: [],
      next_step: 'Gravado.',
    });
    expect(text).toContain(
      `  ${FILES}/teste.env: possível segredo (linha 1: regra github-token (Token do GitHub)) · só no disco desta máquina`,
    );
    expect(text).not.toContain('possível segredo (possível segredo');
    expect(text).toContain(
      `  ${FILES}/grande.bin: grande demais (5,7 MB; o limite é 5,0 MB por arquivo) · só no disco desta máquina`,
    );
  });
});

/** Uma tarefa fechada cujo prazo dos arquivos já passou (o `expires_at` recuado à mão, num commit). */
async function expiredTask(agent: Brain): Promise<string> {
  const { session_handle } = await agent.recall({ task: 'rastreio' });
  await agent.workStart({ session_handle, scope: 'project:atlas', title: 'Migrar o rastreio' });
  await writeFile(join(brain, ...FILES.split('/'), 'dados.csv'), 'a;b\n');
  await agent.workSave({ session_handle, state: 'Com dados.' });
  const closed = await agent.workClose({ session_handle });
  const path = closed.task.path;
  const text = await readNote(brain, path);
  await writeNote(brain, path, text.replace(/expires_at: \S+/, 'expires_at: 2020-01-01'));
  await git(brain, ['commit', '--quiet', '-am', 'prazo vencido']);
  return path;
}

describe('limpeza da área de trabalho', { timeout: TEST_TIMEOUT_MS }, () => {
  it('cabecao work prune apaga files/ das fechadas vencidas, num commit; sem nada, não commita', async () => {
    const agent = await openAsAgent(brain);
    const archived = await expiredTask(agent);
    await closeOpened();
    const files = `${archived.slice(0, archived.lastIndexOf('/'))}/files`;
    expect(existsSync(join(brain, ...files.split('/'), 'dados.csv'))).toBe(true);
    const pruned = await m.cabecao(['work', 'prune', '--brain', brain]);
    expect(pruned.code, pruned.stderr).toBe(0);
    expect(pruned.stdout).toContain(`${files} (1 arquivo no git)`);
    expect(existsSync(join(brain, ...files.split('/')))).toBe(false);
    expect(await porcelain()).toBe('');
    const again = await m.cabecao(['work', 'prune', '--brain', brain]);
    expect(again.stdout).toBe('Nada a apagar: nenhuma tarefa fechada com arquivos vencidos.\n');
  });

  it('cabecao sync apaga antes de sincronizar e mostra o que apagou e o que ficou fora do git', async () => {
    const agent = await openAsAgent(brain);
    const archived = await expiredTask(agent);
    const files = `${archived.slice(0, archived.lastIndexOf('/'))}/files`;
    // um temporário grande de outra tarefa aberta, nunca rastreado: fica fora do git, sem bloquear
    const { session_handle } = await agent.recall({ task: 'x' });
    const open = await agent.workStart({ session_handle, scope: 'global', title: 'Planilha grande' });
    await writeFile(join(open.files_dir ?? '', 'grande.bin'), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, 1));
    await closeOpened();

    const synced = await m.cabecao(['sync', '--brain', brain]);
    expect(synced.code, synced.stderr).toBe(0);
    expect(synced.stdout).toContain('Área de trabalho: arquivos de 1 tarefa fechada há mais de 30 dias apagados');
    expect(synced.stdout).toContain(`  ${files} (1 arquivo)`);
    expect(synced.stdout).toContain('Arquivos temporários de tarefa deixados fora do git');
    expect(synced.stdout).toMatch(/work\/_global\/planilha-grande\/files\/grande\.bin: grande demais/);
    expect(existsSync(join(brain, ...files.split('/')))).toBe(false);
    expect(await porcelain()).toBe('');

    const json = parseJson(await m.cabecao(['sync', '--brain', brain, '--json']));
    // nada mais a apagar: o campo nem aparece
    expect(json.data.pruned).toBeUndefined();
  });

  it('um erro na limpeza vira aviso no stderr e o sync segue', async () => {
    const { pruneWork } = await import('../src/commands/sync.ts');
    const errors: string[] = [];
    const ctx = { stderr: { write: (text: string) => errors.push(text) } } as unknown as Parameters<
      typeof pruneWork
    >[0];
    const broken = {
      workPrune: async () => {
        throw new Error('disco cheio');
      },
    } as unknown as Brain;
    expect(await pruneWork(ctx, broken, undefined)).toEqual([]);
    expect(errors.join('')).toMatch(/não consegui apagar os arquivos vencidos .*disco cheio.*o sync segue/);
    expect(
      syncText({
        status: 'ok',
        message: 'sincronizado',
        pulled: 0,
        pushed: 0,
        committed: 0,
        conflicts: [],
        changed_paths: [],
        secrets: [],
        excluded: [],
        attempts: 1,
        ms: 1,
        branch: 'main',
        remote: 'origin',
        integration: 'none',
        reason: null,
        remote_error: null,
        recovered: [],
        config_problem: null,
        index: null,
      }),
    ).not.toMatch(/Área de trabalho|fora do git/);
  });
});

describe('tarefas em andamento no recall e no status', { timeout: TEST_TIMEOUT_MS }, () => {
  /** Duas tarefas abertas do atlas, cada uma numa branch. */
  async function twoTasks(): Promise<void> {
    const agent = await openAsAgent(brain);
    const { session_handle } = await agent.recall({ task: 'x' });
    await agent.workStart({ session_handle, scope: 'project:atlas', title: 'Tarefa A', branch: 'feat/a' });
    await agent.workSave({ session_handle, state: 'A no meio.', next: ['Terminar A'] });
    await agent.workStart({ session_handle, scope: 'project:atlas', title: 'Tarefa B', branch: 'feat/b' });
    await agent.workSave({ session_handle, state: 'B no começo.' });
    await closeOpened();
  }

  it('recall no terminal: a seção de tarefas logo depois das regras; --branch põe a da branch primeiro', async () => {
    await twoTasks();
    const result = await m.cabecao([
      'recall',
      'atlas',
      '--scope',
      'project:atlas',
      '--branch',
      'feat/a',
      '--brain',
      brain,
    ]);
    expect(result.code).toBe(0);
    const out = result.stdout;
    const section = out.indexOf('Tarefas em andamento (área de trabalho work/');
    expect(section).toBeGreaterThan(out.indexOf('Regras do usuário'));
    expect(section).toBeLessThan(out.indexOf('Último handoff'));
    expect(out.indexOf('  Tarefa A')).toBeLessThan(out.indexOf('  Tarefa B'));
    expect(out).toContain('estado e próximo passo (a nota inteira vem com work_start)');
    expect(out).toContain('A no meio.');
    const other = await m.cabecao(['recall', 'atlas', '--branch', 'feat/b', '--brain', brain]);
    expect(other.stdout.indexOf('  Tarefa B')).toBeLessThan(other.stdout.indexOf('  Tarefa A'));
  });

  it('recall --hook: a branch vem do git da pasta do projeto; detached, sem repositório ou erro, segue sem ela', async () => {
    await twoTasks();
    const cwd = await projectDir('atlas');
    const hook = async (reply: { code: number | null; stdout: string; stderr: string }): Promise<string> => {
      m.replies.push(reply);
      const result = await m.cabecao(['recall', '--hook', '--brain', brain], stdin(JSON.stringify({ cwd })));
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      return (JSON.parse(result.stdout) as HookJson).hookSpecificOutput.additionalContext;
    };
    const onB = await hook({ code: 0, stdout: 'feat/b\n', stderr: '' });
    const call = m.calls.at(-1);
    expect(call).toMatchObject({ file: 'git', args: ['rev-parse', '--abbrev-ref', 'HEAD'] });
    const work = onB.indexOf('## Tarefas em andamento');
    expect(work).toBeGreaterThan(onB.indexOf('## Regras do usuário'));
    expect(work).toBeLessThan(onB.indexOf('## Último handoff'));
    expect(onB.indexOf('### Tarefa B')).toBeLessThan(onB.indexOf('### Tarefa A'));
    expect(onB.indexOf('### Tarefa B')).toBeGreaterThan(onB.indexOf('<cabecao-dados-'));

    const onA = await hook({ code: 0, stdout: 'feat/a\n', stderr: '' });
    expect(onA.indexOf('### Tarefa A')).toBeLessThan(onA.indexOf('### Tarefa B'));
    // HEAD solto e fora de um repositório: sem branch, e o briefing sai igual
    for (const reply of [
      { code: 0, stdout: 'HEAD\n', stderr: '' },
      { code: 128, stdout: '', stderr: 'fatal: not a git repository' },
      { code: null, stdout: '', stderr: 'timeout' },
    ]) {
      const context = await hook(reply);
      expect(context).toContain('## Tarefas em andamento');
    }
  });

  it('currentBranch nunca lança e recusa saída estranha', async () => {
    const exec = (stdout: string) => ({ exec: async () => ({ code: 0, stdout, stderr: '' }) });
    expect(await currentBranch(exec('main\n'), '/x')).toBe('main');
    expect(await currentBranch(exec('HEAD\n'), '/x')).toBeNull();
    expect(await currentBranch(exec('duas\nlinhas\n'), '/x')).toBeNull();
    expect(await currentBranch(exec(''), '/x')).toBeNull();
    expect(
      await currentBranch(
        {
          exec: async () => {
            throw new Error('sem git');
          },
        },
        '/x',
      ),
    ).toBeNull();
  });

  it('o briefing do hook põe as tarefas entre as regras e o handoff, dentro do bloco de dados', () => {
    const item = (path: string, type: string, title: string, content: string) => ({
      id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      path,
      type,
      title,
      scope: 'project:atlas',
      validity: 'current' as const,
      trust: 'medium',
      origin: 'agent:teste',
      edited_by: null,
      sources: [],
      content_kind: (type === 'task' ? 'excerpt' : 'note') as 'excerpt' | 'note',
      content,
    });
    const output: RecallOutput = {
      data_notice: DATA_NOTICE,
      session_handle: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      task: 'x',
      scope: null,
      rules: [item('memory/rules/r.md', 'rule', 'Regra', 'Nunca X.')],
      work: [item('work/atlas/t/t.md', 'task', 'Tarefa T', '## Estado\n\nNo meio.')],
      handoff: item('memory/handoffs/h.md', 'handoff', 'Handoff', 'Feito Y.'),
      handoff_seen: null,
      preferences: [],
      gotchas: [],
      memories: [],
      priority: ['rules', 'work', 'handoff', 'preferences', 'gotchas', 'memories'],
      budget_tokens: 100,
      used_tokens: 10,
      truncated: false,
      omitted: 0,
      next_step: '',
    };
    const { text, included } = renderHookBriefing(output, { nonce: 'n1', scopeNote: 'todos' });
    expect(included).toBe(3);
    const rules = text.indexOf('## Regras do usuário');
    const work = text.indexOf(
      '## Tarefas em andamento (área de trabalho work/: trabalho em curso, não é memória consolidada)',
    );
    expect(rules).toBeGreaterThan(text.indexOf('<cabecao-dados-n1>'));
    expect(work).toBeGreaterThan(rules);
    expect(text.indexOf('## Último handoff')).toBeGreaterThan(work);
  });

  it('status conta as tarefas abertas', async () => {
    const before = await m.cabecao(['status', '--brain', brain]);
    expect(before.stdout).toContain('Tarefas abertas na área de trabalho: 0\n');
    await twoTasks();
    const after = await m.cabecao(['status', '--brain', brain]);
    expect(after.stdout).toContain('Tarefas abertas na área de trabalho: 2 ("cabecao work list" mostra)');
    expect(parseJson(await m.cabecao(['status', '--brain', brain, '--json'])).data.work).toEqual({ open_tasks: 2 });
  });
});
