// Onde e como cada cliente de IA guarda os hooks que o `cabecao install-hooks` instala. Os eventos de cada cliente vêm
// do módulo de tradução dele (`hook/clients/`): o que o módulo não traduz não é instalado. Formatos conferidos em
// 02/12/2026 contra a documentação oficial de cada cliente (as fontes estão nos módulos de `hook/clients/`), NÃO contra
// os clientes rodando.
//
// - Claude Code (sem o plugin): `<CLAUDE_CONFIG_DIR ou ~/.claude>/settings.json`, chave `hooks`, o mesmo formato do
//   `hooks.json` do plugin; forma "exec" (`command` + `args`, sem shell), prazo em segundos;
// - Codex: `<CODEX_HOME ou ~/.codex>/hooks.json`, `{"hooks":{"<Evento>":[{"hooks":[{"type":"command","command":...}]}]}}`,
//   comando numa linha só (passa por um shell), prazo em segundos, `async` no PostToolUse;
// - Gemini CLI: `~/.gemini/settings.json`, chave `hooks`, o mesmo aninhamento, com `name` e `description`, prazo em
//   MILISSEGUNDOS;
// - Cursor: `~/.cursor/hooks.json`, `{"version":1,"hooks":{"<evento>":[{"command":...,"timeout":...}]}}` (sem o nível
//   do `matcher`), prazo em segundos; no Windows o Cursor roda o comando pelo PowerShell.
import { posix, win32 } from 'node:path';
import { CliError } from '../errors.ts';
import { HOOK_CLIENTS } from '../hook/clients/index.ts';
import type { HookClient, HookEvent } from '../hook/clients/types.ts';
import { HOOK_EVENTS } from '../hook/clients/types.ts';
import type { Location } from '../install-client/clients.ts';
import { CLIENTS } from '../install-client/clients.ts';
import type { JsonValue } from '../install-client/jsonc.ts';
import type { Launch } from '../install-client/launch.ts';

export const HOOK_INSTALL_CLIENTS = ['claude-code', 'codex', 'cursor', 'gemini'] as const;
export type HookInstallClientId = (typeof HOOK_INSTALL_CLIENTS)[number];

export function isHookInstallClient(value: string): value is HookInstallClientId {
  return (HOOK_INSTALL_CLIENTS as readonly string[]).includes(value);
}

/** Por que um cliente do `install-client` não tem hooks pelo `install-hooks`. */
export const NO_HOOKS: Readonly<Record<string, string>> = {
  'claude-desktop': 'o Claude Desktop não tem hooks (valem as instruções do servidor MCP)',
  vscode: 'o VS Code não tem hooks equivalentes (valem as instruções do servidor MCP e as skills)',
  antigravity:
    'o Antigravity tem hooks num formato próprio que a documentação de 02/12/2026 não descreve o bastante (a saída vazia da parada) para instalar com segurança; valem as instruções do servidor MCP e as skills',
};

/** Como o comando vai escrito no arquivo: sem shell (`exec`), ou numa linha para o shell do cliente. */
export type ShellStyle = 'exec' | 'posix' | 'cmd' | 'powershell';

/** O formato das entradas no arquivo. */
export type Layout = 'nested' | 'flat';

export interface HookTarget {
  readonly id: HookInstallClientId;
  readonly label: string;
  readonly client: HookClient;
  readonly layout: Layout;
  /** Prazo em segundos (`s`) ou milissegundos (`ms`). */
  readonly timeoutUnit: 's' | 'ms';
  /** Pede `"version": 1` na raiz (Cursor). */
  readonly version?: number;
  file(location: Location): string;
  shell(platform: NodeJS.Platform): ShellStyle;
  /** O que este cliente não cobre, uma linha cada. */
  readonly uncovered: readonly string[];
  /** O que o usuário ainda precisa fazer depois de instalar. */
  readonly manual: readonly string[];
}

function pathFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix;
}

function envDir(location: Location, name: string): string | undefined {
  const value = location.env[name];
  return value !== undefined && value !== '' && pathFor(location.platform).isAbsolute(value) ? value : undefined;
}

export const HOOK_TARGETS: Readonly<Record<HookInstallClientId, HookTarget>> = {
  'claude-code': {
    id: 'claude-code',
    label: CLIENTS['claude-code'].label,
    client: HOOK_CLIENTS['claude-code'] as HookClient,
    layout: 'nested',
    timeoutUnit: 's',
    file: (location) =>
      pathFor(location.platform).join(
        envDir(location, 'CLAUDE_CONFIG_DIR') ?? pathFor(location.platform).join(location.home, '.claude'),
        'settings.json',
      ),
    shell: () => 'exec',
    uncovered: [],
    manual: ['Abra uma sessão nova do Claude Code: o briefing é do início de sessão.'],
  },
  codex: {
    id: 'codex',
    label: CLIENTS.codex.label,
    client: HOOK_CLIENTS.codex as HookClient,
    layout: 'nested',
    timeoutUnit: 's',
    file: (location) =>
      pathFor(location.platform).join(
        envDir(location, 'CODEX_HOME') ?? pathFor(location.platform).join(location.home, '.codex'),
        'hooks.json',
      ),
    shell: (platform) => (platform === 'win32' ? 'cmd' : 'posix'),
    uncovered: [
      'compactação: o PreCompact do Codex ignora a saída (depois de compactar, o início de sessão roda de novo e reentrega a tarefa)',
    ],
    manual: [
      'No Codex, revise e confie nos hooks com /hooks: ele não roda um hook novo ou alterado sem isso (e de novo a cada atualização do Cabeção que mudar o comando).',
    ],
  },
  cursor: {
    id: 'cursor',
    label: CLIENTS.cursor.label,
    client: HOOK_CLIENTS.cursor as HookClient,
    layout: 'flat',
    timeoutUnit: 's',
    version: 1,
    file: (location) => pathFor(location.platform).join(location.home, '.cursor', 'hooks.json'),
    shell: (platform) => (platform === 'win32' ? 'powershell' : 'posix'),
    uncovered: [
      'busca a cada pedido: o beforeSubmitPrompt do Cursor não injeta contexto',
      'contador de ações: o postToolUse não é documentado como assíncrono (o ponto de controle segue pelos arquivos do projeto)',
      'compactação e subagente: o preCompact e o subagentStart do Cursor não injetam contexto',
      'há relatos de que o contexto do sessionStart não chega ao modelo; as instruções do servidor MCP e as skills continuam valendo',
    ],
    manual: ['Reinicie o Cursor.'],
  },
  gemini: {
    id: 'gemini',
    label: CLIENTS.gemini.label,
    client: HOOK_CLIENTS.gemini as HookClient,
    layout: 'nested',
    timeoutUnit: 'ms',
    file: (location) => pathFor(location.platform).join(location.home, '.gemini', 'settings.json'),
    shell: (platform) => (platform === 'win32' ? 'cmd' : 'posix'),
    uncovered: [
      'contador de ações: o AfterTool não é documentado como assíncrono (o ponto de controle segue pelos arquivos do projeto)',
      'compactação: o PreCompress só mostra uma mensagem ao usuário',
      'subagente: o Gemini CLI não tem esse evento',
    ],
    manual: [
      'Abra uma sessão nova do Gemini CLI (os hooks ficam ligados por padrão; "hooksConfig.enabled": false desliga).',
    ],
  },
};

/** Prazo de cada evento, em segundos (o do próprio comando é menor: este é a rede de segurança). */
const TIMEOUT_SECONDS: Readonly<Record<HookEvent, number>> = {
  start: 15,
  prompt: 5,
  stop: 10,
  tool: 5,
  compact: 5,
  subagent: 5,
  end: 5,
};

/** O Codex limita o SessionEnd a 3 segundos. */
const CODEX_END_SECONDS = 3;

/** Uma linha de cada evento, para o `description` do Gemini CLI. */
const DESCRIPTIONS: Readonly<Record<HookEvent, string>> = {
  start: 'Cabeção: briefing do cérebro no início da sessão',
  prompt: 'Cabeção: notas do cérebro que casam com o pedido',
  stop: 'Cabeção: ponto de controle antes de parar',
  tool: 'Cabeção: contador de ações da sessão',
  compact: 'Cabeção: instruções para a compactação',
  subagent: 'Cabeção: contexto do subagente',
  end: 'Cabeção: sync em segundo plano no fim da sessão',
};

/** Os eventos do Cabeção que o cliente cobre, na ordem dos eventos. */
export function coveredEvents(target: HookTarget): HookEvent[] {
  return HOOK_EVENTS.filter((event) => target.client.events[event] !== undefined);
}

/** Os argumentos do Cabeção para um evento (sem o Node e o arquivo do bin). */
export function hookArgs(target: HookTarget, event: HookEvent, brain: string): string[] {
  return ['hook', event, '--client', target.id, '--brain', brain];
}

const SAFE_ARG = /^[A-Za-z0-9_\-./:=@+,]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: é justamente o que a citação recusa
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/** Um argumento (o caminho do Node, do Cabeção ou do cérebro) que não dá para escrever com segurança no shell do cliente. */
export class UnquotableArgError extends CliError {
  constructor(arg: string, style: Exclude<ShellStyle, 'exec'>, why: string) {
    const shell = style === 'posix' ? 'sh' : style === 'cmd' ? 'cmd.exe' : 'PowerShell';
    super(
      `o caminho ${JSON.stringify(arg)} não pode ser escrito com segurança no comando que o cliente roda pelo ${shell} (${why}); nada foi gravado para este cliente`,
      {
        code: 'unsafe_hook_path',
        hint: 'Mova o cérebro (ou a instalação do Cabeção) para uma pasta sem esse caractere e rode "cabecao install-hooks" de novo, ou use --print e escreva o hook à mão.',
      },
    );
  }
}

/** sh: aspas simples, dentro das quais nada expande; a própria aspa simples sai e entra (`'\''`). */
function quotePosix(arg: string): string {
  if (CONTROL_CHAR.test(arg)) throw new UnquotableArgError(arg, 'posix', 'tem caractere de controle');
  return SAFE_ARG.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * PowerShell: sempre aspas simples, dentro das quais nada expande (`$var`, `$(...)`, a crase). A aspa simples se
 * escreve dobrada, e também as tipográficas (‘ ’ ‚ ‛), que o PowerShell aceita como aspa simples. Recusa o que o
 * PowerShell 5.1 estraga ao repassar o argumento ao programa: aspas duplas e a barra invertida no fim (ele põe o
 * argumento com espaço entre aspas duplas sem escapar a barra, que então escapa a aspa).
 */
function quotePowerShell(arg: string): string {
  if (CONTROL_CHAR.test(arg)) throw new UnquotableArgError(arg, 'powershell', 'tem caractere de controle');
  if (/["“”„]/.test(arg)) throw new UnquotableArgError(arg, 'powershell', 'tem aspas duplas');
  if (arg.endsWith('\\')) throw new UnquotableArgError(arg, 'powershell', 'termina com barra invertida');
  return `'${arg.replace(/['‘’‚‛]/g, '$&$&')}'`;
}

/**
 * cmd.exe: aspas duplas protegem `&`, `|`, `<`, `>`, `^`, `(` e `)`, mas NÃO a expansão de variável: `%VAR%` (e
 * `!VAR!`, com a expansão atrasada ligada no registro) expande mesmo entre aspas, e não há escape para isso dentro
 * delas. Por isso um argumento com `%`, `!` ou aspas duplas é recusado. As barras invertidas antes da aspa que fecha
 * vão dobradas, para o programa (que lê a linha pelas regras do C do Windows) não as tomar como escape da aspa.
 */
function quoteCmd(arg: string): string {
  if (CONTROL_CHAR.test(arg)) throw new UnquotableArgError(arg, 'cmd', 'tem caractere de controle');
  const bad = /[%!"]/.exec(arg);
  if (bad !== null)
    throw new UnquotableArgError(arg, 'cmd', `tem "${bad[0]}", que o cmd.exe expande ou não sabe citar`);
  if (SAFE_ARG.test(arg)) return arg;
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * O comando numa linha, com as aspas do shell do cliente. A linha termina de modo que QUALQUER falha do comando vire
 * saída 0 (`|| exit 0`; no PowerShell, `; exit 0`): o Cabeção sempre sai com 0 num hook, mas um programa que não roda
 * (o Node removido) ou uma versão antiga da CLI, sem o comando `hook` ou sem o `--client`, sai com outro código, e um
 * hook que falha pode bloquear o pedido ou a parada do agente. A saída de uma execução boa passa como está. Lança
 * `UnquotableArgError` quando um argumento não pode ser escrito com segurança naquele shell.
 */
export function shellCommand(argv: readonly string[], style: Exclude<ShellStyle, 'exec'>): string {
  if (style === 'posix') return `${argv.map(quotePosix).join(' ')} || exit 0`;
  if (style === 'cmd') return `${argv.map(quoteCmd).join(' ')} || exit /b 0`;
  // no PowerShell, um programa entre aspas no começo da linha só roda com o operador de chamada
  return `& ${argv.map(quotePowerShell).join(' ')}; exit 0`;
}

/**
 * A entrada de um evento no arquivo do cliente. `base` é como rodar o Cabeção (`resolveCommand` sem argumentos): o Node
 * e o arquivo do bin, ou o `npx` com a versão fixada.
 */
export function hookEntry(
  target: HookTarget,
  event: HookEvent,
  base: Launch,
  brain: string,
  platform: NodeJS.Platform,
): JsonValue {
  const args = [...base.args, ...hookArgs(target, event, brain)];
  const seconds = target.id === 'codex' && event === 'end' ? CODEX_END_SECONDS : TIMEOUT_SECONDS[event];
  const timeout = target.timeoutUnit === 'ms' ? seconds * 1000 : seconds;
  const style = target.shell(platform);
  const command =
    style === 'exec' ? { command: base.command, args } : { command: shellCommand([base.command, ...args], style) };
  // só o contador de ações roda em segundo plano (os outros precisam da resposta), onde o cliente documenta isso
  const background = event === 'tool' && (target.id === 'claude-code' || target.id === 'codex') ? { async: true } : {};
  if (target.layout === 'flat') return { ...command, timeout };
  const handler =
    target.id === 'gemini'
      ? { name: `cabecao-${event}`, type: 'command', ...command, timeout, description: DESCRIPTIONS[event] }
      : { type: 'command', ...command, timeout, ...background };
  return { hooks: [handler] };
}

/** As entradas desejadas, por nome do evento no cliente. */
export function desiredHooks(
  target: HookTarget,
  base: Launch,
  brain: string,
  platform: NodeJS.Platform,
): Map<string, JsonValue> {
  const out = new Map<string, JsonValue>();
  for (const event of coveredEvents(target)) {
    const native = target.client.events[event];
    if (native !== undefined) out.set(native, hookEntry(target, event, base, brain, platform));
  }
  return out;
}
