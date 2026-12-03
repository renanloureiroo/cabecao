/**
 * Operações de git usadas pelo resto do núcleo. Todas passam por `runGit`: sem shell, sem interação e só com o
 * binário `git` do usuário.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { writeFileAtomic } from '../util/atomic.ts';
import { type CommitTrailers, formatDate, parseCommitTrailers } from './commit-message.ts';
import { GitError, GitStateError } from './errors.ts';
import { type GitOpOptions, type GitResult, runGit } from './run.ts';

/** Prefixo das tags de ponto de restauração. São locais: nenhuma operação daqui as envia ao remoto. */
export const RESTORE_TAG_PREFIX = 'cabecao/restore/';

function git(
  repo: string,
  args: readonly string[],
  options: GitOpOptions,
  extra: { input?: string; allowFailure?: boolean } = {},
): Promise<GitResult> {
  return runGit(args, { ...options, ...extra, cwd: repo });
}

function failure(result: GitResult): GitError {
  return new GitError({ args: result.args, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr });
}

/** Grava a mensagem num arquivo temporário para o `git commit -F`; a entrada padrão fica livre para os caminhos. */
async function withMessageFile<T>(message: string, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'cabecao-commit-'));
  try {
    const file = join(dir, 'message.txt');
    await writeFile(file, message, 'utf8');
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Opções de assinatura: `--no-gpg-sign` por padrão, para um `commit.gpgsign` com senha não travar o processo. */
function signFlags(sign: boolean | undefined): string[] {
  return sign ? [] : ['--no-gpg-sign'];
}

export interface CommitOptions extends GitOpOptions {
  /**
   * `true` deixa o git seguir `commit.gpgsign` do usuário. O padrão (`false`) passa `--no-gpg-sign`: a assinatura
   * pode pedir senha, e um processo sem terminal ficaria parado até o tempo limite.
   */
  sign?: boolean;
}

/** `true` quando a pasta está dentro da árvore de trabalho de um repositório git. Pasta inexistente: `false`. */
export async function isRepo(dir: string, options: GitOpOptions = {}): Promise<boolean> {
  try {
    const result = await git(dir, ['rev-parse', '--is-inside-work-tree'], options, { allowFailure: true });
    return result.exitCode === 0 && result.stdout.trim() === 'true';
  } catch (error) {
    if (error instanceof GitError && !error.timedOut) return false;
    throw error;
  }
}

/** SHA do commit em `HEAD`, ou `null` num repositório ainda sem commits. */
export async function headSha(repo: string, options: GitOpOptions = {}): Promise<string | null> {
  const result = await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], options, {
    allowFailure: true,
  });
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.exitCode === 1) return null;
  throw failure(result);
}

/** Nome da branch atual (também num repositório sem commits), ou `null` com `HEAD` solto. */
export async function currentBranch(repo: string, options: GitOpOptions = {}): Promise<string | null> {
  const result = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options, { allowFailure: true });
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.exitCode === 1) return null;
  throw failure(result);
}

export interface StatusEntry {
  /** Estado no índice (primeira coluna do formato porcelain v1): `M`, `A`, `D`, `R`, `?`, espaço... */
  index: string;
  /** Estado na pasta de trabalho (segunda coluna). */
  worktree: string;
  /** Caminho relativo à raiz do repositório, com `/`, sem aspas nem escapes. */
  path: string;
  /** Caminho anterior, em renomeações e cópias. */
  origPath?: string;
}

export interface StatusOptions extends GitOpOptions {
  /** Só estes caminhos (pastas ou arquivos, relativos à raiz, literais). Padrão: o repositório inteiro. */
  readonly paths?: readonly string[];
}

/** `git status --porcelain=v1 -z`, com cada arquivo não rastreado listado individualmente. */
export async function statusPorcelain(repo: string, options: StatusOptions = {}): Promise<StatusEntry[]> {
  const { paths, ...rest } = options;
  const args =
    paths === undefined
      ? ['status', '--porcelain=v1', '-z', '--untracked-files=all']
      : ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths];
  if (paths !== undefined && paths.length === 0) return [];
  const { stdout } = await git(repo, args, rest);
  const tokens = stdout.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined || token.length < 4) continue;
    const entry: StatusEntry = { index: token.charAt(0), worktree: token.charAt(1), path: token.slice(3) };
    if (/[RC]/.test(entry.index + entry.worktree)) {
      const origPath = tokens[++i];
      if (origPath !== undefined) entry.origPath = origPath;
    }
    entries.push(entry);
  }
  return entries;
}

/** Caracteres de controle: o formato do `.gitignore` não representa a quebra de linha, e os outros não são legíveis. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: é justamente o que o padrão troca por "?"
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Padrão do `.git/info/exclude` que casa exatamente um arquivo: ancorado na raiz (`/`), com os curingas e a barra
 * invertida escapados e os espaços do fim protegidos. Um caractere de controle no nome (que o formato não representa:
 * uma quebra de linha partiria o padrão em dois) vira `?`, que casa com qualquer caractere menos `/`: o padrão fica
 * um pouco mais largo que o arquivo, mas o arquivo nunca reaparece como pendência. `null` só para o caminho vazio.
 */
export function exactIgnorePattern(path: string): string | null {
  if (path === '') return null;
  const escaped = path
    .replace(/[\\*?[\]!#]/g, (char) => `\\${char}`)
    .replace(/ (?= *$)/g, '\\ ')
    .replace(new RegExp(CONTROL_CHAR_RE.source, 'g'), '?');
  return `/${escaped}`;
}

// O bloco do Cabeção no `.git/info/exclude`: os padrões que ele põe ali (os arquivos de `work/` que ficam só nesta
// máquina) moram entre estas duas linhas, para serem reconhecidos sem ambiguidade e tirados depois (um arquivo que
// ficou limpo, o prune, um arquivo que sumiu) sem tocar em nenhuma linha do usuário.

/** Primeira linha do bloco do Cabeção no `.git/info/exclude`. */
export const LOCAL_EXCLUDE_BEGIN =
  '# cabecao: início dos arquivos de work/ que ficam só nesta máquina (bloco mantido pelo Cabeção; não edite)';
/** Última linha do bloco do Cabeção no `.git/info/exclude`. */
export const LOCAL_EXCLUDE_END = '# cabecao: fim';

interface ExcludeFile {
  readonly file: string;
  /** Linhas antes do bloco, do bloco (só os padrões) e depois dele, sem o `\r` do fim. */
  readonly before: string[];
  readonly block: string[];
  readonly after: string[];
  readonly text: string;
}

async function excludePath(repo: string, options: GitOpOptions): Promise<string> {
  const { stdout } = await git(repo, ['rev-parse', '--git-path', 'info/exclude'], options);
  const relative = stdout.trim();
  return isAbsolute(relative) ? relative : join(repo, relative);
}

async function readExclude(repo: string, options: GitOpOptions): Promise<ExcludeFile> {
  const file = await excludePath(repo, options);
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lines = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
  const begin = lines.indexOf(LOCAL_EXCLUDE_BEGIN);
  if (begin === -1) return { file, before: lines, block: [], after: [], text };
  const end = lines.indexOf(LOCAL_EXCLUDE_END, begin + 1);
  // um bloco sem a linha do fim (editado à mão) vai até o fim do arquivo
  const stop = end === -1 ? lines.length : end;
  return {
    file,
    before: lines.slice(0, begin),
    block: lines.slice(begin + 1, stop).filter((line) => line !== ''),
    after: end === -1 ? [] : lines.slice(end + 1),
    text,
  };
}

/** Grava o arquivo com o bloco novo (ou sem bloco, se ficou vazio), de forma atômica e só se mudou. */
async function writeExclude(current: ExcludeFile, block: readonly string[]): Promise<void> {
  const lines =
    block.length === 0
      ? [...current.before, ...current.after]
      : [...current.before, LOCAL_EXCLUDE_BEGIN, ...block, LOCAL_EXCLUDE_END, ...current.after];
  const text = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  if (text === current.text) return;
  await mkdir(dirname(current.file), { recursive: true });
  await writeFileAtomic(current.file, text);
}

/**
 * Acrescenta caminhos ao bloco do Cabeção no `.git/info/exclude` do repositório (local desta máquina: não vai para o
 * remoto e não muda o `.gitignore` do usuário). Cada um vira um padrão exato (`exactIgnorePattern`); os que já estão
 * no bloco não se repetem (comparados como estão, sem `trim`: o espaço protegido do fim faz parte do padrão). Devolve
 * os caminhos acrescentados. Só vale para arquivo NÃO rastreado: o git continua vendo as mudanças de um arquivo que já
 * está num commit. Quem chama segura a trava das escritas (a pasta de trabalho), como em toda escrita no repositório.
 */
export async function excludeLocally(
  repo: string,
  paths: readonly string[],
  options: GitOpOptions = {},
): Promise<string[]> {
  const patterns = new Map<string, string>();
  for (const path of paths) {
    const pattern = exactIgnorePattern(path);
    if (pattern !== null && !patterns.has(pattern)) patterns.set(pattern, path);
  }
  if (patterns.size === 0) return [];
  const current = await readExclude(repo, options);
  const block = [...current.block];
  const present = new Set(block);
  const added: string[] = [];
  for (const [pattern, path] of patterns) {
    if (present.has(pattern)) continue;
    block.push(pattern);
    present.add(pattern);
    added.push(path);
  }
  if (added.length > 0) await writeExclude(current, block);
  return added;
}

/** Tira do bloco do Cabeção os padrões destes caminhos. Linhas do usuário ficam. Devolve os caminhos tirados. */
export async function unexcludeLocally(
  repo: string,
  paths: readonly string[],
  options: GitOpOptions = {},
): Promise<string[]> {
  const wanted = new Map<string, string>();
  for (const path of paths) {
    const pattern = exactIgnorePattern(path);
    if (pattern !== null) wanted.set(pattern, path);
  }
  if (wanted.size === 0) return [];
  const current = await readExclude(repo, options);
  const removed: string[] = [];
  const block = current.block.filter((line) => {
    const path = wanted.get(line);
    if (path === undefined) return true;
    removed.push(path);
    return false;
  });
  if (removed.length > 0) await writeExclude(current, block);
  return removed;
}

/** De onde vem a regra que ignora um caminho (`git check-ignore -v`). */
export interface IgnoreMatch {
  /** Arquivo da regra, como o git informa (relativo à raiz ou absoluto). */
  readonly source: string;
  /** Linha da regra no arquivo, a partir de 1. */
  readonly line: number;
  readonly pattern: string;
  /** A regra é do bloco do Cabeção no `.git/info/exclude`. */
  readonly ours: boolean;
}

/**
 * Quais destes caminhos (não rastreados) o git ignora agora, e por qual regra: a que decide, como o
 * `git check-ignore -v` informa. Um padrão negado (`!x`) que casa não ignora, e não aparece aqui.
 */
export async function ignoredBy(
  repo: string,
  paths: readonly string[],
  options: GitOpOptions = {},
): Promise<Map<string, IgnoreMatch>> {
  const out = new Map<string, IgnoreMatch>();
  if (paths.length === 0) return out;
  // o `check-ignore` não aceita `--literal-pathspecs`, mas usa cada nome como caminho literal (curingas não valem)
  const result = await git(
    repo,
    ['check-ignore', '-v', '-z', '--stdin'],
    { ...options },
    { input: paths.map((path) => `${path}\0`).join(''), allowFailure: true },
  );
  // código 1: nenhum ignorado; outro código diferente de 0: erro de verdade
  if (result.exitCode !== 0 && result.exitCode !== 1) throw failure(result);
  const fields = result.stdout.split('\0');
  if (fields.length < 4) return out;
  const block = blockRange(await readExclude(repo, options));
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [source = '', line = '', pattern = '', path = ''] = fields.slice(i, i + 4);
    if (source === '' || pattern.startsWith('!')) continue;
    const number = Number(line);
    out.set(path, { source, line: number, pattern, ours: inBlock(repo, block, source, number) });
  }
  return out;
}

/** O arquivo do exclude e as linhas (índices a partir de 0) entre a abertura e o fim do bloco do Cabeção. */
function blockRange(current: ExcludeFile): { file: string; first: number; last: number } | null {
  const all = current.text === '' ? [] : current.text.replace(/\r?\n$/, '').split(/\r?\n/);
  const begin = all.indexOf(LOCAL_EXCLUDE_BEGIN);
  if (begin === -1) return null;
  const end = all.indexOf(LOCAL_EXCLUDE_END, begin + 1);
  return { file: current.file, first: begin + 1, last: (end === -1 ? all.length : end) - 1 };
}

/** A linha `line` (a partir de 1) do arquivo `source`, como o git informa, cai dentro do bloco do Cabeção. */
function inBlock(
  repo: string,
  block: { file: string; first: number; last: number } | null,
  source: string,
  line: number,
): boolean {
  if (block === null) return false;
  const file = isAbsolute(source) ? source : join(repo, source);
  if (normalizeForCompare(file) !== normalizeForCompare(block.file)) return false;
  return line - 1 >= block.first && line - 1 <= block.last;
}

/** Os padrões do bloco do Cabeção no `.git/info/exclude`, na ordem. */
export async function localExcludes(repo: string, options: GitOpOptions = {}): Promise<string[]> {
  return (await readExclude(repo, options)).block;
}

/** Verdadeiro se a linha `line` do arquivo `source` (como o `git check-ignore -v` informa) é um padrão do Cabeção. */
export async function isLocalExcludeLine(
  repo: string,
  source: string,
  line: number,
  options: GitOpOptions = {},
): Promise<boolean> {
  return inBlock(repo, blockRange(await readExclude(repo, options)), source, line);
}

const normalizeForCompare = (path: string): string => {
  const unified = path.replaceAll('\\', '/');
  return process.platform === 'win32' || process.platform === 'darwin' ? unified.toLowerCase() : unified;
};

/** O padrão do bloco como expressão regular sobre o caminho relativo (o inverso de `exactIgnorePattern`). */
function patternRegex(pattern: string): RegExp {
  let source = '';
  const body = pattern.startsWith('/') ? pattern.slice(1) : pattern;
  for (let i = 0; i < body.length; i++) {
    const char = body[i] as string;
    if (char === '\\' && i + 1 < body.length) {
      source += (body[++i] as string).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, 'u');
}

/**
 * Tira do bloco do Cabeção os padrões cujo arquivo não existe mais (apagado à mão, levado pelo prune, de volta à pasta
 * da tarefa depois de um `undo`). Não segue link simbólico: só confere se há uma entrada com aquele nome. Devolve os
 * padrões tirados.
 */
export async function pruneLocalExcludes(repo: string, options: GitOpOptions = {}): Promise<string[]> {
  const current = await readExclude(repo, options);
  if (current.block.length === 0) return [];
  const listing = new Map<string, string[] | null>();
  const namesIn = async (dir: string): Promise<string[] | null> => {
    if (!listing.has(dir)) {
      listing.set(dir, await readdir(join(repo, ...dir.split('/').filter(Boolean))).catch(() => null));
    }
    return listing.get(dir) ?? null;
  };
  const removed: string[] = [];
  const kept: string[] = [];
  for (const pattern of current.block) {
    const regex = patternRegex(pattern);
    const body = pattern.startsWith('/') ? pattern.slice(1) : pattern;
    const slash = body.lastIndexOf('/');
    const dir = slash === -1 ? '' : body.slice(0, slash).replace(/\\(.)/g, '$1');
    const names = await namesIn(dir);
    const exists = names?.some((name) => regex.test(dir === '' ? name : `${dir}/${name}`)) ?? false;
    if (exists) kept.push(pattern);
    else removed.push(pattern);
  }
  if (removed.length > 0) await writeExclude(current, kept);
  return removed;
}

export interface DefaultRemoteBranchOptions extends GitOpOptions {
  /** Nome do remoto. Padrão: `origin`. */
  remote?: string;
  /** Pergunta ao remoto mesmo que o clone já tenha a resposta guardada. */
  refresh?: boolean;
}

/**
 * Nome da branch principal que o remoto usa (`main`, `master`, `trunk`...). Nada é assumido.
 *
 * Primeiro lê `refs/remotes/<remoto>/HEAD`, que o `git clone` grava e não exige rede. Se não existir (remoto
 * acrescentado depois com `git remote add`) ou com `refresh`, pergunta ao remoto com `git ls-remote --symref`.
 * Devolve `null` quando o remoto não informa a branch, o que acontece em remotos vazios. Lança `GitError` quando o
 * remoto não existe ou não responde.
 */
export async function defaultRemoteBranch(
  repo: string,
  options: DefaultRemoteBranchOptions = {},
): Promise<string | null> {
  const { remote = 'origin', refresh = false, ...rest } = options;
  if (!remote || remote.startsWith('-')) throw new TypeError(`Nome de remoto inválido: "${remote}".`);
  if (!refresh) {
    const local = await git(repo, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], rest, {
      allowFailure: true,
    });
    const name = local.stdout.trim();
    if (local.exitCode === 0 && name.startsWith(`${remote}/`)) return name.slice(remote.length + 1);
  }
  const { stdout } = await git(repo, ['ls-remote', '--symref', '--', remote, 'HEAD'], rest);
  return /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout)?.[1] ?? null;
}

function normalizePaths(paths: readonly string[]): string[] {
  const list = paths.map((path) => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path));
  if (list.length === 0) throw new TypeError('commitPaths precisa de pelo menos um caminho.');
  for (const path of list) {
    if (!path || path.includes('\0')) throw new TypeError('Caminho vazio ou com caractere nulo.');
  }
  return [...new Set(list)];
}

/**
 * Faz um commit só com os caminhos dados (relativos à raiz do repositório) e devolve o SHA, ou `null` quando
 * nenhum deles mudou.
 *
 * - Arquivos novos, alterados e apagados da lista entram; o que estiver fora dela fica de fora, mesmo que já
 *   esteja preparado no índice (`git commit --only`), e continua preparado depois.
 * - Os caminhos são literais (`--literal-pathspecs`): colchetes, asteriscos e dois-pontos em nomes de nota não
 *   são tratados como padrão. Uma pasta inclui tudo que há dentro dela.
 * - Usa `--no-verify` (não depende de hooks do usuário) e não assina, a menos de `sign: true`.
 * - A lista vai pela entrada padrão, então não há limite de tamanho de linha de comando (32 mil caracteres no
 *   Windows).
 * - A mensagem é gravada como veio: nenhuma linha de coautoria ou atribuição é acrescentada.
 */
export async function commitPaths(
  repo: string,
  paths: readonly string[],
  message: string,
  options: CommitOptions = {},
): Promise<string | null> {
  const { sign, ...rest } = options;
  const input = normalizePaths(paths).join('\0');
  const pathspec = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  await git(repo, ['--literal-pathspecs', 'add', ...pathspec], rest, { input });
  return withMessageFile(message, async (file) => {
    const result = await git(
      repo,
      [
        '--literal-pathspecs',
        'commit',
        '--only',
        '--no-verify',
        ...signFlags(sign),
        '--cleanup=whitespace',
        '-F',
        file,
        ...pathspec,
      ],
      rest,
      { input, allowFailure: true },
    );
    // "Nada a commitar" sai com código 1 e explica no stdout; erro de verdade escreve no stderr.
    if (result.exitCode === 1 && result.stderr.trim() === '') return null;
    if (result.exitCode !== 0) throw failure(result);
    return headSha(repo, rest);
  });
}

export interface TrailerCommit {
  sha: string;
  /** Data do autor, em ISO 8601 com o fuso de quem gravou. */
  authorDate: string;
  subject: string;
  message: string;
  trailers: CommitTrailers;
}

/** Busca por operação ou por sessão; exatamente um dos dois. O valor pode ser só o começo do identificador. */
export type TrailerQuery = { op: string; session?: never } | { session: string; op?: never };

/**
 * Commits alcançáveis a partir de `HEAD` cujo rodapé `Cabecao-Op` ou `Cabecao-Session` começa com o valor dado,
 * do mais novo para o mais antigo (a ordem que o `revertCommits` espera).
 *
 * O `git log --grep` só pré-seleciona; cada mensagem é conferida com `parseCommitTrailers`, para que um texto
 * igual no corpo de outro commit não entre no resultado.
 */
export async function findCommitsByTrailer(
  repo: string,
  query: TrailerQuery,
  options: GitOpOptions = {},
): Promise<TrailerCommit[]> {
  const key = query.op !== undefined ? 'op' : 'session';
  const value = (query.op ?? query.session ?? '').trim();
  if (!value || /\s/.test(value)) throw new TypeError('Informe o identificador da operação ou da sessão.');
  if ((await headSha(repo, options)) === null) return [];
  const needle = `Cabecao-${key === 'op' ? 'Op' : 'Session'}: ${value}`;
  const { stdout } = await git(
    repo,
    ['log', '-z', '--fixed-strings', `--grep=${needle}`, '--format=%H%n%aI%n%B', 'HEAD'],
    options,
  );
  const commits: TrailerCommit[] = [];
  for (const record of stdout.split('\0')) {
    const [sha, authorDate, ...lines] = record.replace(/^\n+/, '').split('\n');
    if (!sha || authorDate === undefined) continue;
    const message = lines.join('\n');
    const trailers = parseCommitTrailers(message);
    if (!trailers[key]?.startsWith(value)) continue;
    commits.push({ sha, authorDate, subject: lines[0] ?? '', message, trailers });
  }
  return commits;
}

/**
 * Desfaz os commits dados com UM commit novo de `git revert`, sem reescrever histórico. Devolve o SHA, ou `null`
 * quando desfazer não muda nada.
 *
 * - `shas` vai do mais novo para o mais antigo, como devolve o `findCommitsByTrailer`.
 * - O índice precisa estar limpo (lança {@link GitStateError}): o commit de revert leva o índice inteiro, e
 *   mudanças preparadas por outro motivo entrariam junto. Mudanças não preparadas em outros arquivos não
 *   atrapalham.
 * - Se o revert não aplica (conflito com mudanças posteriores, arquivo alterado na pasta de trabalho, commit de
 *   merge), o repositório volta ao estado anterior e o `GitError` do git é lançado.
 */
export async function revertCommits(
  repo: string,
  shas: readonly string[],
  message: string,
  options: CommitOptions = {},
): Promise<string | null> {
  const { sign, ...rest } = options;
  if (shas.length === 0) throw new TypeError('revertCommits precisa de pelo menos um commit.');
  for (const sha of shas) {
    if (!/^[0-9a-f]{4,64}$/i.test(sha)) throw new TypeError(`SHA inválido: "${sha}".`);
  }
  const staged = await git(repo, ['diff', '--cached', '--quiet'], rest, { allowFailure: true });
  if (staged.exitCode === 1) {
    throw new GitStateError(
      'Há mudanças preparadas no índice; faça o commit delas ou tire-as do índice antes de desfazer.',
    );
  }
  if (staged.exitCode !== 0) throw failure(staged);

  const undoPartialRevert = async () => {
    await git(repo, ['revert', '--quit'], rest, { allowFailure: true });
    await git(repo, ['reset', '--merge'], rest, { allowFailure: true });
  };
  const reverted = await git(repo, ['revert', '--no-commit', '--no-edit', ...signFlags(sign), ...shas], rest, {
    allowFailure: true,
  });
  if (reverted.exitCode !== 0) {
    await undoPartialRevert();
    throw failure(reverted);
  }
  return withMessageFile(message, async (file) => {
    const result = await git(
      repo,
      ['commit', '--no-verify', ...signFlags(sign), '--cleanup=whitespace', '-F', file],
      rest,
      { allowFailure: true },
    );
    // O `revert --no-commit` deixa o git em "revert em andamento" até o commit; aqui ele já terminou ou falhou.
    await git(repo, ['revert', '--quit'], rest, { allowFailure: true });
    if (result.exitCode === 1 && result.stderr.trim() === '') return null;
    if (result.exitCode !== 0) {
      await undoPartialRevert();
      throw failure(result);
    }
    return headSha(repo, rest);
  });
}

/** Nome de ponto de restauração para um instante, no fuso da máquina: `2026-11-12-143210-482`. */
export function restorePointName(date: Date): string {
  return formatDate(date, 'YYYY-MM-DD-HHmmss-SSS');
}

export interface RestorePoint {
  /** Nome completo da tag: `cabecao/restore/<nome>`. */
  tag: string;
  /** Commit marcado. */
  sha: string;
}

/**
 * Cria a tag local `cabecao/restore/<nome>` no commit atual, antes de uma manutenção.
 *
 * `name` é normalmente o `restorePointName(data)`; uma `Date` é convertida assim. A tag é leve e nunca assinada.
 * Lança `GitError` se a tag já existe ou se o nome não serve para uma referência do git, e {@link GitStateError}
 * num repositório sem commits.
 */
export async function createRestorePoint(
  repo: string,
  name: string | Date,
  options: GitOpOptions = {},
): Promise<RestorePoint> {
  const suffix = typeof name === 'string' ? name.trim() : restorePointName(name);
  if (!suffix || suffix.startsWith('-')) throw new TypeError(`Nome de ponto de restauração inválido: "${suffix}".`);
  const sha = await headSha(repo, options);
  if (sha === null) throw new GitStateError('O repositório ainda não tem commits; não há o que restaurar.');
  const tag = `${RESTORE_TAG_PREFIX}${suffix}`;
  await git(repo, ['tag', '--no-sign', '--', tag, sha], options);
  return { tag, sha };
}
