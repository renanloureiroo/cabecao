import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Brain, SyncOutput, WorkPruneOutput } from '@cabecao/core';
import { BRAIN_CONFIG_FILE, BrainError, isInvalidConfigError, isUlid, syncBrain, toSyncOutput } from '@cabecao/core';
import { appendSyncLog, logBlock, startDetachedSync } from '../background.ts';
import { clientOf, readMachine, resolveBrain, withBrain } from '../brain.ts';
import { CliError, UsageError } from '../errors.ts';
import { hookBrain, readHookInput } from '../hook/input.ts';
import { upgradeCommand } from '../install-method.ts';
import { plural } from '../text.ts';
import type { CommandContext, CommandResult } from '../types.ts';

const STATUS_TEXT: Readonly<Record<SyncOutput['status'], string>> = {
  ok: 'ok',
  busy: 'outro sync em andamento',
  blocked: 'bloqueado',
  offline: 'remoto indisponível',
  error: 'erro',
};

/**
 * Código de saída do sync:
 * - 0: `ok`, e também `busy` (outro sync já está fazendo o trabalho; não é erro);
 * - 1: `blocked` e `error`;
 * - `offline`: 0 quando não há remoto configurado (cérebro só local, com aviso), 1 quando o remoto falhou.
 */
export function syncExitCode(output: Pick<SyncOutput, 'status' | 'remote'>): number {
  switch (output.status) {
    case 'ok':
    case 'busy':
      return 0;
    case 'offline':
      return output.remote === null ? 0 : 1;
    default:
      return 1;
  }
}

/** Por que um arquivo temporário de tarefa ficou fora do git, na saída de texto. */
const EXCLUDED_TEXT: Readonly<Record<SyncOutput['excluded'][number]['reason'], string>> = {
  too_large: 'grande demais',
  secret: 'possível segredo',
  instruction_file: 'nome de arquivo de instrução de cliente de IA',
  binary: 'binário que não é mídia',
  invalid_name: 'caractere de controle no nome',
};

/** A saída do `cabecao sync`: a do núcleo e, quando a limpeza da área de trabalho apagou algo, o que ela apagou. */
export type CliSyncOutput = SyncOutput & { readonly pruned?: WorkPruneOutput['pruned'] };

/**
 * Antes do sync, apaga da árvore os arquivos das tarefas fechadas cujo prazo passou (`workPrune`), num commit que o
 * próprio sync leva ao remoto. Melhor esforço: sem nada a apagar, é uma consulta ao banco; e um erro aqui só vira um
 * aviso no stderr, nunca falha o sync.
 */
export async function pruneWork(
  ctx: CommandContext,
  brain: Brain,
  session: string | undefined,
): Promise<WorkPruneOutput['pruned']> {
  try {
    return (await brain.workPrune(session === undefined ? {} : { session_handle: session })).pruned;
  } catch (error) {
    ctx.stderr.write(
      `cabecao sync: não consegui apagar os arquivos vencidos das tarefas fechadas (${describe(error)}); o sync segue, e o próximo tenta de novo.\n`,
    );
    return [];
  }
}

export function syncText(output: CliSyncOutput, upgrade?: string): string {
  const lines = [`Sync: ${STATUS_TEXT[output.status]}. ${output.message}`.trim()];
  if (output.status === 'ok' || output.pulled + output.pushed + output.committed > 0) {
    lines.push(
      `Recebidos: ${plural(output.pulled, 'commit', 'commits')} · enviados: ${output.pushed} · criados neste sync: ${output.committed}`,
    );
  }
  const index = output.index;
  if (index?.participating === true) {
    const parts = [
      `vetores recebidos ${index.received}`,
      `calculados ${index.computed}`,
      `enviados ${index.pushed}`,
      `geração ${index.generation ?? '—'}`,
    ];
    lines.push(`Índice: ${parts.join(' · ')}${index.graph_written ? ' · grafo exportado atualizado' : ''}`);
    if (index.pending !== null && index.pending > 0) {
      lines.push(
        `  ${plural(index.pending, 'trecho sem embedding', 'trechos sem embedding')}${index.skipped === null ? '' : `: ${index.skipped}`}`,
      );
    }
    if (index.error !== null) lines.push(`  Aviso do índice: ${index.error}`);
  }
  if (output.remote === null && (output.status === 'ok' || output.status === 'offline')) {
    lines.push(
      'Aviso: este cérebro não tem remoto; as mudanças ficam só nesta máquina. Para ligar um, crie um repositório privado e vazio e rode, na pasta do cérebro, "git remote add origin <url>" e "git push -u origin <branch>".',
    );
  }
  if (output.conflicts.length > 0) {
    lines.push(`Conflitos (${output.conflicts.length}): nada foi descartado.`);
    for (const conflict of output.conflicts) {
      if (conflict.kind === 'content') {
        lines.push(`  ${conflict.path}: ficou com a versão do remoto; a sua está em ${conflict.copy ?? '?'}`);
      } else if (conflict.kind === 'invalid') {
        lines.push(
          conflict.copy === null
            ? `  ${conflict.path}: apagado no remoto; a versão desta máquina foi mantida`
            : `  ${conflict.path}: a versão do remoto é inválida (${conflict.reason ?? '?'}); ficou a desta máquina, e a do remoto está em ${conflict.copy}`,
        );
      } else {
        const side = conflict.kept === 'local' ? 'desta máquina' : 'do remoto';
        lines.push(`  ${conflict.path}: apagada de um lado e editada do outro; a edição ${side} foi mantida`);
      }
    }
  }
  const pruned = output.pruned ?? [];
  if (pruned.length > 0) {
    lines.push(
      `Área de trabalho: arquivos de ${plural(pruned.length, 'tarefa fechada', 'tarefas fechadas')} há mais de 30 dias apagados da árvore (continuam no histórico do git):`,
      ...pruned.map((item) => `  ${item.path} (${plural(item.files, 'arquivo', 'arquivos')})`),
    );
  }
  const excluded = output.excluded ?? [];
  if (excluded.length > 0) {
    lines.push('Arquivos temporários de tarefa deixados fora do git (ficam só nesta máquina):');
    for (const item of excluded) {
      // um caractere de controle no nome aparece escapado (`\n`), nunca como quebra de linha
      // o detalhe do núcleo já pode começar pelo rótulo (`possível segredo (linha 1: ...)`): não repete
      const label = EXCLUDED_TEXT[item.reason];
      const reason = item.detail.startsWith(label) ? item.detail : `${label} (${item.detail})`;
      lines.push(`  ${JSON.stringify(item.path).slice(1, -1)}: ${reason}`);
    }
  }
  if (output.secrets.length > 0) {
    lines.push('Possíveis segredos (o valor não é mostrado):');
    for (const hit of output.secrets) {
      const where = hit.where === 'pending' ? 'mudança ainda sem commit' : 'commit que seria enviado';
      lines.push(
        `  ${hit.path}:${hit.line}:${hit.column}  ${hit.rule} (${hit.description.replace(/\.$/, '')}; ${where})`,
      );
    }
  }
  if (output.remote_error !== null && output.remote_error.detail !== '') {
    lines.push('Saída do git:', ...output.remote_error.detail.split('\n').map((line) => `  ${line}`));
  }
  if (output.recovered.length > 0) {
    lines.push('Recuperado de uma execução interrompida:', ...output.recovered.map((line) => `  ${line}`));
  }
  if (output.next_step !== undefined) lines.push(`Próximo passo: ${output.next_step}`);
  if (output.reason === 'schema-too-new' && upgrade !== undefined) lines.push(`Para atualizar: ${upgrade}`);
  return lines.join('\n');
}

/**
 * Sync sem abrir o cérebro, para quando o `.cabecao.json` da pasta está inválido (`openBrain` recusa abrir): o sync
 * do núcleo roda com a última configuração válida do histórico, e é justamente por ele que a correção feita em outra
 * máquina chega. O banco local é reindexado na próxima abertura.
 */
async function syncWithoutBrain(ctx: CommandContext, root: string, session: string | undefined): Promise<SyncOutput> {
  if (session !== undefined && !isUlid(session)) {
    throw new CliError('"--session" deveria ser o identificador devolvido pelo recall (ULID)', {
      code: 'invalid_argument',
    });
  }
  const machine = (await readMachine(ctx))?.machine;
  return toSyncOutput(
    await syncBrain(root, { client: clientOf(ctx.actor), session, ...(machine === undefined ? {} : { machine }) }),
  );
}

/** O erro de abertura é um `.cabecao.json` inválido (JSON quebrado ou campo errado; não o esquema mais novo). */
function invalidConfig(error: unknown): boolean {
  if (!(error instanceof CliError) || error.code !== 'invalid_config') return false;
  const cause = error.cause instanceof BrainError ? error.cause.cause : error.cause;
  return isInvalidConfigError(cause);
}

async function isBrainDir(root: string): Promise<boolean> {
  try {
    return (await stat(join(root, BRAIN_CONFIG_FILE))).isFile();
  } catch {
    return false;
  }
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const hint = (error as { hint?: unknown } | null)?.hint;
  return typeof hint === 'string' ? `${message} (${hint})` : message;
}

async function assertBrainDir(root: string): Promise<void> {
  if (!(await isBrainDir(root))) {
    throw new CliError(`${root} não é um cérebro (falta o ${BRAIN_CONFIG_FILE})`, {
      code: 'not_a_brain',
      hint: 'Confira o caminho do cérebro ou rode "cabecao init".',
    });
  }
}

/** A linha do log do sync que diz de onde veio o fim de sessão. */
export function hookSyncNote(event: string, client: string, reason: string | null): string {
  return `hook ${event} do ${client}${reason === null ? '' : `, motivo ${reason}`}`;
}

/**
 * O fim de sessão de um hook (`sync --hook` e `hook end`): dispara o sync num processo destacado e volta na hora. Lança
 * em qualquer problema: quem chama escreve o motivo no stderr e sai com 0.
 */
export async function startHookSync(ctx: CommandContext, note: string): Promise<void> {
  const root = await resolveBrain({ ...ctx, brain: hookBrain(ctx) });
  await assertBrainDir(root);
  await startDetachedSync(ctx, root, note);
}

/**
 * `--detach` e `--hook`: dispara o sync num processo destacado e volta na hora (o resultado vai para
 * `.cabecao/logs/sync.log`). Com `--hook` (o fim de sessão do Claude Code), lê o JSON da sessão no stdin e nunca
 * falha: qualquer problema vai só para o stderr, com código 0.
 */
async function runDetached(ctx: CommandContext): Promise<CommandResult> {
  const hook = ctx.values.hook === true;
  try {
    if (ctx.values.log === true)
      throw new UsageError('--log não combina com --detach: o sync em segundo plano já grava no log');
    if (ctx.values.session !== undefined) throw new UsageError('--session não combina com --detach');
    if (hook) {
      const input = await readHookInput(ctx);
      await startHookSync(ctx, hookSyncNote(input.event ?? 'SessionEnd', 'Claude Code', input.reason));
      return { code: 0 };
    }
    const root = await resolveBrain(ctx);
    await assertBrainDir(root);
    const started = await startDetachedSync(ctx, root, 'cabecao sync --detach');
    return {
      code: 0,
      data: { status: 'started', pid: started.pid, log: started.log },
      text: `Sync disparado em segundo plano (processo ${started.pid}). O resultado vai para ${started.log}.`,
    };
  } catch (error) {
    if (!hook) throw error;
    ctx.stderr.write(
      `cabecao sync --hook: ${describe(error)}. Nada foi sincronizado agora; o próximo sync leva as mudanças.\n`,
    );
    return { code: 0 };
  }
}

export async function run(ctx: CommandContext): Promise<CommandResult> {
  if (ctx.positionals.length > 0) throw new UsageError(`argumento a mais: ${ctx.positionals.join(' ')}`);
  if (ctx.values.detach === true || ctx.values.hook === true) return runDetached(ctx);
  const session = typeof ctx.values.session === 'string' ? ctx.values.session : undefined;
  const root = await resolveBrain(ctx);
  const log = ctx.values.log === true;
  const startedAt = new Date();
  // O sync roda aqui mesmo: `cabecao sync` já é o processo separado que o hook e o servidor MCP disparam.
  let output: CliSyncOutput;
  try {
    try {
      output = await withBrain(ctx, root, async (brain) => {
        const pruned = await pruneWork(ctx, brain, session);
        const synced = await brain.sync(session === undefined ? {} : { session_handle: session });
        return pruned.length === 0 ? synced : { ...synced, pruned };
      });
    } catch (error) {
      if (!invalidConfig(error)) throw error;
      output = await syncWithoutBrain(ctx, root, session);
    }
  } catch (error) {
    if (log) await writeLog(ctx, root, logBlock(startedAt, new Date(), 1, `Erro: ${describe(error)}`));
    throw error;
  }
  const code = syncExitCode(output);
  const text = syncText(output, upgradeCommand(ctx));
  if (log) await writeLog(ctx, root, logBlock(startedAt, new Date(), code, text));
  return { code, data: output, text };
}

/** Grava no log sem nunca derrubar o sync: um disco cheio vira só um aviso. */
async function writeLog(ctx: CommandContext, root: string, block: string): Promise<void> {
  try {
    await appendSyncLog(root, block);
  } catch (error) {
    ctx.stderr.write(`cabecao: não consegui gravar o log do sync: ${describe(error)}\n`);
  }
}
