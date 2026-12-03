import type { StatusOutput } from '@cabecao/core';
import { checkTemplate, schemaState, templateUpdatable } from '@cabecao/core';
import { resolveBrain, withBrain } from '../brain.ts';
import { stableBin } from '../install-client/launch.ts';
import type { LlmSummary } from '../llm/describe.ts';
import { agentSummary, llmSummary } from '../llm/describe.ts';
import { gatherOptional, optionalSteps, optionalText } from '../optional.ts';
import { formatWhen, plural } from '../text.ts';
import type { CommandContext, CommandResult } from '../types.ts';

/** O estado do runtime de embeddings nesta máquina, em português (o código técnico fica no `--json`). */
/** O estado do último sync, em português (o código fica no `--json`). */
const SYNC_STATUS_TEXT: Readonly<Record<string, string>> = {
  ok: 'ok',
  blocked: 'bloqueado',
  error: 'com erro',
  offline: 'sem acesso ao remoto',
  busy: 'outro sync em andamento',
};

export const RUNTIME_TEXT: Readonly<Record<string, string>> = {
  ready: 'pronta nesta máquina',
  runtime_missing: 'falta instalar nesta máquina ("cabecao embeddings on")',
  runtime_outdated: 'runtime de outra versão nesta máquina ("cabecao embeddings on")',
  model_missing: 'falta baixar o modelo nesta máquina ("cabecao embeddings on")',
  disabled_here: 'desligada nesta máquina',
  invalid_config: 'configuração inválida no .cabecao.json',
};

function notesLine(status: StatusOutput): string {
  const { notes } = status;
  const types = Object.entries(notes.by_type)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, count]) => `${type} ${count}`);
  if (notes.untyped > 0) types.push(`sem tipo ${notes.untyped}`);
  const parts = [`Notas: ${notes.total}${types.length === 0 ? '' : ` (${types.join(', ')})`}`];
  if (notes.archived > 0) parts.push(plural(notes.archived, 'arquivada', 'arquivadas'));
  if (notes.unmanaged > 0) parts.push(`${notes.unmanaged} sem id (fontes ou notas soltas)`);
  return parts.join(' · ');
}

function syncLines(status: StatusOutput): string[] {
  const { sync } = status;
  if (sync === null) return ['Sync: estado do git indisponível (veja os problemas abaixo)'];
  const lines: string[] = [];
  const branch = sync.branch ?? 'HEAD solto';
  lines.push(
    sync.remote === null
      ? `Sync: branch ${branch}, sem remoto (cérebro só desta máquina)`
      : `Sync: branch ${branch} ↔ ${sync.remote.name}/${sync.remote.branch} (${sync.remote.url})`,
  );
  const last = sync.last_sync;
  lines.push(
    last === null
      ? '  Último sync: nunca'
      : `  Último sync: ${formatWhen(last.at)}, ${SYNC_STATUS_TEXT[last.status] ?? last.status}: ${last.message}`,
  );
  if (sync.running) lines.push('  Um sync está rodando agora.');
  if (sync.remote !== null) {
    lines.push(
      `  Commits não enviados: ${sync.unpushed ?? '?'} · do remoto, ainda não integrados: ${sync.unpulled ?? '?'}`,
    );
  }
  lines.push(`  Mudanças feitas fora do Cabeção, esperando o sync: ${sync.pending_changes}`);
  return lines;
}

/** `openTasks`: tarefas abertas na área de trabalho (`null` quando não deu para contar). */
export function statusText(status: StatusOutput, openTasks: number | null = null): string {
  const lines = [
    `Cérebro: ${status.root} (máquina ${status.machine}, esquema ${status.brain_schema_version})`,
    notesLine(status),
    ...(openTasks === null
      ? []
      : [`Tarefas abertas na área de trabalho: ${openTasks}${openTasks > 0 ? ' ("cabecao work list" mostra)' : ''}`]),
    `Links quebrados: ${status.broken_links}`,
    ...syncLines(status),
  ];
  if (status.conflicts.length === 0) {
    lines.push('Conflitos pendentes: nenhum');
  } else {
    lines.push(`Conflitos pendentes: ${status.conflicts.length}`);
    for (const conflict of status.conflicts) {
      const original = conflict.original_exists ? conflict.original : `${conflict.original} (apagada)`;
      lines.push(`  ${conflict.copy} → ${original}`);
    }
  }
  const embeddings = status.embeddings;
  if (embeddings !== null) {
    if (!embeddings.configured) lines.push('Busca por significado: desativada ("cabecao embeddings on" ativa)');
    else {
      lines.push(
        `Busca por significado: ${embeddings.model} · ${embeddings.enabled_here ? (RUNTIME_TEXT[embeddings.runtime] ?? embeddings.runtime) : 'desligada nesta máquina'} · trechos sem vetor: ${embeddings.pending ?? '?'} de ${embeddings.chunks}`,
      );
    }
  }
  if (status.problems.length > 0) {
    lines.push('Problemas:');
    for (const problem of status.problems) lines.push(`  - ${problem}`);
  } else {
    lines.push('Saúde: ok');
  }
  if (status.next_step !== undefined) lines.push(`Próximo passo: ${status.next_step}`);
  return lines.join('\n');
}

/** A linha do provedor de respostas (opcional), depois da busca por significado. */
export function askLine(summary: LlmSummary | ReturnType<typeof agentSummary>): string {
  if (!('label' in summary)) {
    return `Respostas (ask): ${summary.state === 'on' ? 'ligadas' : 'desligadas'}`;
  }
  switch (summary.state) {
    case 'none':
      return 'Respostas (ask): opcional, desligado; nada sai da máquina ("cabecao llm on" ativa)';
    case 'invalid':
      return `Respostas (ask): configuração inválida (${summary.problem ?? '?'}); "cabecao llm on" refaz`;
    case 'off':
      return `Respostas (ask): desligadas nesta máquina (${summary.label}; "cabecao llm on" religa)`;
    default:
      return `Respostas (ask): ${summary.label} · modelo ${summary.model} · ${summary.leaves_machine === true ? `trechos saem da máquina para ${summary.destination}` : 'roda nesta máquina'}`;
  }
}

export async function run(ctx: CommandContext): Promise<CommandResult> {
  const root = await resolveBrain(ctx);
  const { status, openTasks } = await withBrain(ctx, root, async (brain) => ({
    status: await brain.status(),
    // melhor esforço: a contagem nunca derruba o status
    openTasks: await brain
      .workList({ limit: 1 })
      .then((list) => list.total)
      .catch(() => null),
  }));
  const text = statusText(status, openTasks);
  // a linha do ask (opcional) vai antes de "Problemas"/"Saúde"
  const full = await llmSummary(ctx).catch(() => null);
  // um agente sabe só se as respostas estão ligadas: nada de provedor, modelo ou destino
  const ask = full === null ? null : ctx.actor.actor === 'human' ? full : agentSummary(full);
  const body = text.split('\n');
  if (ask !== null) {
    const at = body.findIndex((line) => line === 'Problemas:' || line.startsWith('Saúde:'));
    body.splice(at === -1 ? body.length : at, 0, askLine(ask));
  }
  // Avisos (conflitos, sync com erro) não mudam o código de saída: o comando funcionou e mostrou o estado.
  const lines = [body.join('\n')];
  const schema = await schemaState(root);
  if (schema !== null && schema.pending > 0) {
    lines.push(
      `Atualização: ${plural(schema.pending, 'migração pendente', 'migrações pendentes')} do esquema ${schema.version} para o ${schema.supported}. Rode "cabecao upgrade".`,
    );
  }
  const template = templateUpdatable(await checkTemplate(root)).map((item) => item.path);
  if (template.length > 0) {
    lines.push(
      `Modelo do cérebro: atualização opcional (${template.join(', ')}). Veja com "cabecao upgrade --template --dry-run".`,
    );
  }
  const optional = optionalSteps(
    await gatherOptional(ctx, root, {
      hasRemote: status.sync?.remote != null,
      stableInstall: (await stableBin(ctx.binPath)) !== undefined,
    }),
  );
  if (optional.length > 0) lines.push(`Opcional (rode quando quiser):\n${optionalText(optional)}`);
  return {
    data: {
      ...status,
      work: { open_tasks: openTasks },
      ...(ask === null ? {} : { ask }),
      optional,
      upgrade: {
        schema_version: schema?.version ?? null,
        supported: schema?.supported ?? null,
        pending: schema?.pending ?? 0,
        template,
      },
    },
    text: lines.join('\n'),
  };
}
