// Estado local de uma sessão do cliente de IA (Claude Code...), em `<cérebro>/.cabecao/sessions/` (fora do git, como o
// banco): o `session_handle` que o briefing entregou, a pasta e o escopo do projeto, a "linha de base" do trabalho (o
// que o hook de parada compara), a última cobrança e as notas já injetadas no contexto. Nada daqui vai para o remoto;
// perder estes arquivos só faz os hooks começarem de novo (sem cobrança até o próximo início de sessão).
//
// Dois arquivos por sessão:
// - `<chave>.json`: o estado, regravado inteiro (escrita atômica) pelo início de sessão, pelo pedido e pela parada,
//   que nunca rodam ao mesmo tempo numa sessão;
// - `<chave>.actions`: o contador de ações, SÓ de acréscimo (um byte por ação, em O_APPEND). O hook de ação roda em
//   segundo plano e vários podem rodar ao mesmo tempo: acrescentar é seguro sem trava, e o tamanho é a contagem.
//
// O texto do pedido do usuário NUNCA entra aqui: só os ids das notas injetadas.
//
// Este módulo não carrega o núcleo: o hook de ação o usa a cada ação do agente e precisa ser barato.
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Pasta local do cérebro (a mesma `LOCAL_DIR` do núcleo; um teste confere). */
export const LOCAL_DIR_NAME = '.cabecao';
/** Pasta dos estados de sessão, dentro de `.cabecao/`. */
export const SESSIONS_DIR = 'sessions';
/** Arquivos de sessão sem mudança há mais que isto são apagados de passagem. */
export const SESSION_TTL_DAYS = 14;
/** Variável que desliga o ponto de controle (e o contador de ações) com `off`. */
export const CHECKPOINT_ENV = 'CABECAO_HOOK_CHECKPOINT';

/** O ponto de controle está desligado neste ambiente. */
export function checkpointOff(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env[CHECKPOINT_ENV] ?? '').trim().toLowerCase() === 'off';
}

/** Pedido com menos caracteres que isto não dispara a busca ("ok", "continua", "sim"). */
export const PROMPT_MIN_CHARS = 12;

/** O pedido vale uma busca: não é curto nem um comando do cliente (`/clear`, `/compact`...). */
export function searchablePrompt(prompt: string | null): string | null {
  const text = (prompt ?? '').trim();
  return text.length < PROMPT_MIN_CHARS || text.startsWith('/') ? null : text;
}

/** Notas injetadas lembradas por sessão; as mais antigas saem. */
export const MAX_INJECTED = 500;
/** Teto do arquivo de estado lido: maior que isso, é tratado como estragado. */
const MAX_STATE_BYTES = 256 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SAFE_KEY = /^[A-Za-z0-9_-]{1,100}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: é justamente o que a validação recusa
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Um ponto do trabalho: quando, a impressão digital do repositório do projeto e o contador de ações. */
export interface WorkPoint {
  readonly at: string;
  /** `null` quando não deu para calcular (sem projeto, sem git, prazo). */
  readonly fingerprint: string | null;
  readonly actions: number;
}

export interface SessionState {
  readonly version: 1;
  /** Cliente que gravou (`claude-code`). */
  readonly client: string;
  /** O `session_handle` do Cabeção entregue a esta sessão; `null` antes do início de sessão. */
  readonly session_handle: string | null;
  /** Pasta da sessão (absoluta). */
  readonly cwd: string | null;
  /** Raiz do repositório do projeto, quando a pasta é de um projeto. */
  readonly project_root: string | null;
  /** `project:<slug>`, ou `null` fora de um projeto. */
  readonly scope: string | null;
  /** A pasta da sessão é o próprio cérebro (ou fica dentro dele): a parada nunca cobra. */
  readonly in_brain: boolean;
  readonly started: string;
  readonly updated: string;
  /** Linha de base: a última gravação conhecida (ou o início da sessão). */
  readonly baseline: WorkPoint | null;
  /** A última cobrança da parada; `null` desde a última gravação. */
  readonly nagged: WorkPoint | null;
  /** Ids das notas já postas no contexto desta sessão (briefing e pedidos). */
  readonly injected: readonly string[];
}

/**
 * Nome do arquivo de uma sessão: o próprio id quando ele é simples (o UUID do Claude Code), senão um hash dele. Nunca
 * deixa o id virar caminho (`..`, `/`, `:` do Windows).
 */
export function sessionKey(sessionId: string): string {
  return SAFE_KEY.test(sessionId) ? sessionId : createHash('sha256').update(sessionId).digest('hex').slice(0, 40);
}

export function sessionsDir(root: string): string {
  return join(root, LOCAL_DIR_NAME, SESSIONS_DIR);
}

function stateFile(root: string, sessionId: string): string {
  return join(sessionsDir(root), `${sessionKey(sessionId)}.json`);
}

function actionsFile(root: string, sessionId: string): string {
  return join(sessionsDir(root), `${sessionKey(sessionId)}.actions`);
}

const isText = (value: unknown, max = 4_096): value is string =>
  typeof value === 'string' && value.length <= max && !CONTROL.test(value);
const isIso = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value);
const optionalText = (value: unknown, max?: number): string | null => (isText(value, max) ? value : null);

function workPoint(value: unknown): WorkPoint | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { at, fingerprint, actions } = value as Record<string, unknown>;
  if (!isIso(at) || !Number.isSafeInteger(actions) || (actions as number) < 0) return null;
  const print = typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint) ? fingerprint : null;
  return { at, fingerprint: print, actions: actions as number };
}

/** Confere o estado lido campo a campo; o que não passa vira `null` (o arquivo pode ter sido mexido à mão). */
export function parseSessionState(text: string): SessionState | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !isIso(record.started) || !isIso(record.updated)) return null;
  const handle = typeof record.session_handle === 'string' && ULID.test(record.session_handle);
  const scope = optionalText(record.scope, 200);
  const injected = Array.isArray(record.injected)
    ? record.injected.filter((id): id is string => isText(id, 64) && /^[\w-]+$/.test(id)).slice(-MAX_INJECTED)
    : [];
  return {
    version: 1,
    client: optionalText(record.client, 64) ?? 'claude-code',
    session_handle: handle ? (record.session_handle as string) : null,
    cwd: optionalText(record.cwd),
    project_root: optionalText(record.project_root),
    scope: scope !== null && /^(?:global|project:[a-z0-9_-]{1,64})$/.test(scope) ? scope : null,
    in_brain: record.in_brain === true,
    started: record.started,
    updated: record.updated,
    baseline: workPoint(record.baseline),
    nagged: workPoint(record.nagged),
    injected,
  };
}

/** O estado da sessão, ou `null` (sem estado, ilegível ou estragado). Nunca lança. */
export async function readSession(root: string, sessionId: string): Promise<SessionState | null> {
  try {
    const file = stateFile(root, sessionId);
    if ((await stat(file)).size > MAX_STATE_BYTES) return null;
    return parseSessionState(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Grava o estado inteiro (arquivo temporário e troca), criando a pasta se faltar. */
export async function writeSession(root: string, sessionId: string, state: SessionState): Promise<void> {
  const dir = sessionsDir(root);
  await mkdir(dir, { recursive: true });
  const file = stateFile(root, sessionId);
  const tmp = join(dir, `.${sessionKey(sessionId)}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const trimmed = { ...state, injected: state.injected.slice(-MAX_INJECTED) };
  try {
    await writeFile(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Acrescenta uma marca ao contador de ações da sessão. Só acrescenta (seguro com vários hooks ao mesmo tempo) e só
 * onde a pasta de sessões já existe: sem início de sessão neste cérebro, não cria nada. Devolve se marcou.
 */
export async function appendAction(root: string, sessionId: string): Promise<boolean> {
  try {
    await appendFile(actionsFile(root, sessionId), '.', { flag: 'a', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Quantas ações a sessão teve até agora (o tamanho do arquivo de marcas). Nunca lança. */
export async function countActions(root: string, sessionId: string): Promise<number> {
  try {
    return (await stat(actionsFile(root, sessionId))).size;
  } catch {
    return 0;
  }
}

/**
 * Apaga de passagem os arquivos de sessão sem mudança há mais de `SESSION_TTL_DAYS` dias. Melhor esforço: nunca lança,
 * e olha no máximo `limit` arquivos por vez.
 */
export async function pruneSessions(root: string, now: Date, limit = 2_000): Promise<number> {
  const dir = sessionsDir(root);
  let removed = 0;
  try {
    const names = (await readdir(dir)).slice(0, limit);
    const cutoff = now.getTime() - SESSION_TTL_DAYS * DAY_MS;
    for (const name of names) {
      if (!/\.(?:json|actions|tmp)$/.test(name)) continue;
      const path = join(dir, name);
      try {
        if ((await stat(path)).mtimeMs < cutoff) {
          await unlink(path);
          removed++;
        }
      } catch {
        // outro processo apagou ou o arquivo está em uso: fica para a próxima
      }
    }
  } catch {
    // sem pasta de sessões: nada a limpar
  }
  return removed;
}

/** Estado novo de uma sessão. */
export function newSession(fields: Partial<SessionState> & { readonly client: string }, now: Date): SessionState {
  const at = now.toISOString();
  return {
    version: 1,
    session_handle: null,
    cwd: null,
    project_root: null,
    scope: null,
    in_brain: false,
    started: at,
    updated: at,
    baseline: null,
    nagged: null,
    injected: [],
    ...fields,
  };
}
