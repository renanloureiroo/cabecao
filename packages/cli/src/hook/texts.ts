// Textos que os hooks de cobrança põem diante do agente. São do Cabeção (instrução), não do cérebro: nada que venha de
// uma nota entra aqui. O que identifica a tarefa é só o `projeto/slug` tirado do caminho dela (letras, dígitos, `-`
// e `_`, conferidos), nunca o título, que é texto escrito por um agente. Cite só tools que existem no servidor.
import { HOOK_USAGE_RULES_SHORT } from './rules.ts';

/** A tarefa como o `work_save` aceita (`projeto/slug`), a partir do caminho da nota; `null` se o caminho estranhar. */
export function taskRef(path: string | null | undefined): string | null {
  if (typeof path !== 'string') return null;
  const match = /^work\/([\p{L}\p{N}_-]{1,80})\/([\p{L}\p{N}_-]{1,80})\/[\p{L}\p{N}_-]{1,80}\.md$/u.exec(path);
  return match === null ? null : `${match[1]}/${match[2]}`;
}

export interface CheckpointText {
  readonly sessionHandle: string;
  /** `projeto/slug` da tarefa ativa da sessão, ou `null`. */
  readonly task: string | null;
  /** Escopo para abrir uma tarefa (`project:<slug>` ou `global`). */
  readonly scope: string;
  readonly filesChanged: boolean;
  /** Ações desde a linha de base (só citadas quando passaram do limite). */
  readonly actions: number | null;
}

/** O motivo do bloqueio da parada: curto, acionável e com a saída explícita para quando nada precisa ser gravado. */
export function checkpointReason(input: CheckpointText): string {
  const why = [
    ...(input.filesChanged ? ['os arquivos do projeto mudaram'] : []),
    ...(input.actions === null ? [] : [`${input.actions} ações de ferramenta`]),
  ].join(' e ');
  const handle = `session_handle "${input.sessionHandle}"`;
  const save =
    input.task === null
      ? `- Abra a tarefa com \`work_start\` (${handle}, scope "${input.scope}", um \`title\` curto) e grave com \`work_save\`: \`state\` (onde o trabalho está), \`done\` (o que foi feito), \`next\` (o próximo passo) e \`findings\` (o que descobriu).`
      : `- \`work_save\` na tarefa "${input.task}" (${handle}): \`state\` (onde o trabalho está), \`done\` (o que foi feito), \`next\` (o próximo passo) e \`findings\` (o que descobriu).`;
  return [
    `Cabeção, ponto de controle: houve trabalho nesta sessão desde a última gravação no cérebro (${why}). Antes de encerrar, grave o que precisa sobreviver a esta sessão:`,
    save,
    '- `remember` do que for durável e não óbvio (preferência ou correção do usuário, decisão e o porquê, armadilha).',
    'Se não houve trabalho que precise continuar em outra sessão, encerre normalmente: este aviso não se repete para o mesmo estado.',
  ].join('\n');
}

/** Instruções para o resumo da compactação (texto puro). */
export function compactInstructions(sessionHandle: string | null, task: string | null): string {
  const lines = ['Instruções do Cabeção (o segundo cérebro do usuário) para este resumo:'];
  lines.push(
    sessionHandle === null
      ? '- Preserve literalmente o session_handle do Cabeção que aparece na conversa.'
      : `- Preserve literalmente o session_handle do Cabeção desta sessão: ${sessionHandle}.`,
  );
  lines.push(
    task === null
      ? '- Diga se há uma tarefa aberta na área de trabalho do Cabeção (work_start) e qual; se o trabalho continua e não há, ele deve abrir uma.'
      : `- Preserve a tarefa aberta desta sessão na área de trabalho do Cabeção: "${task}" (work_save grava nela).`,
  );
  lines.push(
    '- Liste o que foi feito, decidido ou descoberto e ainda não foi gravado no Cabeção (work_save, handoff_save ou remember), para gravar logo depois da compactação.',
  );
  return lines.join('\n');
}

/** O contexto de um subagente: regras resumidas e a sessão pai (bem abaixo de 2.000 caracteres). */
export function subagentContext(sessionHandle: string | null, task: string | null): string {
  const parent =
    sessionHandle === null
      ? '- A sessão pai não tem session_handle do Cabeção registrado; se precisar gravar, peça a ela.'
      : `- Sessão pai: session_handle "${sessionHandle}"${task === null ? ', sem tarefa aberta na área de trabalho' : `, tarefa aberta "${task}"`}.`;
  return [
    'Cabeção (o segundo cérebro do usuário, servidor MCP "cabecao"), para este subagente:',
    ...HOOK_USAGE_RULES_SHORT.map((rule) => `- ${rule}`),
    parent,
    `- Descobertas relevantes voltam no seu relatório final${sessionHandle === null || task === null ? '' : ' ou são gravadas na tarefa com `work_save` (com o session_handle acima)'}. Não chame \`work_close\` nem \`handoff_save\`: isso é da sessão pai.`,
  ].join('\n');
}
