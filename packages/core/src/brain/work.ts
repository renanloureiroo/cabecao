// Área de trabalho (`work/`): o trabalho em andamento de uma tarefa, entre sessões e entre agentes. A memória durável
// continua curada (`remember`); aqui fica o que ainda está em movimento: estado, plano, descobertas, diário e os
// arquivos temporários.
//
//   work/<projeto>/<tarefa>/<tarefa>.md    a nota da tarefa (type: task), com seções de títulos fixos
//   work/<projeto>/<tarefa>/files/...      arquivos temporários; texto e mídia vão para o git (com limite e scanner)
//   work/_archive/<projeto>/<tarefa>/...   tarefas fechadas; os arquivos saem da árvore depois do prazo (`workPrune`)
//
// Operações: `workStart` (abre ou retoma; sem tarefa e sem título, devolve a lista para escolher), `workSave` (o ponto
// de controle, num commit com os arquivos que mudaram), `workClose` (aplica o estado final, fecha e arquiva), `workList`
// (só leitura) e `workPrune` (apaga os arquivos das tarefas fechadas cujo prazo passou). Toda escrita é uma operação
// com commit, `op`, `session_handle` e `undo`, pelo mesmo fluxo de `executeBatch`.
//
// A nota pode ser editada à mão no Obsidian: as seções que o Cabeção não conhece ficam onde estão, e só as seções
// conhecidas são trocadas ou acrescidas. Um arquivo de `files/` que não passa na guarda (`sync/work-guard.ts`: nome com
// caractere de controle, nome de arquivo de instrução de cliente de IA, grande demais, binário que não é mídia,
// possível segredo) não entra no commit: fica só no disco desta máquina, vai para o bloco do Cabeção no
// `.git/info/exclude` e é relatado, sem derrubar a gravação da nota. A mesma guarda vale no sync.
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { IndexedNote } from '../db/index.ts';
import { listNotes } from '../db/index.ts';
import { connection } from '../db/open.ts';
import type { CommitChange, StatusEntry } from '../git/index.ts';
import {
  excludeLocally,
  ignoredBy,
  pruneLocalExcludes,
  runGit,
  statusPorcelain,
  unexcludeLocally,
} from '../git/index.ts';
import { isConflictCopyPath } from '../sync/conflict-name.ts';
import type { WorkGuardProblem, WorkGuardReason } from '../sync/work-guard.ts';
import { CONTROL_CHAR_RE, formatBytes, guardWorkFile } from '../sync/work-guard.ts';
import { isSafeRelativePath, isUlid, normalizeNfc, toPosixPath, ulid, writeFileAtomic } from '../util/index.ts';
import type { TaskLocation, WriteResult } from '../vault/index.ts';
import {
  createNote,
  dirNameProblem,
  displayTitle,
  fileNameProblem,
  isClientInstructionFile,
  isValidScope,
  localDate,
  readNote,
  resolveVaultPath,
  slugify,
  taskDir,
  taskLocationOf,
  updateNote,
  WORK_ARCHIVE_DIR,
  WORK_DIR,
  WORK_FILES_DIR,
  WORK_GLOBAL_PROJECT,
  WORK_RESERVED_PROJECTS,
} from '../vault/index.ts';
import type { BrainContext } from './context.ts';
import { withFreshIndex, withWriteLock } from './context.ts';
import type { DataEnvelope, DataItem } from './envelope.ts';
import { DATA_NOTICE, dataItem } from './envelope.ts';
import type { IssueOutput } from './errors.ts';
import { BrainError } from './errors.ts';
import { activeTaskOf, clearActiveTask, markSaved, setActiveTask } from './local-state.ts';
import type { Prepared, PreparedFiles } from './write.ts';
import {
  agentEditProvenance,
  assertAgentMayWrite,
  assertAgentText,
  executeBatch,
  existingNoteApproved,
  frontmatterTargets,
  invalid,
  isRecord,
  sessionOf,
} from './write.ts';

// ---------------------------------------------------------------------------------------------------------------
// Limites

/** Quantos dias os arquivos de `files/` de uma tarefa fechada ficam na árvore (`expires_at`); depois, `workPrune`. */
export const WORK_FILES_TTL_DAYS = 30;
/** Caracteres por item de lista. */
export const WORK_ITEM_MAX_CHARS = 2000;
/** Caracteres de `Estado` e de `Objetivo` (texto livre). */
export const WORK_TEXT_MAX_CHARS = 4000;
/** Itens de cada lista que acrescenta (`Descobertas`, `Decisões`, `Armadilhas`): ao passar, saem os mais antigos. */
export const WORK_LIST_MAX_ITEMS = 200;
/** Linhas do `Diário`: ao passar, saem as mais antigas (continuam no histórico do git). */
export const WORK_JOURNAL_MAX_LINES = 300;
/** Caracteres do título, da tarefa pedida (`task`), da branch e do ticket. */
export const WORK_NAME_MAX_CHARS = 200;
/** Arquivos em `files[]` numa gravação. */
export const WORK_SAVE_MAX_FILES = 100;
/** Caracteres do slug de uma tarefa (o nome da pasta e da nota). */
export const WORK_SLUG_MAX_CHARS = 80;
/** O `recall` traz as tarefas abertas atualizadas nestes últimos dias. */
export const WORK_RECALL_RECENT_DAYS = 30;
/** Quantas tarefas o `recall` traz, no máximo. */
export const WORK_RECALL_LIMIT = 3;
/** O `lint` avisa (`stale_task`) de tarefa aberta sem atualização há mais do que isto. */
export const STALE_TASK_AFTER_DAYS = 30;
export const DEFAULT_WORK_LIST_LIMIT = 50;
export const MAX_WORK_LIST_LIMIT = 200;
/** Arquivos listados na saída de `workStart` (a lista do disco); o resto é contado em `files_truncated`. */
const MAX_LISTED_FILES = 500;

// ---------------------------------------------------------------------------------------------------------------
// Seções da nota

/** As seções conhecidas, na ordem canônica, com o título fixo em português. */
export const TASK_SECTIONS = [
  ['goal', 'Objetivo'],
  ['state', 'Estado'],
  ['next', 'Próximo passo'],
  ['plan', 'Plano'],
  ['findings', 'Descobertas'],
  ['decisions', 'Decisões'],
  ['gotchas', 'Armadilhas'],
  ['files', 'Arquivos'],
  ['journal', 'Diário'],
] as const;
export type TaskSectionKey = (typeof TASK_SECTIONS)[number][0];

const SECTION_ORDER: readonly TaskSectionKey[] = TASK_SECTIONS.map(([key]) => key);
const headingKey = (text: string): string => normalizeNfc(text).replace(/\s+/g, ' ').trim().toLowerCase();
const KEY_BY_HEADING = new Map<string, TaskSectionKey>(TASK_SECTIONS.map(([key, label]) => [headingKey(label), key]));
const LABEL_OF = new Map<TaskSectionKey, string>(TASK_SECTIONS.map(([key, label]) => [key, label]));

interface BodySection {
  /** A linha do título como está na nota (preservada nas seções desconhecidas). */
  readonly raw: string;
  /** Seção conhecida; `null` numa seção do usuário (ou num título conhecido repetido). */
  readonly key: TaskSectionKey | null;
  lines: string[];
}

/** O corpo da nota em partes: o que vem antes da primeira seção (o `# título`) e as seções de nível 2. */
interface TaskBody {
  readonly preamble: string[];
  readonly sections: BodySection[];
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const H2_RE = /^ {0,3}##(?=[ \t]|$)(.*)$/;

/**
 * Divide o corpo em seções de nível 2 (`## Título`), sem enxergar títulos dentro de bloco de código. Só o nível 2
 * abre seção: `###` e o resto ficam dentro da seção em que estão.
 */
export function parseTaskBody(body: string): TaskBody {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const preamble: string[] = [];
  const sections: BodySection[] = [];
  const seen = new Set<TaskSectionKey>();
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const opener = FENCE_RE.exec(line);
    if (fence !== null) {
      if (opener !== null && opener[1]?.[0] === fence.char && (opener[1]?.length ?? 0) >= fence.length) {
        if (line.trim().replace(/[`~]/g, '') === '') fence = null;
      }
    } else if (opener !== null) {
      fence = { char: opener[1]?.[0] ?? '`', length: opener[1]?.length ?? 3 };
    } else {
      const heading = H2_RE.exec(line);
      if (heading !== null) {
        const text = (heading[1] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
        const known = KEY_BY_HEADING.get(headingKey(text)) ?? null;
        const key = known !== null && !seen.has(known) ? known : null;
        if (key !== null) seen.add(key);
        sections.push({ raw: line, key, lines: [] });
        continue;
      }
    }
    const current = sections.at(-1);
    if (current === undefined) preamble.push(line);
    else current.lines.push(line);
  }
  return { preamble, sections };
}

/** Linhas sem as linhas em branco das pontas. */
function trimBlank(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? '').trim() === '') start++;
  while (end > start && (lines[end - 1] ?? '').trim() === '') end--;
  return lines.slice(start, end);
}

/** O corpo de volta em texto: seções conhecidas vazias não aparecem; as do usuário ficam, mesmo vazias. */
export function renderTaskBody(body: TaskBody): string {
  const chunks: string[] = [];
  const preamble = trimBlank(body.preamble);
  if (preamble.length > 0) chunks.push(preamble.join('\n'));
  for (const section of body.sections) {
    const content = trimBlank(section.lines);
    if (section.key !== null && content.length === 0) continue;
    const heading = section.key === null ? section.raw : `## ${LABEL_OF.get(section.key)}`;
    chunks.push(content.length === 0 ? heading : `${heading}\n\n${content.join('\n')}`);
  }
  return chunks.length === 0 ? '' : `${chunks.join('\n\n')}\n`;
}

function sectionOf(body: TaskBody, key: TaskSectionKey): BodySection | undefined {
  return body.sections.find((section) => section.key === key);
}

/** Troca o conteúdo de uma seção conhecida; se ela não existe, entra na posição canônica entre as conhecidas. */
function setSection(body: TaskBody, key: TaskSectionKey, lines: readonly string[]): void {
  const existing = sectionOf(body, key);
  if (existing !== undefined) {
    existing.lines = [...lines];
    return;
  }
  if (lines.length === 0) return;
  const rank = SECTION_ORDER.indexOf(key);
  const section: BodySection = { raw: `## ${LABEL_OF.get(key)}`, key, lines: [...lines] };
  let after = -1;
  let before = -1;
  body.sections.forEach((item, i) => {
    if (item.key === null) return;
    const other = SECTION_ORDER.indexOf(item.key);
    if (other < rank) after = i;
    else if (before === -1) before = i;
  });
  if (after !== -1) body.sections.splice(after + 1, 0, section);
  else if (before !== -1) body.sections.splice(before, 0, section);
  else body.sections.push(section);
}

const BULLET_RE = /^\s*[-*+][ \t]+/;

/** Itens de lista de uma seção (o texto depois do marcador), na ordem. */
function itemsOf(section: BodySection | undefined): string[] {
  return (section?.lines ?? []).filter((line) => BULLET_RE.test(line)).map((line) => line.replace(BULLET_RE, ''));
}

/** O texto de um item como foi pedido (sem o escape que `bullet` pôs no começo). */
const unescapeItem = (text: string): string => text.replace(/^\\([#>`~<]|-{3,}|\d+[.)])/, '$1');

/** Item de lista seguro: um traço, e o texto escapado o bastante para não virar outra estrutura do Markdown. */
const bullet = (line: string): string => `- ${line.replace(/^([#><]|-{3,}|\d+[.)]|`{3,}|~{3,})/, '\\$1')}`;

/**
 * Acrescenta itens ao fim de uma lista, ignorando os que já estão nela (comparados como linha pronta), e corta os mais
 * antigos ao passar de `max`. Linhas que não são item (texto escrito à mão) ficam onde estão.
 */
function appendItems(
  section: BodySection | undefined,
  items: readonly string[],
  max: number,
  dedupe: boolean,
): string[] {
  const lines = trimBlank(section?.lines ?? []);
  const present = new Set(lines.filter((line) => BULLET_RE.test(line)).map((line) => line.trim()));
  for (const item of items) {
    const line = bullet(item);
    if (dedupe && present.has(line)) continue;
    present.add(line);
    lines.push(line);
  }
  let count = lines.filter((line) => BULLET_RE.test(line)).length;
  while (count > max) {
    const first = lines.findIndex((line) => BULLET_RE.test(line));
    lines.splice(first, 1);
    count--;
  }
  return lines;
}

/** Linhas de texto livre com o começo neutralizado: nenhuma abre seção, bloco de código ou sublinhado de título. */
function neutralizeText(text: string): string[] {
  return text.split('\n').map((line) => {
    if (/^ {0,3}(?:#|`{3}|~{3}|<)/.test(line)) return line.replace(/^( {0,3})/, '$1\\');
    if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) return line.replace(/^( {0,3})/, '$1\\');
    return line;
  });
}

/** O conteúdo de uma seção de texto livre, em texto (para o `recall` e a saída). */
function sectionText(section: BodySection | undefined): string {
  return trimBlank(section?.lines ?? []).join('\n');
}

/**
 * O que o `recall` entrega de uma tarefa: o `Estado` e o `Próximo passo` (sem eles, o `Objetivo`), com os títulos.
 */
export function taskBriefing(body: string): string {
  const parsed = parseTaskBody(body);
  const parts: string[] = [];
  for (const key of ['state', 'next'] as const) {
    const text = sectionText(sectionOf(parsed, key));
    if (text !== '') parts.push(`## ${LABEL_OF.get(key)}\n\n${text}`);
  }
  if (parts.length === 0) {
    const goal = sectionText(sectionOf(parsed, 'goal'));
    if (goal !== '') parts.push(`## ${LABEL_OF.get('goal')}\n\n${goal}`);
  }
  return parts.join('\n\n');
}

// A linha de referência, logo abaixo do título: `Ticket: ATL-42 · Branch: feat/x`. O ticket e a branch moram no
// frontmatter (e o ticket também em `aliases`), mas a busca por palavra-chave indexa o corpo, não `aliases`: sem esta
// linha, procurar "ATL-42" não acharia a tarefa. Ela é refeita a partir do frontmatter a cada gravação.

const REF_LINE_RE = /^(?:Ticket|Branch): /;

/** Texto curto do frontmatter numa linha de Markdown, sem abrir link, código ou HTML. */
const inlineText = (text: string): string => text.replace(/[[\]`<\\]/g, '\\$&');

/** A linha de referência de uma tarefa, ou `null` sem ticket e sem branch. */
export function taskRefLine(ticket: string | null | undefined, branch: string | null | undefined): string | null {
  const parts: string[] = [];
  if (ticket) parts.push(`Ticket: ${inlineText(ticket)}`);
  if (branch) parts.push(`Branch: ${inlineText(branch)}`);
  return parts.length === 0 ? null : parts.join(' · ');
}

/** Põe (ou troca, ou tira) a linha de referência no preâmbulo, logo abaixo do `# título`. */
function setRefLine(body: TaskBody, line: string | null): void {
  const preamble = body.preamble;
  const at = preamble.findIndex((text) => REF_LINE_RE.test(text));
  if (at !== -1) {
    if (line === null) preamble.splice(at, 1);
    else preamble[at] = line;
    return;
  }
  if (line === null) return;
  const title = preamble.findIndex((text) => /^ {0,3}#[ \t]/.test(text));
  const where = title === -1 ? 0 : title + 1;
  const block = title === -1 ? [line] : ['', line];
  // uma linha em branco separa do texto à mão que já estivesse no preâmbulo
  if ((preamble[where] ?? '').trim() !== '') block.push('');
  preamble.splice(where, 0, ...block);
}

/** Primeira linha do `Próximo passo`, ou `null`. */
function firstNextStep(body: string): string | null {
  const first = itemsOf(sectionOf(parseTaskBody(body), 'next'))[0];
  return first === undefined ? null : unescapeItem(first).trim() || null;
}

// ---------------------------------------------------------------------------------------------------------------
// Tipos públicos

/** Uma tarefa, para listas e saídas. Títulos e próximo passo são texto do cérebro: vão sob o `data_notice`. */
export interface WorkTaskSummary {
  readonly id: string;
  readonly title: string;
  /** Slug da tarefa: o nome da pasta (único no projeto, abertas e fechadas). */
  readonly slug: string;
  /** Pasta do projeto (`_global` para o escopo global). */
  readonly project: string;
  readonly scope: string | null;
  /** Caminho da nota, relativo ao cérebro. */
  readonly path: string;
  readonly status: 'open' | 'closed';
  readonly branch: string | null;
  readonly ticket: string | null;
  readonly created: string | null;
  readonly updated: string | null;
  /** Dia do fechamento (`valid_until`); `null` numa tarefa aberta. */
  readonly closed_at: string | null;
  /** Prazo dos arquivos de `files/` (`expires_at`); `null` numa tarefa aberta. */
  readonly files_expire_at: string | null;
  /** Primeira linha do `Próximo passo`. */
  readonly next_step: string | null;
}

/** Um arquivo de `files/`. */
export interface WorkFileOutput {
  /** Caminho relativo ao cérebro. */
  readonly path: string;
  /** Caminho relativo à pasta da tarefa (`files/relatorio.csv`). */
  readonly name: string;
  readonly bytes: number;
}

export type WorkFileSkipReason = WorkGuardReason | 'ignored';

/** Um arquivo que ficou fora do commit. */
export interface WorkFileSkipped {
  readonly path: string;
  /**
   * `too_large`: acima de `WORK_FILE_MAX_BYTES`; `secret`: possível segredo (o valor nunca aparece);
   * `instruction_file`: nome de arquivo de instrução de cliente de IA (`CLAUDE.md`, `AGENTS.md`...), que um cliente
   * carregaria como instrução; `binary`: binário que o scanner de segredos não lê por inteiro e que não é mídia
   * (compactado, documento de escritório, PDF, executável, banco de dados...); `invalid_name`: caractere de controle no
   * nome; `ignored`: o git ignora o nome por uma regra do usuário (`.gitignore`, exclude); `unreadable`: não deu para
   * ler o arquivo para procurar segredos (tente de novo).
   */
  readonly reason: WorkFileSkipReason;
  readonly detail: string;
  /**
   * `true`: o arquivo com o conteúdo recusado está no disco desta máquina (fora do git). `false`: um `files[]` recusado
   * num caminho que já está no git não é gravado em lugar nenhum; o arquivo continua com a versão anterior.
   */
  readonly on_disk: boolean;
}

export interface WorkStartInput {
  /** O `session_handle` do `recall` desta sessão (obrigatório). */
  readonly session_handle: string;
  /** `project:<slug>` ou `global`. */
  readonly scope: string;
  /** A tarefa a retomar: slug, id ou título. */
  readonly task?: string;
  /** Título de uma tarefa nova; sem ele (e sem tarefa que case), nada é criado e volta a lista para escolher. */
  readonly title?: string;
  /** Objetivo de uma tarefa nova. */
  readonly goal?: string;
  /** Branch do git em que o trabalho acontece (retoma pela branch; grava na tarefa nova). */
  readonly branch?: string;
  /** Ticket (`ATL-123`): retoma pelo ticket; numa tarefa nova, vai também para `aliases`. */
  readonly ticket?: string;
}

export interface WorkStartOutput extends DataEnvelope {
  /** `resumed`: tarefa aberta retomada, nada foi gravado. `created`: tarefa nova num commit. `choose`: nada foi feito. */
  readonly status: 'resumed' | 'created' | 'choose';
  readonly task: WorkTaskSummary | null;
  /** A nota inteira (corpo), em `resumed` e `created`. */
  readonly note: DataItem | null;
  /** Os arquivos de `files/` no disco, em `resumed` e `created`. */
  readonly files: readonly WorkFileOutput[];
  /** Quantos arquivos ficaram fora de `files` por serem muitos. */
  readonly files_truncated: number;
  /** Caminho absoluto da pasta `files/` (criada no disco se faltava). */
  readonly files_dir: string | null;
  /** Caminho da nota, relativo ao cérebro. */
  readonly path: string | null;
  /** Em `choose`: as tarefas abertas do escopo (ou as que casaram com o pedido, quando mais de uma casou). */
  readonly tasks: readonly WorkTaskSummary[];
  /** Em `created`: a operação e o commit. */
  readonly op: string | null;
  readonly commit: string | null;
  readonly warnings: readonly IssueOutput[];
  readonly next_step: string;
}

/** Um arquivo de texto enviado por um cliente sem acesso ao disco. */
export interface WorkFileInput {
  /** Caminho relativo dentro de `files/` (subpastas permitidas, sem `..`). */
  readonly name: string;
  readonly content: string;
}

export interface WorkSaveInput {
  readonly session_handle: string;
  /** Slug, id, título ou `projeto/slug`. Opcional quando a sessão tem tarefa ativa (`work_start`). */
  readonly task?: string;
  /** Só para desempatar `task` entre projetos. */
  readonly scope?: string;
  /** Onde o trabalho está agora: SUBSTITUI a seção `Estado`. */
  readonly state?: string;
  /** O que foi feito: uma linha no `Diário` por item. */
  readonly done?: readonly string[];
  /** SUBSTITUI o `Próximo passo`. */
  readonly next?: readonly string[];
  /** SUBSTITUI o `Plano`. */
  readonly plan?: readonly string[];
  /** Acrescentam (linha repetida é ignorada). */
  readonly findings?: readonly string[];
  readonly decisions?: readonly string[];
  readonly gotchas?: readonly string[];
  readonly files?: readonly WorkFileInput[];
}

/** Referência curta a uma tarefa. */
export interface WorkTaskRef {
  readonly id: string;
  readonly title: string;
  readonly slug: string;
  readonly project: string;
  readonly path: string;
}

export interface WorkSaveOutput {
  readonly op: string;
  /** `null` quando nada mudou. */
  readonly commit: string | null;
  /** `false`: a nota e os arquivos já estavam assim; nada foi gravado. */
  readonly changed: boolean;
  readonly task: WorkTaskRef;
  /** Arquivos de `files/` que entraram no commit (criados, alterados ou apagados). */
  readonly files_committed: readonly string[];
  readonly files_skipped: readonly WorkFileSkipped[];
  /** O que a seção `Arquivos` lista agora. */
  readonly files: readonly WorkFileOutput[];
  readonly warnings: readonly IssueOutput[];
  readonly next_step: string;
}

export interface WorkCloseInput {
  readonly session_handle: string;
  /** Opcional quando a sessão tem tarefa ativa. */
  readonly task?: string;
  readonly scope?: string;
  /** Estado final (substitui `Estado`). */
  readonly state?: string;
  readonly done?: readonly string[];
}

export interface WorkCloseOutput extends DataEnvelope {
  readonly op: string;
  readonly commit: string | null;
  readonly task: WorkTaskSummary;
  readonly files_skipped: readonly WorkFileSkipped[];
  /**
   * O que a tarefa juntou e pode virar memória durável. O Cabeção não tem LLM: quem decide o que é durável e grava
   * com `remember` é o agente.
   */
  readonly consolidate: {
    readonly findings: readonly string[];
    readonly decisions: readonly string[];
    readonly gotchas: readonly string[];
  };
  readonly warnings: readonly IssueOutput[];
  readonly next_step: string;
}

export interface WorkListInput {
  /** `project:<slug>` ou `global`: só as tarefas desse projeto. Sem ele, todas. */
  readonly scope?: string;
  /** Inclui as fechadas. Padrão: só as abertas. */
  readonly include_closed?: boolean;
  /** Padrão `DEFAULT_WORK_LIST_LIMIT`, máximo `MAX_WORK_LIST_LIMIT`. */
  readonly limit?: number;
}

export interface WorkListOutput extends DataEnvelope {
  /** Mais recentes primeiro. */
  readonly tasks: readonly WorkTaskSummary[];
  readonly total: number;
  readonly truncated: boolean;
}

export interface WorkPruneInput {
  /** Opcional: o `cabecao sync` chama sem sessão. */
  readonly session_handle?: string;
}

export interface WorkPruneOutput {
  /** `null` quando não havia nada a apagar. */
  readonly op: string | null;
  readonly commit: string | null;
  readonly pruned: readonly {
    readonly task: WorkTaskRef;
    /** A pasta `files/` apagada. */
    readonly path: string;
    /** Arquivos que estavam no git (os que não estavam também saem do disco). */
    readonly files: number;
  }[];
  /**
   * Pastas `files/` do arquivo morto sem nota ao lado (o que sobra de um `undo` de `work_close`) apagadas do disco: só
   * tinham arquivos fora do git. As que casavam com uma tarefa aberta voltaram para ela em vez de serem apagadas.
   */
  readonly orphans: readonly string[];
  /** Pastas que a limpeza pulou (link simbólico no caminho, nota ilegível...), com o motivo; as outras foram limpas. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

// ---------------------------------------------------------------------------------------------------------------
// Validação

function requireSession(value: unknown, tool: string): string {
  if (value === undefined || value === null) {
    throw invalid(`"session_handle" é obrigatório no ${tool}`, 'Use o session_handle que o recall devolveu.');
  }
  return sessionOf(value) as string;
}

/** Texto curto de uma linha (título, tarefa, branch, ticket); `undefined` quando não veio ou veio em branco. */
function line(ctx: BrainContext, value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid(`"${name}" deveria ser um texto`);
  const text = normalizeNfc(value).trim();
  if (text === '') return undefined;
  if (text.length > WORK_NAME_MAX_CHARS) throw invalid(`"${name}" passa de ${WORK_NAME_MAX_CHARS} caracteres`);
  assertAgentText(ctx, text, `o campo "${name}"`, 'name');
  return text;
}

/** Texto livre (`state`, `goal`): até `WORK_TEXT_MAX_CHARS`, linhas neutralizadas. `undefined` se veio em branco. */
function freeText(ctx: BrainContext, value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid(`"${name}" deveria ser um texto`);
  const text = normalizeNfc(value).replace(/\r\n?/g, '\n').trim();
  if (text === '') return undefined;
  if (text.length > WORK_TEXT_MAX_CHARS) {
    throw invalid(`"${name}" passa de ${WORK_TEXT_MAX_CHARS} caracteres; resuma`);
  }
  assertAgentText(ctx, text, `o campo "${name}"`, 'value');
  return neutralizeText(text);
}

/** Uma lista de itens, cada um numa linha só, sem caracteres de controle. */
function items(ctx: BrainContext, value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(`"${name}" deveria ser uma lista de textos`);
  if (value.length > WORK_LIST_MAX_ITEMS)
    throw invalid(`"${name}" tem itens demais: o limite é ${WORK_LIST_MAX_ITEMS}`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw invalid(`"${name}" deveria ser uma lista de textos`);
    const text = normalizeNfc(item)
      .replace(/\s*[\r\n]+\s*/g, ' ')
      .trim();
    if (text === '') continue;
    if (text.length > WORK_ITEM_MAX_CHARS) {
      throw invalid(`um item de "${name}" passa de ${WORK_ITEM_MAX_CHARS} caracteres; resuma`);
    }
    assertAgentText(ctx, text, `um item de "${name}"`, 'value');
    out.push(text);
  }
  return out;
}

/** Pasta do projeto de um escopo: `project:atlas` → `atlas`; `global` → `_global`. */
export function workProjectOf(scope: unknown): string {
  if (!isValidScope(scope)) throw invalid('"scope" deveria ser "global" ou "project:<slug>"');
  if (scope === 'global') return WORK_GLOBAL_PROJECT;
  const project = scope.slice('project:'.length);
  if (WORK_RESERVED_PROJECTS.includes(project.toLowerCase())) {
    throw invalid(
      `"${scope}" usa um nome reservado da área de trabalho (${WORK_RESERVED_PROJECTS.join(', ')})`,
      'Use outro nome de projeto, ou "global" para tarefas sem projeto.',
    );
  }
  const problem = dirNameProblem(project);
  if (problem !== null) throw invalid(`o projeto de "${scope}" não serve de nome de pasta: ${problem}`);
  return project;
}

const sameName = (a: string, b: string): boolean => normalizeNfc(a).toLowerCase() === normalizeNfc(b).toLowerCase();

/** Caminho de arquivo dentro de `files/` enviado em `files[]`, conferido e canônico. */
function fileName(ctx: BrainContext, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid('cada item de "files" precisa de "name": o caminho relativo dentro de files/');
  }
  assertAgentText(ctx, value, 'o nome de um arquivo de "files"', 'path');
  if (!isSafeRelativePath(value.trim())) {
    throw invalid(`"${value}" não é um caminho relativo dentro de files/ (sem "..", sem caminho absoluto)`);
  }
  const path = normalizeNfc(toPosixPath(value.trim()))
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  if (!isSafeRelativePath(path) || path.split('/').includes('..')) {
    throw invalid(`"${value}" não é um caminho relativo dentro de files/ (sem "..", sem caminho absoluto)`);
  }
  const segments = path.split('/');
  for (const segment of segments.slice(0, -1)) {
    const problem = segment.startsWith('.') ? 'pasta oculta' : dirNameProblem(segment);
    if (problem !== null) throw invalid(`a pasta "${segment}" de "${value}" não serve: ${problem}`);
  }
  const name = segments.at(-1) ?? '';
  const problem = name.startsWith('.') ? 'arquivo oculto' : fileNameProblem(name);
  if (problem !== null) throw invalid(`o nome "${name}" de "${value}" não serve: ${problem}`);
  if (isClientInstructionFile(path)) {
    throw invalid(
      `"${name}" é nome de arquivo de instrução de cliente de IA; um cliente o carregaria como instrução`,
      `Grave com outro nome (por exemplo "${name.replace(/\.md$/i, '')} (notas).md").`,
    );
  }
  return path;
}

function fileInputs(ctx: BrainContext, value: unknown): { name: string; data: Buffer }[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid('"files" deveria ser uma lista de { name, content }');
  if (value.length > WORK_SAVE_MAX_FILES) {
    throw invalid(`"files" tem arquivos demais: o limite é ${WORK_SAVE_MAX_FILES} por gravação`);
  }
  const out = new Map<string, { name: string; data: Buffer }>();
  for (const item of value) {
    if (!isRecord(item)) throw invalid('cada item de "files" deveria ser { name, content }');
    const name = fileName(ctx, item.name);
    if (typeof item.content !== 'string') throw invalid(`"content" de "${name}" deveria ser um texto`);
    out.set(name.toLowerCase(), { name, data: Buffer.from(item.content, 'utf8') });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------------------------------------------
// Tarefas no banco

interface TaskRecord {
  readonly note: IndexedNote;
  readonly location: TaskLocation;
}

/** Tarefas indexadas (abertas; com `closed`, também as fechadas), mais recentes primeiro. */
function taskRecords(ctx: BrainContext, closed = false): TaskRecord[] {
  return listNotes(ctx.index, { types: ['task'], includeArchived: closed }).flatMap((note) => {
    const location = taskLocationOf(note.path);
    if (location === null || (!closed && (location.archived || note.archived))) return [];
    return [{ note, location }];
  });
}

/** Tarefas que casam com `ref`: o id, `projeto/slug`, o slug ou, por último, o título. */
function matchTasks(records: readonly TaskRecord[], ref: string): TaskRecord[] {
  const id = ref.toUpperCase();
  if (isUlid(id)) {
    const byId = records.filter((record) => record.note.id === id);
    if (byId.length > 0) return byId;
  }
  const slash = ref.indexOf('/');
  if (slash > 0) {
    const project = ref.slice(0, slash);
    const slug = ref.slice(slash + 1);
    const byPath = records.filter(
      (record) => sameName(record.location.project, project) && sameName(record.location.task, slug),
    );
    if (byPath.length > 0) return byPath;
  }
  const bySlug = records.filter((record) => sameName(record.location.task, ref));
  if (bySlug.length > 0) return bySlug;
  return records.filter((record) => sameName(record.note.title ?? '', ref));
}

const textField = (frontmatter: Readonly<Record<string, unknown>>, key: string): string | null => {
  const value = frontmatter[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() || null : null;
};

function refOf(record: TaskRecord, path = record.note.path): WorkTaskRef {
  return {
    id: record.note.id,
    title: record.note.title ?? record.location.task,
    slug: record.location.task,
    project: record.location.project,
    path,
  };
}

async function summaryOf(ctx: BrainContext, record: TaskRecord): Promise<WorkTaskSummary> {
  let next: string | null = null;
  try {
    next = firstNextStep((await readNote(ctx.root, record.note.path)).note.body);
  } catch {
    // apagada desde a varredura
  }
  const fm = record.note.frontmatter;
  const archived = record.location.archived || record.note.archived;
  return {
    ...refOf(record),
    scope: record.note.scope,
    status: archived ? 'closed' : 'open',
    branch: textField(fm, 'branch'),
    ticket: textField(fm, 'ticket'),
    created: record.note.created,
    updated: record.note.updated,
    closed_at: archived ? record.note.validUntil : null,
    files_expire_at: archived ? record.note.expiresAt : null,
    next_step: next,
  };
}

/** A tarefa aberta de `ref` (com `scope`, só naquele projeto). Lança `not_found` ou, se ambígua, `invalid_argument`. */
async function resolveOpenTask(ctx: BrainContext, ref: string, scope: string | undefined): Promise<TaskRecord> {
  const project = scope === undefined ? undefined : workProjectOf(scope);
  const matches = await withFreshIndex(ctx, () =>
    matchTasks(
      taskRecords(ctx).filter((record) => project === undefined || sameName(record.location.project, project)),
      ref,
    ),
  );
  if (matches.length === 0) {
    throw new BrainError('not_found', `nenhuma tarefa aberta casa com "${ref}"`, {
      nextStep:
        'Chame work_start com scope e task (slug, id ou título) para retomar uma tarefa aberta, ou com title para criar uma.',
    });
  }
  if (matches.length > 1) {
    throw new BrainError(
      'invalid_argument',
      `"${ref}" casa com ${matches.length} tarefas abertas: ${matches.map((record) => `${record.location.project}/${record.location.task}`).join(', ')}`,
      { nextStep: 'Passe o id da tarefa, ou "projeto/slug".' },
    );
  }
  return matches[0] as TaskRecord;
}

/** A tarefa pedida, ou a ativa da sessão. */
async function taskRefOf(ctx: BrainContext, session: string, value: unknown, tool: string): Promise<string> {
  const ref = line(ctx, value, 'task');
  if (ref !== undefined) return ref;
  const active = await activeTaskOf(ctx.root, session);
  if (active === null) {
    throw new BrainError('not_found', `esta sessão não tem tarefa ativa; informe "task" no ${tool}`, {
      nextStep:
        'Chame work_start (com scope e task ou title) para abrir ou retomar a tarefa, e use o mesmo session_handle.',
    });
  }
  return active.id;
}

// ---------------------------------------------------------------------------------------------------------------
// Arquivos de `files/`

const absolute = (ctx: BrainContext, path: string): string => join(ctx.root, ...path.split('/'));

const codeSpan = (text: string): string => (text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``);

/**
 * Linhas da seção `Arquivos`: caminho relativo à pasta da tarefa, em código, e o tamanho. Ordem de código. Um nome com
 * caractere de controle nunca chega aqui (a guarda o deixa fora do git e da lista), mas por garantia fica de fora:
 * uma quebra de linha nele forjaria uma seção na nota.
 */
function filesListing(files: readonly WorkFileOutput[]): string[] {
  return [...files]
    .filter((file) => !CONTROL_CHAR_RE.test(file.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((file) => `- ${codeSpan(file.name)} · ${formatBytes(file.bytes)}`);
}

/** Arquivos da pasta `files/` no disco (recursivo), em ordem de caminho. Pasta que não existe: nenhum. */
async function diskFiles(ctx: BrainContext, filesDir: string): Promise<{ path: string; bytes: number }[]> {
  const out: { path: string; bytes: number }[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(absolute(ctx, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() || entry.isSymbolicLink()) {
        const info = await lstat(absolute(ctx, child)).catch(() => null);
        if (info !== null) out.push({ path: normalizeNfc(child), bytes: info.size });
      }
    }
  };
  await walk(filesDir);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Arquivos rastreados pelo git (no índice) dentro de `dir`. */
async function trackedFiles(ctx: BrainContext, dir: string): Promise<Set<string>> {
  const { stdout } = await runGit(['--literal-pathspecs', 'ls-files', '-z', '--', dir], { cwd: ctx.root });
  return new Set(stdout.split('\0').filter((path) => path !== ''));
}

/** Arquivos não rastreados e ignorados (`.gitignore`, `.git/info/exclude`) dentro de `dir`. */
async function ignoredFiles(ctx: BrainContext, dir: string): Promise<string[]> {
  const { stdout } = await runGit(
    ['--literal-pathspecs', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', dir],
    { cwd: ctx.root },
  );
  return stdout.split('\0').filter((path) => path !== '');
}

/**
 * A impressão de um arquivo conferido: tamanho, hora da última mudança e inode, lidos sem seguir link simbólico.
 * `null` para "não existe". É o que `beforeCommit` compara para saber se o arquivo mudou depois da conferência.
 */
type FileStampLite = { readonly size: number; readonly mtimeMs: number; readonly ino: number } | null;

async function stampOf(path: string): Promise<FileStampLite> {
  const info = await lstat(path).catch(() => null);
  return info === null ? null : { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino };
}

const sameStamp = (a: FileStampLite, b: FileStampLite): boolean =>
  a === null || b === null ? a === b : a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

/** O conteúdo de um arquivo do disco para a guarda: o destino de um link, ou o arquivo pequeno inteiro; senão `null`. */
async function contentFor(file: string, info: import('node:fs').Stats): Promise<Buffer | null> {
  try {
    if (info.isSymbolicLink()) return await readlink(file, { encoding: 'buffer' });
    if (info.size <= 1 << 20) return await readFile(file);
  } catch {
    // a guarda lê de novo (e relata `unreadable` se não der)
  }
  return null;
}

/** O plano dos arquivos de uma gravação: o que entra no commit, o que fica de fora e a lista final. */
interface FilesPlan {
  prepared: PreparedFiles | undefined;
  /** Caminhos no commit; `beforeCommit` tira os que mudaram depois de conferidos. */
  committed: string[];
  readonly skipped: WorkFileSkipped[];
  /** O que a seção `Arquivos` lista depois da gravação (só o que está ou vai estar no git). */
  listing: WorkFileOutput[];
}

interface PlanOptions {
  /** Fechamento: um arquivo rastreado que não passou na guarda sai do git (não vai para o lugar novo) e da lista. */
  readonly closing?: boolean;
  /** Regrava a seção `Arquivos` da nota quando `beforeCommit` tirou um arquivo do commit. */
  readonly relist?: (listing: readonly WorkFileOutput[]) => Promise<void>;
}

const skipOf = (path: string, problem: Omit<WorkFileSkipped, 'path' | 'on_disk'>, onDisk = true): WorkFileSkipped => ({
  path,
  reason: problem.reason,
  detail: problem.detail,
  on_disk: onDisk,
});

/**
 * Os caminhos novos (`add`) do commit que o git ignora agora por uma regra do USUÁRIO: o `git add` sem `-f` falharia
 * neles e derrubaria a gravação inteira. Um padrão do Cabeção já foi tirado em `apply`.
 */
async function ignoredAdds(ctx: BrainContext, paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [path, match] of await ignoredBy(ctx.root, paths)) {
    out.set(
      path,
      `o git ignora este nome por uma regra do usuário (${match.source}:${match.line}: ${match.pattern}); ficou só no disco desta máquina`,
    );
  }
  return out;
}

/**
 * Junta as mudanças de `files/` no disco (novas, alteradas, apagadas, pelo `git status`, que já respeita o
 * `.gitignore` e o `.git/info/exclude`), os arquivos do disco que o próprio Cabeção pôs no exclude e agora passam na
 * guarda, e os arquivos enviados em `files[]`. Cada arquivo que iria para o commit passa pela guarda
 * (`guardWorkFile`); o que não passa fica só no disco e, se não está no git, vai para o bloco do Cabeção no
 * `.git/info/exclude`. Um nome que uma regra do USUÁRIO ignora (`.gitignore`, as linhas dele no exclude) fica fora do
 * commit (`ignored`) sem derrubar a gravação. O que vai para o commit tem a impressão anotada (`stampOf`), e
 * `beforeCommit` tira do commit o que mudou desde a conferência.
 */
async function planFiles(
  ctx: BrainContext,
  dir: string,
  inputs: readonly { name: string; data: Buffer }[],
  summary: CommitChange,
  options: PlanOptions = {},
): Promise<FilesPlan> {
  const filesDir = `${dir}/${WORK_FILES_DIR}`;
  const tracked = await trackedFiles(ctx, filesDir);
  const entries: StatusEntry[] = await statusPorcelain(ctx.root, { paths: [filesDir] });
  const include = new Map<string, 'add' | 'update' | 'delete'>();
  const skipped = new Map<string, WorkFileSkipped>();
  const exclude = new Set<string>();
  const unexclude = new Set<string>();
  const writes = new Map<string, Buffer>();
  const sizes = new Map<string, number>();
  /** A impressão conferida de cada caminho do commit; a dos escritos por `apply` é anotada lá. */
  const stamps = new Map<string, FileStampLite>();

  /** Um arquivo do disco que iria para o commit: guarda e impressão. `false` quando não passou. */
  const checkDisk = async (path: string, info: import('node:fs').Stats): Promise<WorkGuardProblem | null> => {
    const file = absolute(ctx, path);
    const data = await contentFor(file, info);
    const size = data?.length ?? info.size;
    const problem = await guardWorkFile(path, file, data, size);
    if (problem === null) {
      sizes.set(path, size);
      stamps.set(path, { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino });
    }
    return problem;
  };

  for (const entry of entries) {
    for (const path of [entry.path, entry.origPath]) {
      if (path === undefined || path.endsWith('/') || include.has(path) || skipped.has(path)) continue;
      if (!path.startsWith(`${filesDir}/`)) continue;
      const untracked = entry.index === '?' && !tracked.has(path);
      const info = await lstat(absolute(ctx, path)).catch(() => null);
      if (info === null) {
        if (tracked.has(path)) {
          include.set(path, 'delete');
          stamps.set(path, null);
        }
        continue;
      }
      if (!info.isFile() && !info.isSymbolicLink()) continue;
      const problem = await checkDisk(path, info);
      if (problem !== null) {
        skipped.set(path, skipOf(path, problem));
        if (untracked && problem.reason !== 'unreadable') exclude.add(path);
        continue;
      }
      include.set(path, tracked.has(path) ? 'update' : 'add');
    }
  }

  // os do disco que o Cabeção pôs no exclude numa gravação anterior e agora passam na guarda voltam para o git (os que
  // continuam recusados ficam como estão, sem relatar de novo)
  const hidden = await ignoredFiles(ctx, filesDir);
  for (const [path, match] of await ignoredBy(ctx.root, hidden)) {
    if (!match.ours || include.has(path) || skipped.has(path)) continue;
    const info = await lstat(absolute(ctx, path)).catch(() => null);
    if (info === null || (!info.isFile() && !info.isSymbolicLink())) continue;
    if ((await checkDisk(path, info)) !== null) continue;
    unexclude.add(path);
    include.set(path, 'add');
  }

  const previous = new Map<string, Buffer | null>();
  // nunca através de link simbólico: um caminho de `files[]` que passa por um recusa a gravação antes de tudo
  for (const input of inputs) await resolveVaultPath(ctx.root, `${filesDir}/${input.name}`, { write: true });
  const inputIgnored = await ignoredBy(
    ctx.root,
    inputs.map((input) => `${filesDir}/${input.name}`).filter((path) => !tracked.has(path)),
  );
  for (const input of inputs) {
    const path = `${filesDir}/${input.name}`;
    skipped.delete(path);
    include.delete(path);
    unexclude.delete(path);
    stamps.delete(path);
    // nunca através de link simbólico: nem para ler o que existe, nem para gravar
    const file = await resolveVaultPath(ctx.root, path, { write: true });
    // o caminho pedido pode já existir com outra grafia (macOS e Windows não diferenciam maiúsculas)
    const current = await readFile(file).catch(() => null);
    const problem = await guardWorkFile(path, file, input.data, input.data.length);
    if (problem !== null) {
      if (tracked.has(path)) {
        // a versão anterior continua no disco e no git: o conteúdo recusado não é gravado em lugar nenhum
        skipped.set(
          path,
          skipOf(
            path,
            {
              reason: problem.reason,
              detail: `${problem.detail}; não foi gravado: o arquivo já está no git e ficou com a versão anterior`,
            },
            false,
          ),
        );
      } else {
        // fica só no disco desta máquina, fora do git
        skipped.set(path, skipOf(path, problem));
        writes.set(path, input.data);
        previous.set(path, current);
        exclude.add(path);
      }
      continue;
    }
    const ignored = inputIgnored.get(path);
    if (ignored !== undefined && !ignored.ours) {
      // uma regra do usuário ignora este nome: fica só no disco, e a regra é dele
      skipped.set(
        path,
        skipOf(path, {
          reason: 'ignored',
          detail: `o git ignora este nome por uma regra do usuário (${ignored.source}:${ignored.line}: ${ignored.pattern}); ficou só no disco desta máquina`,
        }),
      );
      if (current?.equals(input.data) !== true) {
        writes.set(path, input.data);
        previous.set(path, current);
      }
      continue;
    }
    if (ignored?.ours === true) unexclude.add(path);
    const unchanged = current?.equals(input.data) === true;
    if (!unchanged) {
      writes.set(path, input.data);
      previous.set(path, current);
    }
    if (!unchanged || !tracked.has(path)) include.set(path, tracked.has(path) ? 'update' : 'add');
    else if (entries.some((entry) => entry.path === path)) include.set(path, 'update');
    if (unchanged && include.has(path)) stamps.set(path, await stampOf(file));
    sizes.set(path, input.data.length);
  }

  // a lista final: o que está (ou vai ficar) no git, com o tamanho do disco
  const listed = new Map<string, number>();
  for (const path of tracked) {
    if (include.get(path) === 'delete') continue;
    // no fechamento, o rastreado recusado não vai para o lugar novo: sai do git
    if (options.closing === true && skipped.has(path)) continue;
    const size = sizes.get(path) ?? (await lstat(absolute(ctx, path)).catch(() => null))?.size;
    if (size !== undefined) listed.set(path, size);
  }
  for (const [path, action] of include) if (action !== 'delete') listed.set(path, sizes.get(path) ?? 0);
  const toListing = (): WorkFileOutput[] =>
    [...listed]
      .filter(([path]) => !CONTROL_CHAR_RE.test(path))
      .map(([path, bytes]) => ({ path, name: path.slice(dir.length + 1), bytes }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const plan: FilesPlan = {
    prepared: undefined,
    committed: [...include.keys()].sort(),
    skipped: [],
    listing: toListing(),
  };
  const sortSkipped = (): void => {
    plan.skipped.splice(0, plan.skipped.length, ...[...skipped.values()].sort((a, b) => (a.path < b.path ? -1 : 1)));
  };
  sortSkipped();
  const hasWork = plan.committed.length > 0 || writes.size > 0 || exclude.size > 0 || unexclude.size > 0;
  if (!hasWork) return plan;
  const lineOf = (path: string): string => `${include.get(path)}: ${path}`;
  plan.prepared = {
    paths: plan.committed,
    lines: plan.committed.map(lineOf),
    summary,
    apply: async () => {
      for (const [path, data] of writes) {
        const target = await resolveVaultPath(ctx.root, path, { write: true });
        await writeFileAtomic(target, data);
        if (include.has(path)) stamps.set(path, await stampOf(target));
      }
      if (exclude.size > 0) await excludeLocally(ctx.root, [...exclude]);
      if (unexclude.size > 0) await unexcludeLocally(ctx.root, [...unexclude]);
    },
    beforeCommit: async () => {
      // mudou depois de conferido: fica para a próxima gravação (ou o sync), que confere o conteúdo novo
      const dropped = new Set<string>();
      for (const path of plan.committed) {
        if (stamps.has(path) && !sameStamp(stamps.get(path) ?? null, await stampOf(absolute(ctx, path)))) {
          dropped.add(path);
        }
      }
      // um nome que uma regra do usuário passou a ignorar (ou ignorava por baixo do padrão do Cabeção)
      const adds = plan.committed.filter((path) => include.get(path) === 'add' && !dropped.has(path));
      for (const [path, detail] of await ignoredAdds(ctx, adds)) {
        dropped.add(path);
        skipped.set(path, skipOf(path, { reason: 'ignored', detail }));
      }
      if (dropped.size === 0) return undefined;
      for (const path of dropped) {
        listed.delete(path);
        if (tracked.has(path)) {
          // continua no git com a versão anterior
          const size = (await lstat(absolute(ctx, path)).catch(() => null))?.size;
          if (size !== undefined) listed.set(path, size);
        }
      }
      plan.committed = plan.committed.filter((path) => !dropped.has(path));
      plan.listing = toListing();
      sortSkipped();
      await options.relist?.(plan.listing);
      return { paths: plan.committed, lines: plan.committed.map(lineOf) };
    },
    rollback: async () => {
      for (const [path, data] of previous) {
        try {
          // só pelo caminho conferido: um link simbólico no caminho recusa, e nada é escrito fora do cérebro
          const target = await resolveVaultPath(ctx.root, path, { write: true });
          if (data === null) await rm(target, { force: true });
          else await writeFileAtomic(target, data);
        } catch {
          // melhor esforço
        }
      }
    },
  };
  return plan;
}

/** A pasta `files/` da tarefa no disco (criada se faltar, nunca através de link simbólico). Devolve o caminho absoluto. */
async function ensureFilesDir(ctx: BrainContext, dir: string): Promise<string> {
  const path = `${dir}/${WORK_FILES_DIR}`;
  const target = await resolveVaultPath(ctx.root, path, { write: true });
  await mkdir(target, { recursive: true });
  return target;
}

async function filesOnDisk(ctx: BrainContext, dir: string): Promise<{ files: WorkFileOutput[]; truncated: number }> {
  const all = await diskFiles(ctx, `${dir}/${WORK_FILES_DIR}`);
  return {
    files: all.slice(0, MAX_LISTED_FILES).map((file) => ({ ...file, name: file.path.slice(dir.length + 1) })),
    truncated: Math.max(0, all.length - MAX_LISTED_FILES),
  };
}

/** Regrava só a seção `Arquivos` de uma nota de tarefa no disco (depois que `beforeCommit` tirou um arquivo). */
async function rewriteListing(ctx: BrainContext, notePath: string, listing: readonly WorkFileOutput[]): Promise<void> {
  const file = await resolveVaultPath(ctx.root, notePath, { write: true });
  const text = await readFile(file, 'utf8');
  const match = /^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/.exec(text);
  const head = match?.[1] ?? '';
  const body = match?.[2] ?? text;
  const parsed = parseTaskBody(body);
  setSection(parsed, 'files', filesListing(listing));
  await writeFileAtomic(file, `${head}${renderTaskBody(parsed)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Órfãos do arquivo morto

/**
 * Pastas de tarefa no arquivo morto (`work/_archive/<projeto>/<pasta>`) sem nota ao lado, com uma pasta `files/`: o
 * que sobra de um `undo` de `work_close` (os arquivos fora do git não voltam com o `undo`, que só desfaz o commit).
 */
async function orphanDirs(ctx: BrainContext, project?: string): Promise<string[]> {
  const projects =
    project !== undefined ? [project] : await readdir(absolute(ctx, WORK_ARCHIVE_DIR)).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of projects) {
    const projectDir = `${WORK_ARCHIVE_DIR}/${name}`;
    const info = await lstat(absolute(ctx, projectDir)).catch(() => null);
    if (info === null || !info.isDirectory()) continue;
    for (const entry of await readdir(absolute(ctx, projectDir), { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const taskDirPath = `${projectDir}/${entry.name}`;
      const children = await readdir(absolute(ctx, taskDirPath)).catch(() => [] as string[]);
      if (children.some((child) => /\.md$/i.test(child))) continue;
      if (!children.some((child) => child.toLowerCase() === WORK_FILES_DIR)) continue;
      out.push(taskDirPath);
    }
  }
  return out.sort();
}

/** Arquivos (e links) dentro de `dir`, relativos a ele, sem seguir link simbólico. */
async function walkNoFollow(base: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const entries = await readdir(rel === '' ? base : join(base, ...rel.split('/')), { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else out.push(child);
    }
  };
  await walk('');
  return out.sort();
}

/** Apaga as pastas vazias de `dir` para cima, até `stop` (exclusive). Nunca apaga pasta com conteúdo. */
async function removeEmptyDirs(ctx: BrainContext, dir: string, stop: string): Promise<void> {
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(absolute(ctx, rel), { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await walk(`${rel}/${entry.name}`);
    }
    await rmdir(absolute(ctx, rel)).catch(() => undefined);
  };
  await walk(dir);
  for (let current = dir.slice(0, dir.lastIndexOf('/')); current.length > stop.length; ) {
    await rmdir(absolute(ctx, current)).catch(() => undefined);
    current = current.slice(0, current.lastIndexOf('/'));
  }
}

/**
 * Traz de volta para a pasta `files/` da tarefa aberta os arquivos que um `undo` de `work_close` deixou no arquivo
 * morto (`work/_archive/<projeto>/<slug>` ou `<slug>-<n>`, sem nota ao lado). Não sobrescreve o que já existe na
 * tarefa (o que não pôde voltar fica onde estava), não segue link simbólico e não mexe numa pasta com arquivo no git
 * (aí não é sobra de `undo`). Uma pasta `<slug>-<n>` que é de outra tarefa aberta com esse nome fica para ela.
 */
async function restoreOrphans(ctx: BrainContext, location: TaskLocation): Promise<void> {
  if (location.archived) return;
  const slug = location.task.toLowerCase();
  const suffixed = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`);
  for (const orphan of await orphanDirs(ctx, location.project)) {
    const name = orphan.slice(orphan.lastIndexOf('/') + 1).toLowerCase();
    if (name !== slug && !suffixed.test(name)) continue;
    if (name !== slug && (await lstat(absolute(ctx, taskDir(location.project, name))).catch(() => null)) !== null) {
      continue;
    }
    try {
      await restoreOrphan(ctx, orphan, location.dir);
    } catch {
      // melhor esforço: o que não voltou continua no arquivo morto, e o prune decide depois
    }
  }
}

async function restoreOrphan(ctx: BrainContext, orphan: string, dir: string): Promise<void> {
  const from = `${orphan}/${WORK_FILES_DIR}`;
  const source = await resolveVaultPath(ctx.root, from, { write: true });
  const info = await lstat(source);
  if (!info.isDirectory()) return;
  if ((await trackedFiles(ctx, from)).size > 0) return;
  for (const rel of await walkNoFollow(source)) {
    const target = `${dir}/${WORK_FILES_DIR}/${rel}`;
    if ((await lstat(absolute(ctx, target)).catch(() => null)) !== null) continue;
    const resolved = await resolveVaultPath(ctx.root, target, { write: true });
    await mkdir(dirname(resolved), { recursive: true });
    await rename(join(source, ...rel.split('/')), resolved);
  }
  await removeEmptyDirs(ctx, from, WORK_ARCHIVE_DIR);
}

// ---------------------------------------------------------------------------------------------------------------
// Datas

const pad = (n: number): string => String(n).padStart(2, '0');

/** `AAAA-MM-DD` daqui a `days` dias, no fuso da máquina. */
function addDays(now: Date, days: number): string {
  return localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12));
}

/** Linha do diário: `AAAA-MM-DD HH:MM · agent:<cliente> · <texto>`. */
function journalLine(ctx: BrainContext, now: Date, text: string): string {
  const who = ctx.actor === 'human' ? 'human' : `agent:${ctx.client}`;
  return `${localDate(now)} ${pad(now.getHours())}:${pad(now.getMinutes())} · ${who} · ${text}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Corpo de uma gravação

interface BodyUpdate {
  readonly state?: readonly string[] | undefined;
  readonly next?: readonly string[];
  readonly plan?: readonly string[];
  readonly findings?: readonly string[];
  readonly decisions?: readonly string[];
  readonly gotchas?: readonly string[];
  readonly journal?: readonly string[];
  /** Linhas geradas da seção `Arquivos` (sempre regeneradas). */
  readonly files?: readonly string[];
  /** A linha de referência (`taskRefLine`), refeita do frontmatter; `undefined` não mexe nela. */
  readonly refLine?: string | null;
}

/** A linha de referência a partir do frontmatter da nota. */
const refLineOf = (frontmatter: Readonly<Record<string, unknown>>): string | null =>
  taskRefLine(textField(frontmatter, 'ticket'), textField(frontmatter, 'branch'));

function updatedBody(current: string, update: BodyUpdate): string {
  const body = parseTaskBody(current);
  if (update.refLine !== undefined) setRefLine(body, update.refLine);
  if (update.state !== undefined) setSection(body, 'state', update.state);
  for (const key of ['next', 'plan'] as const) {
    const list = update[key];
    if (list !== undefined && list.length > 0) setSection(body, key, list.map(bullet));
  }
  for (const key of ['findings', 'decisions', 'gotchas'] as const) {
    const list = update[key] ?? [];
    if (list.length > 0) setSection(body, key, appendItems(sectionOf(body, key), list, WORK_LIST_MAX_ITEMS, true));
  }
  const journal = update.journal ?? [];
  if (journal.length > 0) {
    setSection(body, 'journal', appendItems(sectionOf(body, 'journal'), journal, WORK_JOURNAL_MAX_LINES, false));
  }
  if (update.files !== undefined) setSection(body, 'files', update.files);
  return renderTaskBody(body);
}

// ---------------------------------------------------------------------------------------------------------------
// workStart

const START_NEXT_STEP =
  'Trabalhe na tarefa e grave o andamento com work_save (state, done, next, findings, decisions, gotchas) a cada ' +
  'avanço relevante, passando o session_handle; arquivos temporários vão na pasta files_dir. Ao terminar, work_close ' +
  'e remember do que for durável.';

/**
 * Um slug que daria um arquivo de controle: `<slug>.md` com nome de arquivo de instrução de cliente de IA (`gemini.md`
 * abre como `GEMINI.md` no macOS e no Windows, e um cliente o carregaria como instrução, com o `goal` do agente
 * dentro) ou no formato de cópia de conflito do sync. Conta como ocupado e recebe sufixo.
 */
function reservedSlug(project: string, slug: string): boolean {
  const path = `${taskDir(project, slug)}/${slug}.md`;
  return isClientInstructionFile(path) || isConflictCopyPath(path) || isConflictCopyPath(path.toLowerCase());
}

/** Slug livre no projeto (abertas e fechadas) e no cérebro inteiro (para `[[slug]]` não ficar ambíguo). */
async function uniqueTaskSlug(ctx: BrainContext, project: string, title: string, id: string): Promise<string> {
  const base =
    (slugify(title).slice(0, WORK_SLUG_MAX_CHARS).replace(/-+$/, '') || id.toLowerCase()).replace(/^_+/, '') ||
    id.toLowerCase();
  const taken = new Set<string>();
  for (const dir of [`${WORK_DIR}/${project}`, `${WORK_ARCHIVE_DIR}/${project}`]) {
    try {
      for (const name of await readdir(absolute(ctx, dir))) taken.add(normalizeNfc(name).toLowerCase());
    } catch {
      // projeto sem tarefas ainda
    }
  }
  const stems = await withFreshIndex(ctx, () =>
    connection(ctx.index)
      .prepare('select path from notes')
      .all()
      .map((row) => {
        const path = String(row.path);
        return normalizeNfc(path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '')).toLowerCase();
      }),
  );
  for (const stem of stems) taken.add(stem);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(candidate) && !reservedSlug(project, candidate)) return candidate;
  }
}

function startChoose(tasks: WorkTaskSummary[], hint: string): WorkStartOutput {
  return {
    data_notice: DATA_NOTICE,
    status: 'choose',
    task: null,
    note: null,
    files: [],
    files_truncated: 0,
    files_dir: null,
    path: null,
    tasks,
    op: null,
    commit: null,
    warnings: [],
    next_step: hint,
  };
}

export async function workStart(ctx: BrainContext, input: WorkStartInput): Promise<WorkStartOutput> {
  if (!isRecord(input)) throw invalid('work_start precisa de um objeto com session_handle e scope');
  const session = requireSession(input.session_handle, 'work_start');
  if (input.scope === undefined || input.scope === null) {
    throw invalid('"scope" é obrigatório no work_start: "project:<slug>" ou "global"');
  }
  const project = workProjectOf(input.scope);
  const scope = input.scope;
  const ref = line(ctx, input.task, 'task');
  const title = line(ctx, input.title, 'title');
  const branch = line(ctx, input.branch, 'branch');
  const ticket = line(ctx, input.ticket, 'ticket');
  const goal = freeText(ctx, input.goal, 'goal');

  // procura por `task`; sem ele, pelo ticket; sem ele, pela branch (o primeiro critério que veio decide)
  const { inScope, matches } = await withFreshIndex(ctx, () => {
    const records = taskRecords(ctx).filter((record) => sameName(record.location.project, project));
    let found: TaskRecord[] = [];
    if (ref !== undefined) found = matchTasks(records, ref);
    else if (ticket !== undefined) {
      found = records.filter((record) => sameName(textField(record.note.frontmatter, 'ticket') ?? '', ticket));
    } else if (branch !== undefined) {
      found = records.filter((record) => textField(record.note.frontmatter, 'branch') === branch);
    }
    return { inScope: records, matches: found };
  });

  if (matches.length > 1) {
    const tasks = await Promise.all(matches.map((record) => summaryOf(ctx, record)));
    return startChoose(
      tasks,
      `Mais de uma tarefa aberta casou com o pedido. Chame work_start de novo com "task" (o id ou o slug) da que quer retomar${title === undefined ? '' : ', ou com outro título para criar uma nova'}.`,
    );
  }
  const match = matches[0];
  if (match !== undefined) {
    let body: string;
    try {
      body = (await readNote(ctx.root, match.note.path)).note.body;
    } catch {
      throw new BrainError('not_found', `a nota da tarefa sumiu do disco (${match.note.path})`, {
        nextStep: 'Rode work_start de novo.',
      });
    }
    const filesDir = await ensureFilesDir(ctx, match.location.dir);
    // o que um `undo` de `work_close` deixou no arquivo morto volta para a tarefa
    await withWriteLock(ctx, () => restoreOrphans(ctx, match.location));
    const { files, truncated } = await filesOnDisk(ctx, match.location.dir);
    const summary = await summaryOf(ctx, match);
    await setActiveTask(
      ctx.root,
      session,
      { id: match.note.id, path: match.note.path, title: summary.title, scope: match.note.scope ?? scope },
      ctx.now(),
    );
    return {
      data_notice: DATA_NOTICE,
      status: 'resumed',
      task: summary,
      note: dataItem(match.note, 'current', 'note', body),
      files,
      files_truncated: truncated,
      files_dir: filesDir,
      path: match.note.path,
      tasks: [],
      op: null,
      commit: null,
      warnings: [],
      next_step: START_NEXT_STEP,
    };
  }

  if (title === undefined) {
    const tasks = await Promise.all(inScope.map((record) => summaryOf(ctx, record)));
    const asked = ref ?? ticket ?? branch;
    return startChoose(
      tasks,
      `${asked === undefined ? '' : `Nenhuma tarefa aberta casou com "${asked}". `}${
        tasks.length === 0 ? 'Não há tarefa aberta neste escopo. ' : ''
      }Para retomar, chame work_start de novo com "task" (slug ou id) de uma das tarefas; para criar uma, com "title" (e, se houver, goal, branch e ticket).`,
    );
  }

  // criar
  const now = ctx.now();
  const day = localDate(now);
  const origin = ctx.actor === 'human' ? 'human' : `agent:${ctx.client}`;
  const id = ulid(now.getTime());
  let created: { path: string; dir: string; slug: string; frontmatter: Record<string, unknown>; body: string } | null =
    null;
  const out = await executeBatch(ctx, session, async (config) => {
    const slug = await uniqueTaskSlug(ctx, project, title, id);
    const dir = taskDir(project, slug);
    const path = `${dir}/${slug}.md`;
    // a mesma conferência das outras escritas de agente, no caminho final
    assertAgentMayWrite(ctx, path, 'create');
    const fields: Record<string, unknown> = {
      title,
      ...(ticket === undefined ? {} : { aliases: [ticket] }),
      scope,
      ...(branch === undefined ? {} : { branch }),
      ...(ticket === undefined ? {} : { ticket }),
    };
    const frontmatter: Record<string, unknown> = {
      id,
      type: 'task',
      ...fields,
      tags: [],
      sources: [],
      trust: ctx.actor === 'human' ? 'high' : 'medium',
      origin,
      created: day,
      updated: day,
    };
    const parsed: TaskBody = {
      preamble: [`# ${title}`],
      sections: goal === undefined ? [] : [{ raw: `## ${LABEL_OF.get('goal')}`, key: 'goal', lines: goal }],
    };
    setRefLine(parsed, taskRefLine(ticket, branch));
    const withGoal = renderTaskBody(parsed);
    created = { path, dir, slug, frontmatter, body: withGoal };
    const step: Prepared = {
      target: null,
      checks: [
        { where: 'content', field: null, text: withGoal },
        { where: 'path', field: 'path', text: path },
        ...frontmatterTargets(fields, config),
      ],
      warnings: [],
      apply: () => createNote(ctx.root, config, { type: 'task', origin, path, body: withGoal, frontmatter, now }),
    };
    return { steps: [step] };
  });
  const made = created as {
    path: string;
    dir: string;
    slug: string;
    frontmatter: Record<string, unknown>;
    body: string;
  } | null;
  const result = out.results[0];
  if (made === null || result === undefined) throw new BrainError('invalid_argument', 'a tarefa não foi criada');
  const filesDir = await ensureFilesDir(ctx, made.dir);
  await setActiveTask(ctx.root, session, { id, path: result.path, title, scope }, now);
  const note = {
    id,
    path: result.path,
    type: 'task',
    title,
    scope,
    trust: String(made.frontmatter.trust),
    origin,
    frontmatter: made.frontmatter,
  };
  return {
    data_notice: DATA_NOTICE,
    status: 'created',
    task: {
      id,
      title,
      slug: made.slug,
      project,
      scope,
      path: result.path,
      status: 'open',
      branch: branch ?? null,
      ticket: ticket ?? null,
      created: day,
      updated: day,
      closed_at: null,
      files_expire_at: null,
      next_step: null,
    },
    note: dataItem(note, 'current', 'note', made.body),
    files: [],
    files_truncated: 0,
    files_dir: filesDir,
    path: result.path,
    tasks: [],
    op: out.op,
    commit: out.commit,
    warnings: out.warnings,
    next_step: START_NEXT_STEP,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// workSave

/**
 * A frase do `next_step` sobre os arquivos que ficaram fora do commit, dizendo o que aconteceu com cada grupo: os que
 * estão só no disco desta máquina e os `files[]` recusados num caminho já rastreado, que não foram gravados.
 */
function skippedText(skipped: readonly WorkFileSkipped[]): string {
  if (skipped.length === 0) return '';
  const onDisk = skipped.filter((item) => item.on_disk).length;
  const nowhere = skipped.length - onDisk;
  const parts: string[] = [];
  if (onDisk > 0) {
    parts.push(
      onDisk === 1
        ? 'um está só no disco desta máquina, fora do git'
        : `${onDisk} estão só no disco desta máquina, fora do git`,
    );
  }
  if (nowhere > 0) {
    parts.push(
      nowhere === 1
        ? 'um não foi gravado (já estava no git, e o conteúdo novo não passou na guarda: ficou a versão anterior)'
        : `${nowhere} não foram gravados (já estavam no git, e o conteúdo novo não passou na guarda: ficou a versão anterior)`,
    );
  }
  return ` ${skipped.length === 1 ? 'Um arquivo ficou' : `${skipped.length} arquivos ficaram`} fora do commit (veja files_skipped): ${parts.join('; ')}.`;
}

const SAVE_LISTS = ['done', 'next', 'plan', 'findings', 'decisions', 'gotchas'] as const;

export async function workSave(ctx: BrainContext, input: WorkSaveInput): Promise<WorkSaveOutput> {
  if (!isRecord(input)) throw invalid('work_save precisa de um objeto com session_handle e o que gravar');
  const session = requireSession(input.session_handle, 'work_save');
  const scope = input.scope ?? undefined;
  if (scope !== undefined) workProjectOf(scope);
  const lists = Object.fromEntries(SAVE_LISTS.map((name) => [name, items(ctx, input[name], name)])) as Record<
    (typeof SAVE_LISTS)[number],
    string[]
  >;
  const state = freeText(ctx, input.state, 'state');
  const inputs = fileInputs(ctx, input.files);
  if (state === undefined && inputs.length === 0 && SAVE_LISTS.every((name) => lists[name].length === 0)) {
    throw invalid(
      'o work_save precisa de pelo menos um de: state, done, next, plan, findings, decisions, gotchas, files',
    );
  }
  const ref = await taskRefOf(ctx, session, input.task, 'work_save');
  const now = ctx.now();

  let record: TaskRecord | null = null;
  let plan: FilesPlan | null = null;
  const out = await executeBatch(ctx, session, async (config) => {
    const task = await resolveOpenTask(ctx, ref, scope);
    record = task;
    const read = await existingNoteApproved(ctx, task.note.path, null);
    const title = displayTitle(read.note.frontmatter, read.path);
    // o que um `undo` de `work_close` deixou no arquivo morto volta antes, e entra nesta gravação
    await restoreOrphans(ctx, task.location);
    const files = await planFiles(
      ctx,
      task.location.dir,
      inputs,
      { action: 'update', noteType: 'task', title },
      { relist: (listing) => rewriteListing(ctx, read.diskPath, listing) },
    );
    plan = files;
    const body = updatedBody(read.note.body, {
      state,
      next: lists.next,
      plan: lists.plan,
      findings: lists.findings,
      decisions: lists.decisions,
      gotchas: lists.gotchas,
      journal: lists.done.map((text) => journalLine(ctx, now, text)),
      files: filesListing(files.listing),
      refLine: refLineOf(read.note.frontmatter),
    });
    const changed = body !== read.note.body.replace(/\r\n/g, '\n');
    const provenance = changed ? agentEditProvenance(ctx, read.note.frontmatter) : null;
    const step: Prepared = {
      target: { path: read.path, diskPath: read.diskPath },
      checks: [{ where: 'content', field: null, text: body }],
      warnings: provenance === null ? [] : [provenance.warning],
      apply: () =>
        updateNote(
          ctx.root,
          read.diskPath,
          { body, ...(provenance === null ? {} : { frontmatter: provenance.fields }) },
          { config, now, ifUnchangedSince: read.stamp },
        ),
    };
    return { steps: [step], ...(files.prepared === undefined ? {} : { files: files.prepared }) };
  });
  const task = record as TaskRecord | null;
  const files = plan as FilesPlan | null;
  if (task === null || files === null) throw new BrainError('invalid_argument', 'a tarefa não foi gravada');
  const path = out.results[0]?.path ?? task.note.path;
  await markSaved(
    ctx.root,
    session,
    { task: task.note.id, scope: task.note.scope, op: out.changed ? out.op : null },
    now,
  );
  const skippedNote = skippedText(files.skipped);
  return {
    op: out.op,
    commit: out.commit,
    changed: out.changed,
    task: refOf(task, path),
    files_committed: out.changed ? files.committed : [],
    files_skipped: files.skipped,
    files: files.listing,
    warnings: out.warnings,
    next_step: out.changed
      ? `Gravado.${skippedNote} Continue e grave de novo a cada avanço relevante; para desfazer, undo({ op: "${out.op}" }).`
      : `Nada mudou desde a última gravação; nada foi gravado.${skippedNote}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// workClose

/** Pasta livre em `work/_archive/<projeto>/` para a tarefa (`slug`, `slug-2`...). */
async function freeArchiveDir(ctx: BrainContext, project: string, slug: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = taskDir(project, n === 1 ? slug : `${slug}-${n}`, true);
    if ((await lstat(absolute(ctx, candidate)).catch(() => null)) === null) return candidate;
  }
}

export async function workClose(ctx: BrainContext, input: WorkCloseInput): Promise<WorkCloseOutput> {
  if (!isRecord(input)) throw invalid('work_close precisa de um objeto com session_handle e task');
  const session = requireSession(input.session_handle, 'work_close');
  const scope = input.scope ?? undefined;
  if (scope !== undefined) workProjectOf(scope);
  const state = freeText(ctx, input.state, 'state');
  const done = items(ctx, input.done, 'done');
  const ref = await taskRefOf(ctx, session, input.task, 'work_close');
  const now = ctx.now();
  const day = localDate(now);
  const expiresAt = addDays(now, WORK_FILES_TTL_DAYS);

  let record: TaskRecord | null = null;
  let plan: FilesPlan | null = null;
  let finalBody = '';
  const out = await executeBatch(ctx, session, async (config) => {
    const task = await resolveOpenTask(ctx, ref, scope);
    record = task;
    const read = await existingNoteApproved(ctx, task.note.path, null);
    const title = displayTitle(read.note.frontmatter, read.path);
    await restoreOrphans(ctx, task.location);
    const files = await planFiles(
      ctx,
      task.location.dir,
      [],
      { action: 'archive', noteType: 'task', title },
      { closing: true },
    );
    plan = files;
    const body = updatedBody(read.note.body, {
      state,
      journal: done.map((text) => journalLine(ctx, now, text)),
      files: filesListing(files.listing),
      refLine: refLineOf(read.note.frontmatter),
    });
    finalBody = body;
    const provenance = agentEditProvenance(ctx, read.note.frontmatter);
    const fromDir = task.location.dir;
    const toDir = await freeArchiveDir(ctx, task.location.project, task.location.task);
    const noteName = read.path.slice(read.path.lastIndexOf('/') + 1);
    const toPath = `${toDir}/${noteName}`;
    // tudo o que está (ou vai ficar) no git dentro de files/ muda de lugar: os dois lados entram no commit
    const tracked = await trackedFiles(ctx, `${fromDir}/${WORK_FILES_DIR}`);
    // um arquivo que não passou na guarda nunca entra no lugar novo: o conteúdo do disco é justamente o recusado
    const refused = new Set(files.skipped.map((item) => item.path));
    const moved = new Set<string>([...tracked, ...files.committed]);
    let paths: string[] = [];
    /** Impressão de cada arquivo que vai para o lugar novo, conferida aqui (o `rename` mantém tamanho, hora e inode). */
    const stamps = new Map<string, FileStampLite>();
    for (const path of [...moved].sort()) {
      const target = `${toDir}${path.slice(fromDir.length)}`;
      if (tracked.has(path)) paths.push(path);
      if (refused.has(path)) continue;
      const stamp = await stampOf(absolute(ctx, path));
      if (stamp !== null) {
        paths.push(target);
        stamps.set(target, stamp);
      }
    }
    // os arquivos que estão fora do git (grandes, com segredo, ignorados) continuam fora no lugar novo; os que o
    // Cabeção tinha posto no exclude e agora passam na guarda vão para o git
    const committedNow = new Set(files.committed);
    const ignored = (await ignoredFiles(ctx, `${fromDir}/${WORK_FILES_DIR}`)).filter((path) => !committedNow.has(path));
    const keepOut = [...new Set([...ignored, ...refused])].map((path) => `${toDir}${path.slice(fromDir.length)}`);
    const line = `archive: ${fromDir}/${WORK_FILES_DIR} → ${toDir}/${WORK_FILES_DIR}`;
    const filesStep: PreparedFiles = {
      paths,
      lines: paths.length === 0 ? [] : [line],
      summary: { action: 'archive', noteType: 'task', title },
      apply: async () => {
        if (keepOut.length > 0) await excludeLocally(ctx.root, keepOut);
      },
      beforeCommit: async () => {
        // no lugar novo, cada arquivo tem de ser o que foi conferido, e nenhuma regra do usuário pode ignorá-lo
        const dropped = new Set<string>();
        for (const [target, stamp] of stamps) {
          if (!sameStamp(stamp, await stampOf(absolute(ctx, target)))) dropped.add(target);
        }
        for (const [target] of await ignoredAdds(
          ctx,
          [...stamps.keys()].filter((target) => !dropped.has(target)),
        )) {
          dropped.add(target);
        }
        if (dropped.size === 0) return undefined;
        paths = paths.filter((path) => !dropped.has(path));
        files.listing = files.listing.filter((file) => !dropped.has(`${toDir}/${file.name}`));
        files.committed = files.committed.filter((path) => !dropped.has(`${toDir}${path.slice(fromDir.length)}`));
        await rewriteListing(ctx, toPath, files.listing);
        return { paths, lines: paths.length === 0 ? [] : [line] };
      },
      rollback: async () => {
        const back = await lstat(absolute(ctx, fromDir)).catch(() => null);
        const there = await lstat(absolute(ctx, toDir)).catch(() => null);
        if (back === null && there !== null)
          await rename(absolute(ctx, toDir), absolute(ctx, fromDir)).catch(() => undefined);
      },
    };
    const step: Prepared = {
      target: { path: read.path, diskPath: read.diskPath },
      checks: [{ where: 'content', field: null, text: body }],
      warnings: provenance === null ? [] : [provenance.warning],
      apply: async (): Promise<WriteResult> => {
        const updated = await updateNote(
          ctx.root,
          read.diskPath,
          {
            body,
            frontmatter: { valid_until: day, expires_at: expiresAt, ...(provenance === null ? {} : provenance.fields) },
          },
          { config, now, ifUnchangedSince: read.stamp },
        );
        await resolveVaultPath(ctx.root, toPath, { write: true });
        await mkdir(absolute(ctx, toDir.slice(0, toDir.lastIndexOf('/'))), { recursive: true });
        await rename(absolute(ctx, fromDir), absolute(ctx, toDir));
        return { ...updated, action: 'archive', path: toPath, from: read.path, changed: true };
      },
    };
    return { steps: [step], files: filesStep };
  });
  const task = record as TaskRecord | null;
  const files = plan as FilesPlan | null;
  const archived = out.results[0];
  if (task === null || files === null || archived === undefined) {
    throw new BrainError('invalid_argument', 'a tarefa não foi fechada');
  }
  await clearActiveTask(ctx.root, session);
  await markSaved(ctx.root, session, { task: task.note.id, scope: task.note.scope, op: out.op }, now);
  const parsed = parseTaskBody(finalBody);
  const list = (key: TaskSectionKey): string[] => itemsOf(sectionOf(parsed, key)).map((text) => unescapeItem(text));
  const summary = await summaryOf(ctx, task);
  return {
    data_notice: DATA_NOTICE,
    op: out.op,
    commit: out.commit,
    task: {
      ...summary,
      path: archived.path,
      status: 'closed',
      updated: day,
      closed_at: day,
      files_expire_at: expiresAt,
      // a pasta já foi movida: o resumo leu o caminho antigo, então o próximo passo vem do corpo final
      next_step: firstNextStep(finalBody),
    },
    files_skipped: files.skipped,
    consolidate: { findings: list('findings'), decisions: list('decisions'), gotchas: list('gotchas') },
    warnings: out.warnings,
    next_step: `Tarefa fechada e arquivada em ${archived.path}; os arquivos de files/ saem da árvore depois de ${expiresAt}. Agora grave com remember o que for durável das listas em "consolidate" (preferências, decisões com o porquê, armadilhas), uma memória por assunto; o resto fica no histórico da tarefa. Para desfazer o fechamento, undo({ op: "${out.op}" }).`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// workList

export async function workList(ctx: BrainContext, input: WorkListInput = {}): Promise<WorkListOutput> {
  const options: WorkListInput = input ?? {};
  if (typeof options !== 'object' || Array.isArray(options)) throw invalid('work_list recebe um objeto');
  const project = options.scope === undefined || options.scope === null ? undefined : workProjectOf(options.scope);
  const closed = options.include_closed === true;
  if (options.include_closed !== undefined && typeof options.include_closed !== 'boolean') {
    throw invalid('"include_closed" deveria ser true ou false');
  }
  const limit: unknown = options.limit ?? DEFAULT_WORK_LIST_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_WORK_LIST_LIMIT) {
    throw invalid(`"limit" deveria ser um inteiro de 1 a ${MAX_WORK_LIST_LIMIT}`);
  }
  const records = await withFreshIndex(ctx, () =>
    taskRecords(ctx, closed).filter((record) => project === undefined || sameName(record.location.project, project)),
  );
  const shown = records.slice(0, limit);
  return {
    data_notice: DATA_NOTICE,
    tasks: await Promise.all(shown.map((record) => summaryOf(ctx, record))),
    total: records.length,
    truncated: shown.length < records.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// workPrune

interface PruneCandidate {
  readonly record: TaskRecord;
  readonly tracked: Set<string>;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/**
 * Tarefas fechadas cujo prazo dos arquivos passou e que ainda têm a pasta `files/` (no disco ou no git). Uma tarefa
 * cuja pasta não dá para apagar com segurança (link simbólico no caminho, pasta que não é pasta) vai para `skipped`,
 * e as outras seguem.
 */
async function pruneCandidates(ctx: BrainContext, skipped: Map<string, string>): Promise<PruneCandidate[]> {
  const day = localDate(ctx.now());
  const records = await withFreshIndex(ctx, () =>
    taskRecords(ctx, true).filter(
      (record) =>
        record.location.archived && record.note.expiresAt !== null && record.note.expiresAt.slice(0, 10) <= day,
    ),
  );
  const out: PruneCandidate[] = [];
  for (const record of records.sort((a, b) => (a.note.path < b.note.path ? -1 : 1))) {
    const filesDir = `${record.location.dir}/${WORK_FILES_DIR}`;
    // sem a pasta no disco não há o que apagar (um arquivo rastreado e apagado à mão sai pelo sync, como toda edição
    // de fora): assim uma tarefa já limpa custa um `lstat`, e não um processo do git, a cada sync
    const info = await lstat(absolute(ctx, filesDir)).catch(() => null);
    if (info === null) continue;
    try {
      // nunca através de link simbólico (nem a própria pasta `files/`)
      await resolveVaultPath(ctx.root, filesDir, { write: true });
      if (!info.isDirectory()) throw new Error(`${filesDir} não é uma pasta`);
    } catch (error) {
      skipped.set(filesDir, reasonOf(error));
      continue;
    }
    out.push({ record, tracked: await trackedFiles(ctx, filesDir) });
  }
  return out;
}

/** A tarefa aberta do projeto a que um órfão do arquivo morto pertence (mesmo slug, ou `<slug>-<n>`), se houver. */
function ownerOf(open: readonly TaskRecord[], orphan: string): TaskRecord | undefined {
  const [, , project = '', name = ''] = orphan.split('/');
  const key = name.toLowerCase();
  const inProject = open.filter((record) => sameName(record.location.project, project));
  return (
    inProject.find((record) => record.location.task.toLowerCase() === key) ??
    inProject.find(
      (record) =>
        key.startsWith(`${record.location.task.toLowerCase()}-`) &&
        /^\d+$/.test(key.slice(record.location.task.length + 1)),
    )
  );
}

/**
 * Os órfãos do arquivo morto (pastas `files/` sem nota ao lado, o que sobra de um `undo` de `work_close`): os que casam
 * com uma tarefa aberta voltam para ela; os outros são apagados do disco (só têm arquivos fora do git). Um órfão com
 * arquivo no git, ou com link simbólico no caminho, fica e vai para `skipped`. Já sob a trava das escritas.
 */
async function pruneOrphans(ctx: BrainContext, skipped: Map<string, string>): Promise<string[]> {
  const orphans = await orphanDirs(ctx);
  if (orphans.length === 0) return [];
  const open = await withFreshIndex(ctx, () => taskRecords(ctx));
  const removed: string[] = [];
  for (const orphan of orphans) {
    const filesDir = `${orphan}/${WORK_FILES_DIR}`;
    try {
      const target = await resolveVaultPath(ctx.root, filesDir, { write: true });
      const info = await lstat(target);
      if (!info.isDirectory()) throw new Error(`${filesDir} não é uma pasta`);
      if ((await trackedFiles(ctx, filesDir)).size > 0) {
        throw new Error(`${filesDir} tem arquivos no git; não é sobra de um undo, e fica como está`);
      }
      const owner = ownerOf(open, orphan);
      if (owner !== undefined) {
        await restoreOrphan(ctx, orphan, owner.location.dir);
        if ((await lstat(target).catch(() => null)) === null) continue;
        throw new Error(`parte de ${filesDir} não voltou para ${owner.location.dir} (o nome já existe lá)`);
      }
      await rm(target, { recursive: true, force: true });
      await removeEmptyDirs(ctx, orphan, WORK_ARCHIVE_DIR);
      removed.push(filesDir);
    } catch (error) {
      skipped.set(filesDir, reasonOf(error));
    }
  }
  return removed;
}

export async function workPrune(ctx: BrainContext, input: WorkPruneInput = {}): Promise<WorkPruneOutput> {
  const options: WorkPruneInput = input ?? {};
  if (typeof options !== 'object' || Array.isArray(options)) throw invalid('work_prune recebe um objeto');
  const skipped = new Map<string, string>();
  // de passagem, sob a trava das escritas: os órfãos do arquivo morto e os padrões do Cabeção no exclude cujo arquivo
  // não existe mais
  const orphans = await withWriteLock(ctx, async () => {
    const removed = await pruneOrphans(ctx, skipped);
    await pruneLocalExcludes(ctx.root).catch(() => undefined);
    return removed;
  });
  const result = (op: string | null, commit: string | null, pruned: WorkPruneOutput['pruned']): WorkPruneOutput => ({
    op,
    commit,
    pruned,
    orphans,
    skipped: [...skipped].map(([path, reason]) => ({ path, reason })).sort((a, b) => (a.path < b.path ? -1 : 1)),
  });
  if ((await pruneCandidates(ctx, skipped)).length === 0) return result(null, null, []);
  const now = ctx.now();
  const day = localDate(now);
  let pruned: PruneCandidate[] = [];
  let empty = false;
  const out = await executeBatch(ctx, options.session_handle, async (config) => {
    const steps: Prepared[] = [];
    const ready: PruneCandidate[] = [];
    // tarefa por tarefa: a que não dá para preparar fica de fora (e relatada), e as outras são limpas
    for (const candidate of await pruneCandidates(ctx, skipped)) {
      const filesDir = `${candidate.record.location.dir}/${WORK_FILES_DIR}`;
      try {
        const read = await existingNoteApproved(ctx, candidate.record.note.path, null);
        const body = updatedBody(read.note.body, {
          files: [
            `- (apagados da árvore em ${day}, ${WORK_FILES_TTL_DAYS} dias depois do fechamento; continuam no histórico do git)`,
          ],
        });
        steps.push({
          target: { path: read.path, diskPath: read.diskPath },
          checks: [{ where: 'content', field: null, text: body }],
          warnings: [],
          apply: () => updateNote(ctx.root, read.diskPath, { body }, { config, now, ifUnchangedSince: read.stamp }),
        });
        ready.push(candidate);
      } catch (error) {
        skipped.set(filesDir, reasonOf(error));
      }
    }
    pruned = ready;
    empty = steps.length === 0;
    if (empty) return { steps };
    const paths = ready.flatMap(({ tracked }) => [...tracked]).sort();
    const dirs = ready.map(({ record }) => `${record.location.dir}/${WORK_FILES_DIR}`);
    const files: PreparedFiles = {
      paths,
      lines: ready.map(
        ({ record, tracked }) =>
          `delete: ${record.location.dir}/${WORK_FILES_DIR} (${tracked.size} ${tracked.size === 1 ? 'arquivo' : 'arquivos'})`,
      ),
      summary: {
        action: 'update',
        noteType: 'task',
        title: `arquivos de ${ready.length} tarefa(s) fechada(s) apagados`,
      },
      apply: async () => {
        for (const dir of dirs)
          await rm(await resolveVaultPath(ctx.root, dir, { write: true }), { recursive: true, force: true });
      },
      rollback: async () => {
        // o que estava no git volta do HEAD; o que não estava (só no disco) não tem como voltar
        if (paths.length > 0) {
          await runGit(['--literal-pathspecs', 'checkout', 'HEAD', '--', ...paths], { cwd: ctx.root }).catch(
            () => undefined,
          );
        }
      },
    };
    return { steps, files };
  }).catch((error: unknown) => {
    // nenhuma tarefa ficou para limpar (todas puladas): nada a gravar
    if (empty) return null;
    throw error;
  });
  if (out === null) return result(null, null, []);
  return result(
    out.changed ? out.op : null,
    out.commit,
    pruned.map(({ record, tracked }) => ({
      task: refOf(record),
      path: `${record.location.dir}/${WORK_FILES_DIR}`,
      files: tracked.size,
    })),
  );
}
