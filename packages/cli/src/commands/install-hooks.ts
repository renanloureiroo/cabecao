// `cabecao install-hooks [<cliente>...] [--all] [--print] [--remove] [--npx]`: instala os hooks do Cabeção (briefing no
// início, busca a cada pedido, ponto de controle antes de parar...) nos clientes de IA que têm hooks equivalentes aos
// do plugin do Claude Code: Codex, Cursor, Gemini CLI e o próprio Claude Code sem o plugin. Onde o cliente não tem um
// evento, aquele pedaço não existe nele (continuam valendo as instruções do servidor MCP e as skills).
//
// Cada hook roda `cabecao hook <evento> --client <id> --brain <pasta>`, pelo Node e pelo arquivo do bin numa instalação
// estável (o mesmo critério do `install-client`) ou pelo `npx` com a versão fixada. Só as entradas do Cabeção são
// tocadas (`install-hooks/edit.ts`): a instalação troca as do MESMO cérebro (as de outro cérebro ficam), e o
// `--remove` tira TODAS as do Cabeção do cliente, de qualquer cérebro (como o `uninstall`); ele não pede cérebro.
// Nos clientes em que o comando é uma linha de shell, um caminho que não dá para citar com segurança naquele shell
// (`%` no cmd.exe, aspas duplas no PowerShell...) recusa só aquele cliente, com o motivo.
import { homeDir, resolveBrain } from '../brain.ts';
import { CliError, UsageError } from '../errors.ts';
import { CLIENT_IDS, CLIENTS, isClientId, type Location } from '../install-client/clients.ts';
import { isDirectory } from '../install-client/files.ts';
import type { JsonValue } from '../install-client/jsonc.ts';
import type { Launch } from '../install-client/launch.ts';
import { resolveCommand } from '../install-client/launch.ts';
import type { PluginState } from '../install-client/plugin.ts';
import { claudePlugin, pluginActive } from '../install-client/plugin.ts';
import { detectClients } from '../install-client/register.ts';
import type { HookFileChange, HookOutcome } from '../install-hooks/edit.ts';
import { applyHooks, previewDocument, readHookState } from '../install-hooks/edit.ts';
import type { HookInstallClientId, HookTarget } from '../install-hooks/targets.ts';
import {
  coveredEvents,
  desiredHooks,
  HOOK_INSTALL_CLIENTS,
  HOOK_TARGETS,
  isHookInstallClient,
  NO_HOOKS,
  UnquotableArgError,
} from '../install-hooks/targets.ts';
import { didYouMean } from '../suggest.ts';
import { displayPath } from '../text.ts';
import type { CommandContext, CommandResult } from '../types.ts';

const OUTCOME_TEXT: Readonly<Record<HookOutcome, string>> = {
  installed: 'hooks instalados',
  updated: 'hooks atualizados',
  unchanged: 'hooks já estavam em dia',
  removed: 'hooks removidos',
  absent: 'não havia hooks do Cabeção',
};

export interface HookClientReport {
  readonly client: HookInstallClientId;
  readonly label: string;
  readonly status: HookOutcome | 'skipped' | 'failed';
  readonly path: string;
  /** Os eventos do cliente com hook do Cabeção (na instalação). */
  readonly events: readonly string[];
  readonly backup?: string;
  /** Por que foi pulado, ou o erro. */
  readonly reason?: string;
  readonly uncovered: readonly string[];
  readonly manual: readonly string[];
}

/** O plugin do Cabeção já traz os hooks no Claude Code: no settings.json eles rodariam em dobro. */
export const PLUGIN_SKIP_TEXT =
  'o plugin do Cabeção está instalado e ligado no Claude Code e já traz esses hooks; no settings.json eles rodariam em dobro. Nada foi instalado aqui.';

function selected(ctx: CommandContext): HookInstallClientId[] {
  const unknown = ctx.positionals.filter((name) => !isClientId(name));
  if (unknown.length > 0) {
    const [first = ''] = unknown;
    throw new UsageError(
      `cliente desconhecido: ${unknown.join(', ')}.${didYouMean(first, CLIENT_IDS)} Os clientes com hooks são: ${HOOK_INSTALL_CLIENTS.join(', ')}`,
    );
  }
  const unsupported = ctx.positionals.filter((name) => !isHookInstallClient(name));
  if (unsupported.length > 0) {
    throw new CliError(unsupported.map((id) => NO_HOOKS[id] ?? `${id} não tem hooks`).join('; '), {
      code: 'no_hooks',
      hint: `Os clientes com hooks são: ${HOOK_INSTALL_CLIENTS.join(', ')}.`,
    });
  }
  return [...new Set(ctx.positionals.filter(isHookInstallClient))];
}

/** Como rodar o Cabeção nos hooks (`--npx` força o `npx`) e as duas formas aceitas como em dia. */
export async function hookLaunches(
  ctx: Pick<CommandContext, 'execPath' | 'binPath' | 'platform'>,
  forceNpx: boolean,
): Promise<{ chosen: Launch; accepted: Launch[] }> {
  const chosen = await resolveCommand(ctx, [], forceNpx);
  const other = await resolveCommand(ctx, [], !forceNpx);
  return { chosen, accepted: [chosen, other] };
}

function blockText(report: HookClientReport, home: string): string {
  const where = displayPath(report.path, home);
  const lines: string[] = [];
  if (report.status === 'skipped') lines.push(`${report.label}: pulado: ${report.reason ?? ''}`);
  else if (report.status === 'failed') lines.push(`${report.label}: falhou: ${report.reason ?? ''}`);
  else {
    const events = report.events.length > 0 && report.status !== 'removed' && report.status !== 'absent';
    lines.push(
      `${report.label}: ${OUTCOME_TEXT[report.status]} em ${where}${events ? ` (${report.events.join(', ')})` : ''}`,
    );
    if (report.backup !== undefined) lines.push(`  original guardado em ${displayPath(report.backup, home)}`);
  }
  if (report.status !== 'removed' && report.status !== 'absent' && report.status !== 'failed') {
    for (const item of report.uncovered) lines.push(`  não cobre: ${item}`);
    const notice = CLIENTS[report.client].notice;
    if (notice !== undefined && report.status !== 'skipped') lines.push(`  aviso: ${notice}`);
    if (report.status === 'installed' || report.status === 'updated') {
      for (const item of report.manual) lines.push(`  falta você: ${item}`);
    }
  }
  return lines.join('\n');
}

interface Plan {
  readonly target: HookTarget;
  readonly path: string;
  readonly desired: Map<string, JsonValue>;
}

function printText(plans: readonly Plan[], home: string, plugin: PluginState): string {
  const blocks = plans.map(({ target, path, desired }) => {
    const lines = [`# ${target.label}: ${displayPath(path, home)}`];
    if (target.id === 'claude-code' && pluginActive(plugin)) lines.push(`# aviso: ${PLUGIN_SKIP_TEXT}`);
    for (const item of target.uncovered) lines.push(`# não cobre: ${item}`);
    for (const item of target.manual) lines.push(`# depois: ${item}`);
    lines.push(
      '# o Cabeção junta isto ao que já existe no arquivo (os seus hooks ficam; os do Cabeção são trocados):',
      previewDocument(target, desired),
    );
    return lines.join('\n');
  });
  return [...blocks, '# Nada foi gravado (--print).'].join('\n');
}

export async function run(ctx: CommandContext): Promise<CommandResult> {
  const all = ctx.values.all === true;
  const print = ctx.values.print === true;
  const remove = ctx.values.remove === true;
  if (print && remove) throw new UsageError('--print e --remove não combinam');
  const named = selected(ctx);
  if (all && named.length > 0) throw new UsageError('use --all ou o nome dos clientes, não os dois');
  if (remove && ctx.values.npx === true) throw new UsageError('--npx não combina com --remove');

  const location: Location = { platform: ctx.platform, env: ctx.env, home: homeDir(ctx) };
  const home = location.home;
  let ids: HookInstallClientId[];
  if (named.length > 0) ids = named;
  else if (print || remove) ids = [...HOOK_INSTALL_CLIENTS];
  else ids = (await detectClients(ctx, location)).filter(isHookInstallClient);
  const plugin = await claudePlugin(location);

  if (remove) {
    // todas as entradas do Cabeção, de qualquer cérebro
    const reports: HookClientReport[] = [];
    for (const id of ids) {
      const target = HOOK_TARGETS[id];
      const path = target.file(location);
      reports.push(await applyOne(ctx, target, path, undefined));
    }
    const removed = reports.filter((report) => report.status === 'removed');
    const text =
      removed.length === 0 && reports.every((report) => report.status === 'absent')
        ? 'Nenhum hook do Cabeção instalado aí: nada a remover.'
        : reports
            .filter((report) => report.status !== 'absent' || named.length > 0)
            .map((report) => blockText(report, home))
            .join('\n');
    const failed = reports.some((report) => report.status === 'failed');
    return { code: failed ? 1 : 0, data: { action: 'remove', clients: reports }, text };
  }

  if (ids.length === 0) {
    return {
      data: { action: 'install', clients: [] },
      text: [
        'Nenhum cliente de IA com hooks foi detectado nesta máquina.',
        `Depois de instalar um (${HOOK_INSTALL_CLIENTS.join(', ')}), rode "cabecao install-hooks" de novo, ou diga o cliente: "cabecao install-hooks codex".`,
      ].join('\n'),
    };
  }

  const brain = await resolveBrain(ctx);
  const { chosen } = await hookLaunches(ctx, ctx.values.npx === true);
  // um caminho que não dá para escrever com segurança no shell de um cliente: aquele cliente fica de fora, com o motivo
  const refused: HookClientReport[] = [];
  const plans: Plan[] = ids.flatMap((id) => {
    const target = HOOK_TARGETS[id];
    const path = target.file(location);
    try {
      return [{ target, path, desired: desiredHooks(target, chosen, brain, ctx.platform) }];
    } catch (error) {
      if (!(error instanceof UnquotableArgError)) throw error;
      ctx.stderr.write(`cabecao: ${target.label}: ${error.message}\n`);
      if (error.hint !== undefined) ctx.stderr.write(`${error.hint}\n`);
      refused.push({ ...base(target, path), status: 'failed', reason: error.message });
      return [];
    }
  });

  if (print) {
    return {
      code: refused.length > 0 ? 1 : 0,
      data: {
        action: 'print',
        brain,
        launch: chosen,
        clients: plans.map(({ target, path, desired }) => ({
          client: target.id,
          label: target.label,
          path,
          events: coveredEvents(target),
          hooks: Object.fromEntries(desired),
          uncovered: target.uncovered,
          manual: target.manual,
        })),
        ...(refused.length > 0 ? { refused } : {}),
      },
      text: [printText(plans, home, plugin), ...refused.map((report) => blockText(report, home))].join('\n'),
    };
  }

  if (!(await isDirectory(brain))) ctx.stderr.write(`cabecao: aviso: a pasta do cérebro ainda não existe: ${brain}\n`);
  const reports: HookClientReport[] = [...refused];
  for (const plan of plans) {
    if (plan.target.id === 'claude-code' && pluginActive(plugin)) {
      const state = await readHookState(plan.target, plan.path, []);
      const extra =
        state.events.length > 0
          ? ` E há hooks do Cabeção no ${displayPath(plan.path, home)} também: eles rodam em dobro com os do plugin; tire-os com "cabecao install-hooks --remove claude-code".`
          : '';
      reports.push({
        ...base(plan.target, plan.path),
        status: 'skipped',
        reason: `${PLUGIN_SKIP_TEXT}${extra}`,
      });
      continue;
    }
    reports.push(await applyOne(ctx, plan.target, plan.path, plan.desired));
  }
  const failed = reports.some((report) => report.status === 'failed');
  return {
    code: failed ? 1 : 0,
    data: { action: 'install', brain, launch: chosen, clients: reports },
    text: reports.map((report) => blockText(report, home)).join('\n'),
  };
}

function base(target: HookTarget, path: string): Omit<HookClientReport, 'status'> {
  return {
    client: target.id,
    label: target.label,
    path,
    events: [],
    uncovered: target.uncovered,
    manual: target.manual,
  };
}

/** Instala ou tira os hooks de um cliente. Um cliente com problema não impede os outros: o erro vai para o stderr. */
async function applyOne(
  ctx: CommandContext,
  target: HookTarget,
  path: string,
  desired: Map<string, JsonValue> | undefined,
): Promise<HookClientReport> {
  try {
    const change: HookFileChange = await applyHooks(target, path, desired);
    return {
      ...base(target, path),
      status: change.status,
      events: desired === undefined ? [] : [...desired.keys()],
      ...(change.backup === undefined ? {} : { backup: change.backup }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`cabecao: ${target.label}: ${message}\n`);
    if (error instanceof CliError && error.hint !== undefined) ctx.stderr.write(`${error.hint}\n`);
    return { ...base(target, path), status: 'failed', reason: message };
  }
}
