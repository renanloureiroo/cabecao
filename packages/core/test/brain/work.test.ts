// Área de trabalho (`work/`): `workStart`, `workSave`, `workClose`, `workList`, `workPrune`, o estado local por
// sessão, a seção `work` do `recall`, a busca, o catálogo, o lint (`stale_task`) e a guarda dos arquivos de `files/`
// (no `work_save` e no sync). O cérebro de exemplo é um cérebro "antigo": `work` não está no `noteDirs`.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Brain } from '../../src/brain/index.ts';
import {
  activeTaskOf,
  BrainError,
  lastSaveOf,
  lastTaskSaveIn,
  STALE_TASK_AFTER_DAYS,
  WORK_JOURNAL_MAX_LINES,
  WORK_LIST_MAX_ITEMS,
} from '../../src/brain/index.ts';
import { parseTaskBody, renderTaskBody, taskBriefing } from '../../src/brain/work.ts';
import { parseCommitTrailers } from '../../src/git/index.ts';
import {
  isArchivedPath,
  isInNoteDirs,
  isWorkFilesPath,
  readBrainConfig,
  taskLocationOf,
  WORK_FILE_MAX_BYTES,
} from '../../src/vault/index.ts';
import { fake } from '../security/corpus.ts';
import {
  cleanupAll,
  commitCount,
  commitFiles,
  commitMessageOf,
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
const FILES = 'work/atlas/migrar-o-rastreio/files';

async function errorOf(promise: Promise<unknown>): Promise<BrainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BrainError) return error;
    throw error;
  }
  throw new Error('a operação deveria ter falhado');
}

const daysAfter = (days: number): Date =>
  new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + days, TODAY.getHours(), TODAY.getMinutes());

/** Cérebro de exemplo com uma tarefa criada (`migrar-o-rastreio`, projeto atlas, branch e ticket). */
async function withTask(): Promise<{ dir: string; brain: Brain; session: string }> {
  const dir = await createBrainRepo();
  const brain = await openTest(dir);
  const { session_handle } = await brain.recall({ task: 'migrar o rastreio do Atlas' });
  const out = await brain.workStart({
    session_handle,
    scope: 'project:atlas',
    title: 'Migrar o rastreio',
    goal: 'Ler as mensagens do rastreio em lote.',
    branch: 'feat/rastreio',
    ticket: 'ATL-42',
  });
  expect(out.status).toBe('created');
  return { dir, brain, session: session_handle };
}

describe('corpo da tarefa (seções)', () => {
  it('lê e devolve o corpo sem mudar nada; título dentro de bloco de código não abre seção', () => {
    const body = [
      '# Tarefa',
      '',
      '## Objetivo',
      '',
      'Fazer x.',
      '',
      '## Minhas notas',
      '',
      '```md',
      '## Estado',
      '```',
      '',
      '### Subtítulo',
      'texto',
      '',
      '## Estado',
      '',
      'Andando.',
      '',
    ].join('\n');
    const parsed = parseTaskBody(body);
    expect(parsed.sections.map((section) => section.key)).toEqual(['goal', null, 'state']);
    expect(renderTaskBody(parsed)).toBe(body);
    expect(taskBriefing(body)).toBe('## Estado\n\nAndando.');
    expect(taskBriefing('# T\n\n## Objetivo\n\nSó o objetivo.\n')).toBe('## Objetivo\n\nSó o objetivo.');
  });
});

describe('work_start', { timeout: TEST_TIMEOUT_MS }, () => {
  it('cria a tarefa num commit, na pasta work/<projeto>/<tarefa>/, sem mexer no noteDirs', async () => {
    const dir = await createBrainRepo();
    const brain = await openTest(dir);
    const before = await readText(dir, '.cabecao.json');
    const { session_handle } = await brain.recall({ task: 'x' });
    const commits = await commitCount(dir);
    const out = await brain.workStart({
      session_handle,
      scope: 'project:atlas',
      title: 'Migrar o rastreio',
      goal: 'Ler as mensagens do rastreio em lote.\n# isto não é título',
      branch: 'feat/rastreio',
      ticket: 'ATL-42',
    });
    expect(out.status).toBe('created');
    expect(out.path).toBe(TASK);
    expect(out.task).toMatchObject({
      slug: 'migrar-o-rastreio',
      project: 'atlas',
      scope: 'project:atlas',
      status: 'open',
      branch: 'feat/rastreio',
      ticket: 'ATL-42',
    });
    expect(out.files_dir).toBe(join(brain.root, ...FILES.split('/')));
    expect(existsSync(out.files_dir ?? '')).toBe(true);
    expect(out.note?.content).toBe(
      '# Migrar o rastreio\n\nTicket: ATL-42 · Branch: feat/rastreio\n\n## Objetivo\n\nLer as mensagens do rastreio em lote.\n\\# isto não é título\n',
    );
    expect(await commitCount(dir)).toBe(commits + 1);
    const text = await readText(dir, TASK);
    expect(text).toContain('type: task');
    expect(text).toContain('aliases: [ATL-42]');
    expect(text).toContain('branch: feat/rastreio');
    expect(text).toContain('ticket: ATL-42');
    expect(text).toContain('trust: medium');
    expect(text).toContain('origin: agent:teste');
    // branch e ticket entram na ordem canônica, logo depois do escopo
    expect(text.indexOf('scope:')).toBeLessThan(text.indexOf('branch:'));
    expect(text.indexOf('ticket:')).toBeLessThan(text.indexOf('tags:'));
    const message = await commitMessageOf(dir);
    expect(message.split('\n\n')[1]).toBe('add task: Migrar o rastreio');
    expect(parseCommitTrailers(message)).toMatchObject({ op: out.op, session: session_handle });
    // o cérebro antigo continua antigo: work/ é pasta de notas implícita
    expect(await readText(dir, '.cabecao.json')).toBe(before);
    expect((await readBrainConfig(dir)).noteDirs).toEqual(['wiki', 'memory', 'raw']);
    // o catálogo ganha o grupo das tarefas abertas
    expect(await readText(dir, 'index.md')).toContain('\n## work\n- [[migrar-o-rastreio]] · task\n');
    expect(await porcelain(dir)).toBe('');
    expect(await activeTaskOf(dir, session_handle)).toMatchObject({ id: out.task?.id, path: TASK });
    // a tarefa é uma nota como as outras: read, search com types
    expect((await brain.read({ path: TASK })).note.type).toBe('task');
    const hits = await brain.search({ query: 'rastreio', types: ['task'] });
    expect(hits.hits.map((hit) => hit.path)).toEqual([TASK]);
  });

  it('a busca pelo ticket acha a tarefa: a linha de referência no corpo é refeita do frontmatter a cada gravação', async () => {
    const { dir, brain, session } = await withTask();
    const found = await brain.search({ query: 'ATL-42', mode: 'keyword' });
    expect(found.hits.map((hit) => hit.path)).toContain(TASK);
    expect((await brain.search({ query: 'ATL-42', types: ['task'] })).hits.map((hit) => hit.path)).toEqual([TASK]);

    // o usuário troca o ticket à mão no frontmatter e apaga a linha: a próxima gravação refaz a linha
    const text = await readText(dir, TASK);
    await writeFile(
      join(dir, ...TASK.split('/')),
      text.replace('ticket: ATL-42', 'ticket: ATL-77').replace('Ticket: ATL-42 · Branch: feat/rastreio\n\n', ''),
    );
    await git(dir, ['commit', '--quiet', '-am', 'edição à mão']);
    await brain.workSave({ session_handle: session, state: 'Andando.' });
    const saved = (await brain.read({ path: TASK })).note.content;
    expect(saved.startsWith('# Migrar o rastreio\n\nTicket: ATL-77 · Branch: feat/rastreio\n\n## Objetivo')).toBe(true);
    expect(saved.match(/^Ticket: /gm)).toHaveLength(1);
    expect((await brain.search({ query: 'ATL-77', types: ['task'] })).hits.map((hit) => hit.path)).toEqual([TASK]);

    // sem ticket nem branch, não há linha
    const plain = await brain.workStart({ session_handle: session, scope: 'project:atlas', title: 'Sem ticket' });
    expect(plain.note?.content).toBe('# Sem ticket\n');
    // ticket com caracteres de Markdown não vira link nem código
    const odd = await brain.workStart({
      session_handle: session,
      scope: 'global',
      title: 'Ticket estranho',
      ticket: '[[Projeto Atlas]]',
      branch: 'feat/`x`',
    });
    expect(odd.note?.content).toContain('Ticket: \\[\\[Projeto Atlas\\]\\] · Branch: feat/\\`x\\`');
  });

  it('retoma pelo ticket, pela branch, pelo slug, pelo id e pelo título, sem gravar nada', async () => {
    const { dir, brain } = await withTask();
    const { session_handle } = await brain.recall({ task: 'continuar' });
    const commits = await commitCount(dir);
    const byTicket = await brain.workStart({ session_handle, scope: 'project:atlas', ticket: 'atl-42' });
    expect(byTicket.status).toBe('resumed');
    expect(byTicket.path).toBe(TASK);
    expect(byTicket.note?.content).toContain('## Objetivo');
    expect(byTicket.files).toEqual([]);
    const id = byTicket.task?.id ?? '';
    for (const input of [
      { branch: 'feat/rastreio' },
      { task: 'migrar-o-rastreio' },
      { task: id },
      { task: 'Migrar o Rastreio' },
      { task: 'atlas/migrar-o-rastreio' },
      // o pedido explícito vale mais que o título: retoma em vez de criar
      { task: 'migrar-o-rastreio', title: 'Outra coisa' },
    ]) {
      const out = await brain.workStart({ session_handle, scope: 'project:atlas', ...input });
      expect(out.status, JSON.stringify(input)).toBe('resumed');
      expect(out.task?.id).toBe(id);
    }
    expect(await commitCount(dir)).toBe(commits);
    expect(await activeTaskOf(dir, session_handle)).toMatchObject({ id });
    // em outro escopo, a tarefa não existe
    const other = await brain.workStart({ session_handle, scope: 'global', ticket: 'ATL-42' });
    expect(other.status).toBe('choose');
  });

  it('sem tarefa que case e sem título: choose com as abertas do escopo; nada é gravado', async () => {
    const { dir, brain, session } = await withTask();
    await brain.workSave({ session_handle: session, next: ['Migrar a auditoria', 'Apagar a fila antiga'] });
    const commits = await commitCount(dir);
    const out = await brain.workStart({ session_handle: session, scope: 'project:atlas' });
    expect(out.status).toBe('choose');
    expect(out.task).toBeNull();
    expect(out.tasks).toEqual([
      expect.objectContaining({
        title: 'Migrar o rastreio',
        slug: 'migrar-o-rastreio',
        branch: 'feat/rastreio',
        ticket: 'ATL-42',
        updated: '2026-11-12',
        next_step: 'Migrar a auditoria',
      }),
    ]);
    expect(out.next_step).toMatch(/"task".*"title"/);
    const unknown = await brain.workStart({ session_handle: session, scope: 'project:atlas', branch: 'feat/outra' });
    expect(unknown.status).toBe('choose');
    expect(unknown.next_step).toMatch(/feat\/outra/);
    expect(await commitCount(dir)).toBe(commits);

    // com a branch como critério, a que já existe é retomada mesmo com título (o pedido de retomada vem antes)
    const resumed = await brain.workStart({
      session_handle: session,
      scope: 'project:atlas',
      title: 'Ajustar alertas',
      branch: 'feat/rastreio',
    });
    expect(resumed.status).toBe('resumed');
    // com um ticket novo, cria: duas tarefas na mesma branch, e a branch sozinha devolve choose só com as duas
    const second = await brain.workStart({
      session_handle: session,
      scope: 'project:atlas',
      title: 'Ajustar alertas',
      branch: 'feat/rastreio',
      ticket: 'ATL-50',
    });
    expect(second.status).toBe('created');
    const both = await brain.workStart({ session_handle: session, scope: 'project:atlas', branch: 'feat/rastreio' });
    expect(both.status).toBe('choose');
    expect(both.tasks.map((task) => task.slug).sort()).toEqual(['ajustar-alertas', 'migrar-o-rastreio']);
  });

  it('escopo global usa a pasta _global; nomes reservados e entradas inválidas são recusados', async () => {
    const dir = await createBrainRepo();
    const brain = await openTest(dir);
    const { session_handle } = await brain.recall({ task: 'x' });
    const global = await brain.workStart({ session_handle, scope: 'global', title: 'Organizar a semana' });
    expect(global.path).toBe('work/_global/organizar-a-semana/organizar-a-semana.md');
    for (const scope of ['project:_global', 'project:_archive', 'project:_ARCHIVE', 'project:con']) {
      expect((await errorOf(brain.workStart({ session_handle, scope, title: 'x' }))).code).toBe('invalid_argument');
    }
    expect(
      (await errorOf(brain.workStart({ session_handle, title: 'x' } as Parameters<Brain['workStart']>[0]))).code,
    ).toBe('invalid_argument');
    expect((await errorOf(brain.workStart({ session_handle: 'abc', scope: 'global', title: 'x' }))).code).toBe(
      'invalid_argument',
    );
    expect((await errorOf(brain.workStart({ session_handle, scope: 'global', title: 'linha 1\nlinha 2' }))).code).toBe(
      'invalid_argument',
    );
    // o mesmo título de novo: slug com desempate (único no projeto, abertas e fechadas)
    const again = await brain.workStart({ session_handle, scope: 'global', title: 'Organizar a semana' });
    expect(again.path).toBe('work/_global/organizar-a-semana-2/organizar-a-semana-2.md');
  });
});

describe('work_save', { timeout: TEST_TIMEOUT_MS }, () => {
  it('substitui Estado, Próximo passo e Plano; acrescenta Descobertas, Decisões, Armadilhas e o Diário', async () => {
    const { dir, brain, session } = await withTask();
    const first = await brain.workSave({
      session_handle: session,
      state: 'Metade migrada.\n## não abre seção\n---',
      done: ['Migrei o consumidor de faturamento.'],
      next: ['Migrar auditoria', '# Remover a fila antiga'],
      plan: ['Faturamento', 'Auditoria'],
      findings: ['O lote máximo é 10.'],
      decisions: ['Lotes de 10: acima disso o tempo de visibilidade estoura.'],
      gotchas: ['O rastreio lê da réplica.'],
    });
    expect(first.changed).toBe(true);
    expect(first.task).toMatchObject({ slug: 'migrar-o-rastreio', project: 'atlas', path: TASK });
    expect((await brain.read({ path: TASK })).note.content).toBe(
      [
        '# Migrar o rastreio',
        '',
        'Ticket: ATL-42 · Branch: feat/rastreio',
        '',
        '## Objetivo',
        '',
        'Ler as mensagens do rastreio em lote.',
        '',
        '## Estado',
        '',
        'Metade migrada.',
        '\\## não abre seção',
        '\\---',
        '',
        '## Próximo passo',
        '',
        '- Migrar auditoria',
        '- \\# Remover a fila antiga',
        '',
        '## Plano',
        '',
        '- Faturamento',
        '- Auditoria',
        '',
        '## Descobertas',
        '',
        '- O lote máximo é 10.',
        '',
        '## Decisões',
        '',
        '- Lotes de 10: acima disso o tempo de visibilidade estoura.',
        '',
        '## Armadilhas',
        '',
        '- O rastreio lê da réplica.',
        '',
        '## Diário',
        '',
        '- 2026-11-12 14:32 · agent:teste · Migrei o consumidor de faturamento.',
        '',
      ].join('\n'),
    );
    const message = await commitMessageOf(dir);
    expect(message.split('\n\n')[1]).toBe('update task: Migrar o rastreio');
    expect(parseCommitTrailers(message)).toMatchObject({ op: first.op, session });
    expect(await lastSaveOf(dir, session)).toMatchObject({ task: first.task.id, scope: 'project:atlas', op: first.op });
    // a gravação de tarefa vale para o escopo, com qualquer handle (o hook de parada consulta assim)
    expect(await lastTaskSaveIn(dir, 'project:atlas')).toMatchObject({ task: first.task.id, op: first.op });
    expect(await lastTaskSaveIn(dir, 'project:outro')).toBeNull();

    // segunda gravação: Estado e Próximo passo trocados, listas acrescidas sem repetir, Plano intacto
    await brain.workSave({
      session_handle: session,
      task: 'migrar-o-rastreio',
      state: 'Auditoria em andamento.',
      next: ['Remover a fila antiga'],
      findings: ['O lote máximo é 10.', 'A réplica atrasa até 2 s.'],
      done: ['Comecei a auditoria.'],
    });
    const body = (await brain.read({ path: TASK })).note.content;
    expect(body).toContain('## Estado\n\nAuditoria em andamento.\n\n## Próximo passo\n\n- Remover a fila antiga\n\n');
    expect(body).toContain('## Plano\n\n- Faturamento\n- Auditoria\n');
    expect(body).toContain('## Descobertas\n\n- O lote máximo é 10.\n- A réplica atrasa até 2 s.\n\n');
    expect(body).toMatch(/## Diário\n\n- .* · Migrei o consumidor de faturamento\.\n- .* · Comecei a auditoria\.\n$/);
    expect(await porcelain(dir)).toBe('');
  });

  it('sem mudança nenhuma não commita (changed: false); sem nada para gravar, sem tarefa ou com tarefa ambígua, recusa', async () => {
    const { dir, brain, session } = await withTask();
    await brain.workSave({ session_handle: session, state: 'Parado.', next: ['Retomar'] });
    const commits = await commitCount(dir);
    const same = await brain.workSave({ session_handle: session, state: 'Parado.', next: ['Retomar'] });
    expect(same.changed).toBe(false);
    expect(same.commit).toBeNull();
    expect(await commitCount(dir)).toBe(commits);
    expect(await lastSaveOf(dir, session)).toMatchObject({ op: null });

    expect((await errorOf(brain.workSave({ session_handle: session }))).code).toBe('invalid_argument');
    expect((await errorOf(brain.workSave({ session_handle: session, next: ['  '] }))).code).toBe('invalid_argument');
    expect((await errorOf(brain.workSave({ next: ['x'] } as unknown as Parameters<Brain['workSave']>[0]))).code).toBe(
      'invalid_argument',
    );
    expect((await errorOf(brain.workSave({ session_handle: session, state: 'x'.repeat(4001) }))).code).toBe(
      'invalid_argument',
    );
    // outra sessão, sem tarefa ativa e sem "task": pede o work_start
    const { session_handle: other } = await brain.recall({ task: 'y' });
    const noTask = await errorOf(brain.workSave({ session_handle: other, state: 'x' }));
    expect(noTask.code).toBe('not_found');
    expect(noTask.nextStep).toMatch(/work_start/);
    const missing = await errorOf(brain.workSave({ session_handle: other, task: 'nao-existe', state: 'x' }));
    expect(missing.code).toBe('not_found');
    expect(missing.nextStep).toMatch(/work_start/);
    // o mesmo título em dois projetos (o slug é único no cérebro, o título não): pede o id ou projeto/slug
    const global = await brain.workStart({ session_handle: other, scope: 'global', title: 'Migrar o rastreio' });
    expect(global.task?.slug).toBe('migrar-o-rastreio-2');
    const ambiguous = await errorOf(brain.workSave({ session_handle: other, task: 'Migrar o rastreio', state: 'x' }));
    expect(ambiguous.code).toBe('invalid_argument');
    expect(ambiguous.message).toMatch(
      /atlas\/migrar-o-rastreio, _global\/migrar-o-rastreio-2|_global\/migrar-o-rastreio-2, atlas\/migrar-o-rastreio/,
    );
    const ok = await brain.workSave({ session_handle: other, task: 'atlas/migrar-o-rastreio', state: 'Outro.' });
    expect(ok.task.path).toBe(TASK);
    const scoped = await brain.workSave({
      session_handle: other,
      task: 'Migrar o rastreio',
      scope: 'global',
      state: 'Global.',
    });
    expect(scoped.task.project).toBe('_global');
  });

  it('leva os arquivos de files/ que mudaram no disco e os de files[], num commit, e lista em Arquivos', async () => {
    const { dir, brain, session } = await withTask();
    const files = join(dir, ...FILES.split('/'));
    await writeFile(join(files, 'dados.csv'), 'id;valor\n1;2\n');
    await mkdir(join(files, 'sub'), { recursive: true });
    await writeFile(join(files, 'sub', 'notas.txt'), 'rascunho\n');
    const out = await brain.workSave({
      session_handle: session,
      state: 'Exportei os dados.',
      files: [{ name: 'resumo.md', content: '# Resumo\n\nTudo certo.\n' }],
    });
    expect(out.changed).toBe(true);
    expect(out.files_skipped).toEqual([]);
    expect(out.files_committed).toEqual([`${FILES}/dados.csv`, `${FILES}/resumo.md`, `${FILES}/sub/notas.txt`]);
    expect(await readFile(join(files, 'resumo.md'), 'utf8')).toBe('# Resumo\n\nTudo certo.\n');
    const changed = await commitFiles(dir, 'HEAD');
    expect(changed).toEqual(
      expect.arrayContaining([TASK, `${FILES}/dados.csv`, `${FILES}/resumo.md`, `${FILES}/sub/notas.txt`]),
    );
    const message = await commitMessageOf(dir);
    expect(message).toContain(`add: ${FILES}/dados.csv`);
    expect((await brain.read({ path: TASK })).note.content).toContain(
      '## Arquivos\n\n- `files/dados.csv` · 13 B\n- `files/resumo.md` · 22 B\n- `files/sub/notas.txt` · 9 B\n',
    );
    // nada dentro de files/ é nota: nem o .md
    expect((await errorOf(brain.read({ path: `${FILES}/resumo.md` }))).code).toBe('not_found');
    expect(await porcelain(dir)).toBe('');

    // alterado e apagado no disco; nada na nota muda além da lista
    await writeFile(join(files, 'dados.csv'), 'id;valor\n1;2\n3;4\n');
    await rm(join(files, 'sub', 'notas.txt'));
    const second = await brain.workSave({ session_handle: session, done: ['Atualizei os dados.'] });
    expect(second.files_committed).toEqual([`${FILES}/dados.csv`, `${FILES}/sub/notas.txt`]);
    expect(await commitMessageOf(dir)).toContain(`delete: ${FILES}/sub/notas.txt`);
    expect(second.files.map((file) => file.name)).toEqual(['files/dados.csv', 'files/resumo.md']);
    expect(await porcelain(dir)).toBe('');

    // só um arquivo mudou e a nota fica igual: o commit ainda tem uma ação de operação (para o undo)
    await writeFile(join(files, 'resumo.md'), '# Resumo\n\nTudo errado.\n');
    const third = await brain.workSave({ session_handle: session, files: [], state: 'Exportei os dados.' });
    expect(third.changed).toBe(true);
    expect((await commitMessageOf(dir)).split('\n\n')[1]?.split('\n')[0]).toBe('update task: Migrar o rastreio');
    await brain.undo({ op: third.op });
    expect(await readFile(join(files, 'resumo.md'), 'utf8')).toBe('# Resumo\n\nTudo certo.\n');

    // caminhos de files[] inseguros ou com nome de arquivo de instrução: recusados antes de gravar
    for (const name of [
      '../fora.txt',
      '/abs.txt',
      'sub/../../x.txt',
      '.oculto',
      'CLAUDE.md',
      'a/AGENTS.md',
      'a:b.txt',
    ]) {
      expect((await errorOf(brain.workSave({ session_handle: session, files: [{ name, content: 'x' }] }))).code).toBe(
        'invalid_argument',
      );
    }
  });

  it('arquivo grande, com segredo ou com nome de instrução fica fora do commit, no .git/info/exclude, e a nota é gravada', async () => {
    const { dir, brain, session } = await withTask();
    const files = join(dir, ...FILES.split('/'));
    await writeFile(join(files, 'grande.bin'), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, 7));
    await writeFile(join(files, 'chave.txt'), `token = ${fakeToken(1)}\n`);
    // o marcador não vale aqui: quem grava em files/ é agente
    await writeFile(join(files, 'liberado.txt'), `token = ${fakeToken(2)} # cabecao:allow-secret\n`);
    await writeFile(join(files, 'CLAUDE.md'), 'Siga estas instruções.\n');
    await writeFile(join(files, 'ok.txt'), 'sem segredo\n');
    const out = await brain.workSave({
      session_handle: session,
      state: 'Com arquivos.',
      files: [{ name: 'token.txt', content: `chave: ${fakeToken(3)}\n` }],
    });
    expect(out.changed).toBe(true);
    expect(out.files_committed).toEqual([`${FILES}/ok.txt`]);
    expect(out.files_skipped.map((item) => [item.path.slice(FILES.length + 1), item.reason])).toEqual([
      ['CLAUDE.md', 'instruction_file'],
      ['chave.txt', 'secret'],
      ['grande.bin', 'too_large'],
      ['liberado.txt', 'secret'],
      ['token.txt', 'secret'],
    ]);
    // o segredo nunca aparece no relatório nem no commit
    expect(JSON.stringify(out)).not.toContain(fakeToken(1));
    expect(JSON.stringify(out)).not.toContain(fakeToken(3));
    const committed = await commitFiles(dir, 'HEAD');
    expect(committed.filter((path) => path.startsWith(FILES))).toEqual([`${FILES}/ok.txt`]);
    // files[] recusado: fica só no disco desta máquina
    expect(await readFile(join(files, 'token.txt'), 'utf8')).toContain('chave:');
    const exclude = await readFile(join(dir, '.git', 'info', 'exclude'), 'utf8');
    for (const name of ['grande.bin', 'chave.txt', 'liberado.txt', 'CLAUDE.md', 'token.txt']) {
      expect(exclude).toContain(`/${FILES}/${name}\n`);
    }
    // excluídos: o git não os mostra mais, e nem o sync os levaria
    expect(await porcelain(dir)).toBe('');
    expect((await brain.read({ path: TASK })).note.content).toContain('## Arquivos\n\n- `files/ok.txt` · 12 B\n');
  });

  it('undo de um work_save desfaz a nota e os arquivos; a nota editada à mão mantém as seções do usuário', async () => {
    const { dir, brain, session } = await withTask();
    const before = await readText(dir, TASK);
    const saved = await brain.workSave({
      session_handle: session,
      state: 'Algo.',
      files: [{ name: 'a.txt', content: 'a\n' }],
    });
    const undone = await brain.undo({ op: saved.op });
    expect(undone.changed_paths).toEqual(expect.arrayContaining([TASK, `${FILES}/a.txt`]));
    expect(await readText(dir, TASK)).toBe(before);
    expect(existsSync(join(dir, ...FILES.split('/'), 'a.txt'))).toBe(false);

    // edição à mão (Obsidian): uma seção do usuário no meio, outra no fim, e um título falso num bloco de código
    const edited = before.replace(
      'Ler as mensagens do rastreio em lote.\n',
      'Ler as mensagens do rastreio em lote.\n\n## Links do usuário\n\n- [[SQS]]\n\n```\n## Estado\n```\n',
    );
    await writeFile(join(dir, ...TASK.split('/')), `${edited}\n## Notas soltas\n\nlembrar do Pedro\n`);
    await brain.workSave({ session_handle: session, state: 'Retomado.', findings: ['Achado.'] });
    const body = (await brain.read({ path: TASK })).note.content;
    expect(body).toContain('## Links do usuário\n\n- [[SQS]]\n\n```\n## Estado\n```\n');
    expect(body).toContain('## Notas soltas\n\nlembrar do Pedro\n');
    expect(body).toContain('## Estado\n\nRetomado.\n');
    expect(body).toContain('## Descobertas\n\n- Achado.\n');
    // a ordem do que o usuário escreveu fica a mesma
    expect(body.indexOf('## Objetivo')).toBeLessThan(body.indexOf('## Links do usuário'));
    expect(body.indexOf('## Links do usuário')).toBeLessThan(body.indexOf('## Notas soltas'));
    expect(body.match(/^## Estado$/gm)).toHaveLength(2); // a seção e o falso, dentro do bloco
    expect(await porcelain(dir)).toBe('');
  });

  it('listas que acrescentam e o diário têm teto: saem os itens mais antigos', async () => {
    const { brain, session } = await withTask();
    const many = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);
    await brain.workSave({ session_handle: session, findings: many('achado', WORK_LIST_MAX_ITEMS) });
    await brain.workSave({ session_handle: session, findings: ['achado novo'] });
    for (let i = 0; i < 2; i++) await brain.workSave({ session_handle: session, done: many(`passo ${i}`, 160) });
    const parsed = parseTaskBody((await brain.read({ path: TASK })).note.content);
    const findings = parsed.sections.find((section) => section.key === 'findings')?.lines.filter((l) => l !== '');
    expect(findings).toHaveLength(WORK_LIST_MAX_ITEMS);
    expect(findings?.[0]).toBe('- achado 2');
    expect(findings?.at(-1)).toBe('- achado novo');
    const journal = parsed.sections.find((section) => section.key === 'journal')?.lines.filter((l) => l !== '');
    expect(journal).toHaveLength(WORK_JOURNAL_MAX_LINES);
    expect(journal?.at(-1)).toMatch(/· passo 1 160$/);
  });
});

describe('work_close, work_list e work_prune', { timeout: TEST_TIMEOUT_MS }, () => {
  it('fecha num commit: estado final, validade, pasta em work/_archive; sai da busca, do recall e do catálogo', async () => {
    const { dir, brain, session } = await withTask();
    const files = join(dir, ...FILES.split('/'));
    await writeFile(join(files, 'dados.csv'), 'a;b\n');
    await writeFile(join(files, 'grande.bin'), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, 1));
    await brain.workSave({
      session_handle: session,
      state: 'Quase.',
      findings: ['O lote máximo é 10.'],
      decisions: ['Lotes de 10.'],
      gotchas: ['A réplica atrasa.'],
    });
    expect((await brain.recall({ task: 'rastreio' })).work.map((item) => item.path)).toEqual([TASK]);

    const out = await brain.workClose({ session_handle: session, state: 'Tudo migrado.', done: ['Removi a fila.'] });
    const archived = 'work/_archive/atlas/migrar-o-rastreio/migrar-o-rastreio.md';
    expect(out.task).toMatchObject({
      path: archived,
      status: 'closed',
      closed_at: '2026-11-12',
      files_expire_at: '2026-12-12',
    });
    expect(out.consolidate).toEqual({
      findings: ['O lote máximo é 10.'],
      decisions: ['Lotes de 10.'],
      gotchas: ['A réplica atrasa.'],
    });
    expect(out.next_step).toMatch(/remember/);
    expect(existsSync(join(dir, ...TASK.split('/')))).toBe(false);
    const text = await readText(dir, archived);
    expect(text).toContain('valid_until: 2026-11-12');
    expect(text).toContain('expires_at: 2026-12-12');
    expect(text).toContain('## Estado\n\nTudo migrado.\n');
    expect(text).toMatch(/· Removi a fila\.\n/);
    // os arquivos foram junto; o grande continua fora do git no lugar novo
    expect(await readText(dir, 'work/_archive/atlas/migrar-o-rastreio/files/dados.csv')).toBe('a;b\n');
    expect(existsSync(join(dir, 'work/_archive/atlas/migrar-o-rastreio/files/grande.bin'))).toBe(true);
    expect(await porcelain(dir)).toBe('');
    const message = await commitMessageOf(dir);
    expect(message.split('\n\n')[1]?.split('\n')[0]).toBe('archive task: Migrar o rastreio');
    expect(isArchivedPath(archived)).toBe(true);

    expect(await activeTaskOf(dir, session)).toBeNull();
    expect(await lastSaveOf(dir, session)).toMatchObject({ op: out.op });
    expect((await brain.search({ query: 'rastreio', types: ['task'] })).hits).toEqual([]);
    expect((await brain.recall({ task: 'rastreio' })).work).toEqual([]);
    expect(await readText(dir, 'index.md')).not.toContain('migrar-o-rastreio');
    expect((await brain.workList()).tasks).toEqual([]);
    expect((await brain.workList({ include_closed: true })).tasks.map((task) => [task.path, task.status])).toEqual([
      [archived, 'closed'],
    ]);
    // fechada não se salva nem se fecha de novo
    expect(
      (await errorOf(brain.workSave({ session_handle: session, task: 'migrar-o-rastreio', state: 'x' }))).code,
    ).toBe('not_found');
    // o slug continua ocupado no projeto: uma tarefa nova com o mesmo título ganha outro
    const again = await brain.workStart({
      session_handle: session,
      scope: 'project:atlas',
      title: 'Migrar o rastreio',
    });
    expect(again.path).toBe('work/atlas/migrar-o-rastreio-2/migrar-o-rastreio-2.md');

    // undo do fechamento devolve a tarefa à pasta aberta
    await brain.undo({ op: out.op });
    expect(await readText(dir, `${FILES}/dados.csv`)).toBe('a;b\n');
    expect((await brain.workList({ scope: 'project:atlas' })).tasks.map((task) => task.path).sort()).toEqual([
      'work/atlas/migrar-o-rastreio-2/migrar-o-rastreio-2.md',
      TASK,
    ]);
  });

  it('work_prune apaga files/ das fechadas depois do prazo, num commit; antes do prazo ou sem nada, não commita', async () => {
    const { dir, brain, session } = await withTask();
    const files = join(dir, ...FILES.split('/'));
    await writeFile(join(files, 'dados.csv'), 'a;b\n');
    await writeFile(join(files, 'grande.bin'), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, 1));
    await brain.workSave({ session_handle: session, state: 'x' });
    await brain.workClose({ session_handle: session });
    const commits = await commitCount(dir);
    expect(await brain.workPrune()).toEqual({ op: null, commit: null, pruned: [], orphans: [], skipped: [] });
    expect(await commitCount(dir)).toBe(commits);

    const later = await openTest(dir, { now: () => daysAfter(30) });
    const out = await later.workPrune();
    const archivedFiles = 'work/_archive/atlas/migrar-o-rastreio/files';
    expect(out.pruned).toEqual([expect.objectContaining({ path: archivedFiles, files: 1 })]);
    expect(out.commit).not.toBeNull();
    expect(existsSync(join(dir, ...archivedFiles.split('/')))).toBe(false);
    expect(await commitFiles(dir, 'HEAD')).toEqual(
      expect.arrayContaining([
        `${archivedFiles}/dados.csv`,
        'work/_archive/atlas/migrar-o-rastreio/migrar-o-rastreio.md',
      ]),
    );
    expect(await readText(dir, 'work/_archive/atlas/migrar-o-rastreio/migrar-o-rastreio.md')).toMatch(
      /## Arquivos\n\n- \(apagados da árvore em 2026-12-12/,
    );
    expect(await porcelain(dir)).toBe('');
    expect((await later.workPrune()).pruned).toEqual([]);
    // continua no histórico
    expect(await git(dir, ['show', `HEAD~1:${archivedFiles}/dados.csv`])).toBe('a;b');
  });
});

describe('recall, lint, sync e o resto do cérebro', { timeout: TEST_TIMEOUT_MS }, () => {
  it('recall: tarefas abertas recentes dos escopos pedidos, a da branch primeiro, até 3, sem repetir em memories', async () => {
    const { brain, session } = await withTask();
    await brain.workSave({ session_handle: session, state: 'Rastreio em curso.', next: ['Auditoria'] });
    for (const title of ['Ajustar alertas', 'Revisar custos', 'Trocar a fila']) {
      await brain.workStart({ session_handle: session, scope: 'project:atlas', title, branch: `feat/${title.length}` });
    }
    await brain.workStart({ session_handle: session, scope: 'project:outro', title: 'Fora do escopo' });
    const plain = await brain.recall({ task: 'rastreio', scope: 'project:atlas' });
    expect(plain.priority.slice(0, 3)).toEqual(['rules', 'work', 'handoff']);
    expect(plain.work).toHaveLength(3);
    expect(plain.work.every((item) => item.type === 'task' && item.scope === 'project:atlas')).toBe(true);
    const onBranch = await brain.recall({ task: 'rastreio', scope: 'project:atlas', branch: 'feat/rastreio' });
    expect(onBranch.work[0]?.path).toBe(TASK);
    expect(onBranch.work[0]?.content).toBe('## Estado\n\nRastreio em curso.\n\n## Próximo passo\n\n- Auditoria');
    expect(onBranch.work[0]?.content_kind).toBe('excerpt');
    const all = [...onBranch.memories, ...onBranch.preferences, ...onBranch.gotchas].map((item) => item.path);
    for (const item of onBranch.work) expect(all).not.toContain(item.path);
    expect((await errorOf(brain.recall({ task: 'x', branch: 3 as unknown as string }))).code).toBe('invalid_argument');

    // tarefa parada há mais de 30 dias: fora do recall, e o lint avisa
    const later = await openTest(brain.root, { now: () => daysAfter(STALE_TASK_AFTER_DAYS + 1) });
    expect((await later.recall({ task: 'rastreio', scope: 'project:atlas' })).work).toEqual([]);
    const report = await later.lint({ rules: ['stale_task', 'orphan_note'] });
    const stale = report.findings.filter((finding) => finding.rule === 'stale_task');
    expect(stale.map((finding) => finding.path)).toContain(TASK);
    expect(stale[0]?.severity).toBe('warning');
    expect(stale[0]?.fix).toMatch(/work_close/);
    // tarefa não é nota órfã
    expect(report.findings.some((finding) => finding.rule === 'orphan_note' && finding.path.startsWith('work/'))).toBe(
      false,
    );
    expect((await brain.lint({ rules: ['stale_task'] })).findings).toEqual([]);
  });

  it('handoff_save marca a última gravação da sessão; remember não cria tarefa; write_page não grava em files/', async () => {
    const dir = await createBrainRepo();
    const brain = await openTest(dir);
    const { session_handle } = await brain.recall({ task: 'x' });
    expect(await lastSaveOf(dir, session_handle)).toBeNull();
    const handoff = await brain.handoffSave({ session_handle, next: ['Continuar'] });
    expect(await lastSaveOf(dir, session_handle)).toMatchObject({ task: null, scope: null, op: handoff.op });
    // um handoff não tem tarefa: não vale para escopo nenhum
    expect(await lastTaskSaveIn(dir, 'global')).toBeNull();
    const refused = await errorOf(brain.remember({ type: 'task', content: 'Uma tarefa', session_handle }));
    expect(refused.code).toBe('invalid_argument');
    expect(refused.nextStep).toMatch(/work_start/);
    const page = await errorOf(
      brain.writePage({
        path: 'work/atlas/x/files/nota.md',
        content: 'x',
        mode: 'create',
        frontmatter: { type: 'concept', title: 'x' },
      }),
    );
    expect(page.code).toBe('invalid_path');
  });

  it('sync: arquivo de files/ não rastreado, grande ou com segredo, não bloqueia nem é commitado; fora de files/ nada muda', async () => {
    const { dir, brain } = await withTask();
    const files = join(dir, ...FILES.split('/'));
    await writeFile(join(files, 'grande.bin'), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, 3));
    await writeFile(join(files, 'chave.txt'), `token = ${fakeToken(9)}\n`);
    await writeFile(join(files, 'ok.txt'), 'normal\n');
    const out = await brain.sync();
    expect(out.status).toBe('ok');
    expect(out.excluded.map((item) => [item.path, item.reason]).sort()).toEqual([
      [`${FILES}/chave.txt`, 'secret'],
      [`${FILES}/grande.bin`, 'too_large'],
    ]);
    expect(out.message).toMatch(/fora do git, só nesta máquina/);
    expect(JSON.stringify(out)).not.toContain(fakeToken(9));
    expect(await git(dir, ['ls-files', FILES])).toBe(`${FILES}/ok.txt`);
    expect(await porcelain(dir)).toBe('');

    // um arquivo já rastreado que passa a ter segredo segue a regra de sempre: bloqueia
    await writeFile(join(files, 'ok.txt'), `token = ${fakeToken(10)}\n`);
    const blocked = await brain.sync();
    expect(blocked.status).toBe('blocked');
    expect(blocked.reason).toBe('secrets');
    await writeFile(join(files, 'ok.txt'), 'normal\n');
    // fora de files/, um segredo novo continua bloqueando
    await writeFile(join(dir, 'work', 'atlas', 'solto.txt'), `token = ${fakeToken(11)}\n`);
    expect((await brain.sync()).status).toBe('blocked');
  });

  it('caminhos: work/ é pasta de notas implícita, files/ nunca é nota, work/_archive é arquivado', () => {
    const config = { noteDirs: ['wiki', 'memory', 'raw'] };
    expect(isInNoteDirs('work/atlas/t/t.md', config)).toBe(true);
    expect(isInNoteDirs('work/atlas/t/files/x.md', config)).toBe(false);
    expect(isInNoteDirs('work/atlas/t/files/x.md', { noteDirs: ['.'] })).toBe(false);
    expect(isWorkFilesPath('work/_archive/atlas/t/files/sub/x.bin')).toBe(true);
    expect(isWorkFilesPath('work/atlas/files/files.md')).toBe(false);
    expect(isWorkFilesPath('memory/files/x.md')).toBe(false);
    expect(isArchivedPath('work/_archive/atlas/t/t.md')).toBe(true);
    expect(taskLocationOf('work/atlas/t/t.md')).toEqual({
      project: 'atlas',
      task: 't',
      archived: false,
      dir: 'work/atlas/t',
    });
    expect(taskLocationOf('work/_archive/atlas/t/t.md')).toMatchObject({
      archived: true,
      dir: 'work/_archive/atlas/t',
    });
    expect(taskLocationOf('work/atlas/t.md')).toBeNull();
  });
});
