// `cabecao work`: a área de trabalho (`work/<projeto>/<tarefa>/`) pela linha de comando. `start`, `save` e `close`
// espelham as tools `work_start`, `work_save` e `work_close` (mesmos campos, mesmos limites, conferidos com os mesmos
// esquemas de entrada); `list` só lê; `prune` apaga da árvore os arquivos das tarefas fechadas cujo prazo passou (o
// `cabecao sync` também faz isso, antes de sincronizar).
import type {
  WorkCloseInput,
  WorkCloseOutput,
  WorkFileSkipped,
  WorkListOutput,
  WorkPruneOutput,
  WorkSaveInput,
  WorkSaveOutput,
  WorkStartInput,
  WorkStartOutput,
  WorkTaskSummary,
} from '@cabecao/core';
import { MAX_WORK_LIST_LIMIT } from '@cabecao/core';
import { workCloseInput, workSaveInput, workStartInput } from '@cabecao/server/input-schemas';
import { resolveBrain, withBrain } from '../brain.ts';
import { UsageError } from '../errors.ts';
import { checkInput, listOption, readJsonInput, stringOption } from '../memory.ts';
import { didYouMean } from '../suggest.ts';
import { formatBytes, indent, plural } from '../text.ts';
import type { CommandContext, CommandResult } from '../types.ts';

export const WORK_ACTIONS = ['start', 'save', 'close', 'list', 'prune'] as const;
type WorkAction = (typeof WORK_ACTIONS)[number];

/** Opções de cada ação (as globais, como `--json` e `--brain`, valem em todas). */
const OPTIONS_OF: Readonly<Record<WorkAction, readonly string[]>> = {
  start: ['session', 'scope', 'task', 'title', 'goal', 'branch', 'ticket', 'json-input'],
  save: ['session', 'task', 'scope', 'state', 'done', 'next', 'plan', 'finding', 'decision', 'gotcha', 'json-input'],
  close: ['session', 'task', 'scope', 'state', 'done', 'json-input'],
  list: ['scope', 'closed', 'limit'],
  prune: ['session'],
};

/** Opção de texto → campo da tool. */
const TEXTS: Readonly<Record<string, string>> = {
  scope: 'scope',
  task: 'task',
  title: 'title',
  goal: 'goal',
  branch: 'branch',
  ticket: 'ticket',
  state: 'state',
};

/** Opção repetível → campo de lista da tool. */
const LISTS: Readonly<Record<string, string>> = {
  done: 'done',
  next: 'next',
  plan: 'plan',
  finding: 'findings',
  decision: 'decisions',
  gotcha: 'gotchas',
};

/** Todas as opções do comando (para dizer qual não vale na ação). */
const ALL_OPTIONS = [...new Set(Object.values(OPTIONS_OF).flat())];

function checkOptions(ctx: CommandContext, action: WorkAction): void {
  const allowed = OPTIONS_OF[action];
  const wrong = ALL_OPTIONS.filter((option) => !allowed.includes(option) && ctx.values[option] !== undefined);
  if (wrong.length > 0) {
    throw new UsageError(`${wrong.map((option) => `--${option}`).join(', ')} não vale com "work ${action}"`);
  }
}

/** A entrada de `start`, `save` e `close`: as opções, ou o JSON de `--json-input` com os campos da tool. */
async function toolInput(ctx: CommandContext, action: 'start' | 'save' | 'close'): Promise<Record<string, unknown>> {
  if (ctx.values['json-input'] === true) {
    const given = OPTIONS_OF[action].filter((option) => option !== 'json-input' && ctx.values[option] !== undefined);
    if (given.length > 0) {
      throw new UsageError(
        `com --json-input, todos os campos vêm no JSON; tire ${given.map((option) => `--${option}`).join(', ')}`,
      );
    }
    return readJsonInput(ctx);
  }
  const session = stringOption(ctx, 'session');
  if (session === undefined) {
    throw new UsageError(`informe a sessão: cabecao work ${action} --session <session_handle do recall>`);
  }
  const input: Record<string, unknown> = { session_handle: session };
  for (const option of OPTIONS_OF[action]) {
    const text = TEXTS[option];
    if (text !== undefined) {
      const value = stringOption(ctx, option);
      if (value !== undefined) input[text] = value;
    }
    const list = LISTS[option];
    if (list !== undefined) {
      const items = listOption(ctx, option);
      if (items !== undefined) input[list] = items;
    }
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------------------
// Texto

const short = (sha: string | null): string => sha?.slice(0, 10) ?? '-';

/** Uma tarefa numa linha: título, onde está e o que a liga a uma branch ou ticket. */
function taskLine(task: WorkTaskSummary): string {
  const parts = [`${task.project}/${task.slug}`];
  if (task.status === 'closed') parts.push(`fechada em ${task.closed_at ?? '?'}`);
  if (task.branch !== null) parts.push(`branch ${task.branch}`);
  if (task.ticket !== null) parts.push(`ticket ${task.ticket}`);
  if (task.updated !== null) parts.push(`atualizada em ${task.updated}`);
  const lines = [`- ${task.title}  (${parts.join(' · ')})`];
  if (task.next_step !== null) lines.push(`    próximo passo: ${task.next_step}`);
  return lines.join('\n');
}

const SKIP_TEXT: Readonly<Record<WorkFileSkipped['reason'], string>> = {
  too_large: 'grande demais',
  secret: 'possível segredo',
  instruction_file: 'nome de arquivo de instrução de cliente de IA',
  binary: 'binário que não é mídia',
  invalid_name: 'caractere de controle no nome',
  ignored: 'ignorado por uma regra do git do usuário',
  unreadable: 'não deu para ler',
};

/** O caminho numa linha só: um caractere de controle no nome aparece escapado (`\n`), nunca como quebra de linha. */
const printable = (path: string): string => JSON.stringify(path).slice(1, -1);

/** O motivo e o detalhe, sem repetir o rótulo quando o detalhe já começa por ele (`possível segredo (linha 1: ...)`). */
const reasonText = (item: WorkFileSkipped): string =>
  item.detail.startsWith(SKIP_TEXT[item.reason]) ? item.detail : `${SKIP_TEXT[item.reason]} (${item.detail})`;

function skippedLines(skipped: readonly WorkFileSkipped[]): string[] {
  if (skipped.length === 0) return [];
  return [
    'Fora do commit:',
    ...skipped.map(
      (item) =>
        `  ${printable(item.path)}: ${reasonText(item)} · ${item.on_disk ? 'só no disco desta máquina' : 'não gravado; ficou a versão anterior'}`,
    ),
  ];
}

export function workStartText(output: WorkStartOutput): string {
  const lines: string[] = [];
  const task = output.task;
  if (output.status === 'choose' || task === null) {
    lines.push('Nenhuma tarefa foi retomada nem criada.');
    if (output.tasks.length > 0) {
      lines.push(`Tarefas abertas (${output.tasks.length}):`, ...output.tasks.map(taskLine));
    }
  } else {
    lines.push(
      output.status === 'created'
        ? `Tarefa criada: ${task.title} (${output.path ?? task.path}; commit ${short(output.commit)}, operação ${output.op ?? '-'}).`
        : `Tarefa retomada: ${task.title} (${output.path ?? task.path}); nada foi gravado.`,
    );
    const refs = [
      ...(task.branch === null ? [] : [`branch ${task.branch}`]),
      ...(task.ticket === null ? [] : [`ticket ${task.ticket}`]),
    ];
    if (refs.length > 0) lines.push(`Ligada a: ${refs.join(' · ')}`);
    lines.push(`Pasta dos arquivos temporários: ${output.files_dir ?? '-'}`);
    if (output.files.length > 0) {
      lines.push(`Arquivos (${output.files.length + output.files_truncated}):`);
      for (const file of output.files) lines.push(`  ${file.name} · ${formatBytes(file.bytes)}`);
      if (output.files_truncated > 0) lines.push(`  e mais ${output.files_truncated}`);
    }
    if (output.note !== null) {
      lines.push(`Aviso: ${output.data_notice}`, '', indent(output.note.content.trimEnd(), '    '), '');
    }
  }
  for (const warning of output.warnings) lines.push(`Aviso: ${warning.message}`);
  lines.push(`Próximo passo: ${output.next_step}`);
  return lines.join('\n');
}

export function workSaveText(output: WorkSaveOutput): string {
  const lines = [
    output.changed
      ? `Andamento gravado: ${output.task.path} (commit ${short(output.commit)}, operação ${output.op}).`
      : `Nada mudou em ${output.task.path}; nada foi gravado.`,
  ];
  if (output.files_committed.length > 0) {
    lines.push('Arquivos no commit:', ...output.files_committed.map((path) => `  ${path}`));
  }
  lines.push(...skippedLines(output.files_skipped));
  for (const warning of output.warnings) lines.push(`Aviso: ${warning.message}`);
  lines.push(`Próximo passo: ${output.next_step}`);
  return lines.join('\n');
}

export function workCloseText(output: WorkCloseOutput): string {
  const lines = [
    `Tarefa fechada: ${output.task.title}, arquivada em ${output.task.path} (commit ${short(output.commit)}, operação ${output.op}).`,
    `Os arquivos de files/ saem da árvore depois de ${output.task.files_expire_at ?? '?'} (continuam no histórico do git).`,
  ];
  lines.push(...skippedLines(output.files_skipped));
  const groups = [
    ['Descobertas', output.consolidate.findings],
    ['Decisões', output.consolidate.decisions],
    ['Armadilhas', output.consolidate.gotchas],
  ] as const;
  if (groups.some(([, items]) => items.length > 0)) {
    lines.push(`Aviso: ${output.data_notice}`, 'O que a tarefa juntou:');
    for (const [title, items] of groups) {
      if (items.length === 0) continue;
      lines.push(`  ${title}:`, ...items.map((item) => `    - ${item}`));
    }
  }
  for (const warning of output.warnings) lines.push(`Aviso: ${warning.message}`);
  lines.push(`Próximo passo: ${output.next_step}`);
  return lines.join('\n');
}

export function workListText(output: WorkListOutput, closed: boolean): string {
  if (output.total === 0) return closed ? 'Nenhuma tarefa na área de trabalho.' : 'Nenhuma tarefa aberta.';
  const lines = [
    `${closed ? 'Tarefas, abertas e fechadas' : 'Tarefas abertas'} (${output.total}), as mais recentes primeiro:`,
    ...output.tasks.map(taskLine),
  ];
  if (output.truncated) {
    lines.push(
      `Mostrando ${output.tasks.length} de ${output.total}; aumente com --limit (até ${MAX_WORK_LIST_LIMIT}).`,
    );
  }
  return lines.join('\n');
}

export function workPruneText(output: WorkPruneOutput): string {
  const lines: string[] = [];
  if (output.pruned.length === 0) lines.push('Nada a apagar: nenhuma tarefa fechada com arquivos vencidos.');
  else {
    lines.push(
      `Arquivos de ${plural(output.pruned.length, 'tarefa fechada apagados', 'tarefas fechadas apagados')} da árvore (continuam no histórico do git; commit ${short(output.commit)}, operação ${output.op ?? '-'}):`,
      ...output.pruned.map((item) => `  ${item.path} (${plural(item.files, 'arquivo', 'arquivos')} no git)`),
    );
  }
  if (output.orphans.length > 0) {
    lines.push(
      'Pastas files/ sem tarefa no arquivo morto (sobra de um undo de work_close), apagadas do disco:',
      ...output.orphans.map((path) => `  ${path}`),
    );
  }
  if (output.skipped.length > 0) {
    lines.push('Puladas (as outras foram limpas):', ...output.skipped.map((item) => `  ${item.path}: ${item.reason}`));
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Ações

function limitOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || limit < 1 || limit > MAX_WORK_LIST_LIMIT) {
    throw new UsageError(`--limit deveria ser um número de 1 a ${MAX_WORK_LIST_LIMIT}`);
  }
  return limit;
}

export async function run(ctx: CommandContext): Promise<CommandResult> {
  const [action, ...extra] = ctx.positionals;
  if (action === undefined) throw new UsageError(`diga o que fazer: ${WORK_ACTIONS.join(', ')}`);
  if (!(WORK_ACTIONS as readonly string[]).includes(action)) {
    throw new UsageError(
      `ação desconhecida: ${action} (use ${WORK_ACTIONS.join(', ')}).${didYouMean(action, WORK_ACTIONS, 'work ')}`,
    );
  }
  if (extra.length > 0) throw new UsageError(`argumento a mais: ${extra.join(' ')}`);
  const which = action as WorkAction;
  checkOptions(ctx, which);
  switch (which) {
    case 'start': {
      const input = checkInput(workStartInput, await toolInput(ctx, 'start'), 'work_start') as WorkStartInput;
      const root = await resolveBrain(ctx);
      const output = await withBrain(ctx, root, (brain) => brain.workStart(input));
      return { data: output, text: workStartText(output) };
    }
    case 'save': {
      const input = checkInput(workSaveInput, await toolInput(ctx, 'save'), 'work_save') as WorkSaveInput;
      const root = await resolveBrain(ctx);
      const output = await withBrain(ctx, root, (brain) => brain.workSave(input));
      return { data: output, text: workSaveText(output) };
    }
    case 'close': {
      const input = checkInput(workCloseInput, await toolInput(ctx, 'close'), 'work_close') as WorkCloseInput;
      const root = await resolveBrain(ctx);
      const output = await withBrain(ctx, root, (brain) => brain.workClose(input));
      return { data: output, text: workCloseText(output) };
    }
    case 'list': {
      const scope = stringOption(ctx, 'scope');
      const closed = ctx.values.closed === true;
      const limit = limitOf(ctx.values.limit);
      const root = await resolveBrain(ctx);
      const output = await withBrain(ctx, root, (brain) =>
        brain.workList({
          ...(scope === undefined ? {} : { scope }),
          ...(closed ? { include_closed: true } : {}),
          ...(limit === undefined ? {} : { limit }),
        }),
      );
      return { data: output, text: workListText(output, closed) };
    }
    default: {
      const session = stringOption(ctx, 'session');
      const root = await resolveBrain(ctx);
      const output = await withBrain(ctx, root, (brain) =>
        brain.workPrune(session === undefined ? {} : { session_handle: session }),
      );
      return { data: output, text: workPruneText(output) };
    }
  }
}
