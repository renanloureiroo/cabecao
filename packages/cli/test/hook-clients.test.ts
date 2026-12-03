// Os módulos de tradução dos hooks de cada cliente (Codex, Gemini CLI, Cursor; o do Claude Code está em hook.test.ts)
// e uma sessão simulada de ponta a ponta com os JSONs no formato de cada um: início, pedido, ação, parada com trabalho
// não gravado, parada de novo, fim. Os formatos foram conferidos contra a documentação de cada cliente em 02/12/2026;
// NENHUM cliente roda aqui: os JSONs de entrada são os da documentação, montados à mão.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { codex } from '../src/hook/clients/codex.ts';
import { cursor } from '../src/hook/clients/cursor.ts';
import { gemini } from '../src/hook/clients/gemini.ts';
import { HOOK_CLIENTS } from '../src/hook/clients/index.ts';
import type { HookEvent } from '../src/hook/clients/types.ts';
import { HOOK_EVENTS } from '../src/hook/clients/types.ts';
import { sessionDir } from '../src/hook/project.ts';
import { readSession } from '../src/hook/session.ts';
import type { Exec } from '../src/types.ts';
import { brainRepo, disposeSandbox, freshDir, machine, TEST_TIMEOUT_MS } from './helpers.ts';

let brain: string;
let m: ReturnType<typeof machine>;
let project: string;
let repo: { head: string; status: string };

const fakeGit: Exec = async (file, args) => {
  if (file !== 'git') return { code: 1, stdout: '', stderr: '' };
  if (args.join(' ') === 'rev-parse --abbrev-ref HEAD') return { code: 0, stdout: 'main\n', stderr: '' };
  if (args.includes('status')) return { code: 0, stdout: repo.status, stderr: '' };
  if (args.includes('--verify')) return { code: 0, stdout: `${repo.head}\n`, stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
};

/** "cabecao" falso para o sync destacado do fim de sessão: só sai. */
async function fakeBin(): Promise<string> {
  const path = join(freshDir('bin falso'), 'cabecao-falso.mjs');
  await writeFile(path, 'process.exit(0);\n');
  return path;
}

beforeEach(async () => {
  brain = await brainRepo();
  m = machine();
  project = join(freshDir('projetos'), 'atlas');
  await mkdir(project, { recursive: true });
  repo = { head: 'a'.repeat(40), status: '' };
});

afterAll(disposeSandbox);

function hook(client: string, event: HookEvent, input: unknown, env: Record<string, string> = {}, binPath?: string) {
  return m.cabecao(['hook', event, '--client', client, '--brain', brain], {
    exec: fakeGit,
    env: { ...m.env, ...env },
    readStdin: async () => JSON.stringify(input),
    ...(binPath === undefined ? {} : { binPath }),
  });
}

const one = (stdout: string): Record<string, unknown> => {
  expect(stdout.trimEnd().split('\n')).toHaveLength(1);
  return JSON.parse(stdout) as Record<string, unknown>;
};

describe('módulos de tradução', () => {
  it('cada cliente declara só os eventos que tem; o que falta devolve a saída vazia', async () => {
    expect(Object.keys(codex.events).sort()).toEqual(['end', 'prompt', 'start', 'stop', 'subagent', 'tool']);
    expect(Object.keys(gemini.events).sort()).toEqual(['end', 'prompt', 'start', 'stop']);
    expect(Object.keys(cursor.events).sort()).toEqual(['end', 'start', 'stop']);
    for (const client of Object.values(HOOK_CLIENTS)) {
      for (const event of Object.keys(client.events)) expect(HOOK_EVENTS).toContain(event);
    }
    // evento que o cliente não tem: nada é lido nem feito
    const result = await hook('cursor', 'prompt', { conversation_id: 'c', prompt: 'como o atlas usa o rabbitmq?' });
    expect(result).toMatchObject({ code: 0, stdout: '{}\n' });
  });

  it('Codex: entrada do Claude Code; contexto em hookSpecificOutput; Stop com JSON; SessionEnd sem saída', () => {
    expect(
      codex.parse('start', JSON.stringify({ session_id: 'x', cwd: '/p', source: 'resume', model: 'gpt' })),
    ).toEqual({
      sessionId: 'x',
      cwd: '/p',
      prompt: null,
      stopHookActive: false,
      source: 'resume',
      reason: null,
    });
    expect(codex.parse('stop', '{"session_id":"x","turn_id":"t","stop_hook_active":true}').stopHookActive).toBe(true);
    expect(codex.parse('prompt', '{"session_id":"x","turn_id":"t","prompt":"oi tudo bem"}').prompt).toBe('oi tudo bem');
    expect(codex.sessionFromPrefix('{"session_id":"x","turn_id":"t","tool_name":"shell","tool_input":{')).toBe('x');
    expect(JSON.parse(codex.render('subagent', { kind: 'context', text: 'c' }))).toEqual({
      hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'c' },
    });
    expect(JSON.parse(codex.render('stop', { kind: 'block', reason: 'r' }))).toEqual({
      decision: 'block',
      reason: 'r',
    });
    expect(codex.render('stop', { kind: 'none' })).toBe('{}');
    expect(codex.render('end', { kind: 'none' })).toBe('');
    // sem compactação: instruções viram nada
    expect(codex.render('compact', { kind: 'instructions', text: 'x' })).toBe('');
  });

  it('Gemini CLI: BeforeAgent com additionalContext; AfterAgent nega com o motivo', () => {
    expect(
      gemini.parse('prompt', '{"session_id":"g","cwd":"/p","prompt":"como vai o atlas?","timestamp":"t"}'),
    ).toMatchObject({ sessionId: 'g', cwd: '/p', prompt: 'como vai o atlas?' });
    expect(
      gemini.parse('stop', '{"session_id":"g","stop_hook_active":true,"prompt_response":"x"}').stopHookActive,
    ).toBe(true);
    expect(JSON.parse(gemini.render('prompt', { kind: 'context', text: 'c' }))).toEqual({
      hookSpecificOutput: { additionalContext: 'c' },
    });
    expect(JSON.parse(gemini.render('stop', { kind: 'block', reason: 'r' }))).toEqual({
      decision: 'deny',
      reason: 'r',
    });
    expect(gemini.render('end', { kind: 'none' })).toBe('{}');
    expect(sessionDir({ GEMINI_PROJECT_DIR: '/proj' }, gemini, '/p', '/proc')).toBe('/proj');
  });

  it('Cursor: conversation_id e workspace_roots; só cobra em parada concluída sem continuação; followup_message', () => {
    const input = {
      conversation_id: 'conv-1',
      generation_id: 'g',
      hook_event_name: 'stop',
      workspace_roots: ['/w/atlas', '/w/outro'],
      status: 'completed',
      loop_count: 0,
    };
    expect(cursor.parse('stop', JSON.stringify(input))).toEqual({
      sessionId: 'conv-1',
      cwd: '/w/atlas',
      prompt: null,
      stopHookActive: false,
      source: null,
      reason: null,
    });
    expect(cursor.parse('stop', JSON.stringify({ ...input, loop_count: 1 })).stopHookActive).toBe(true);
    expect(cursor.parse('stop', JSON.stringify({ ...input, status: 'aborted' })).stopHookActive).toBe(true);
    expect(cursor.parse('stop', JSON.stringify({ ...input, loop_count: '0' })).stopHookActive).toBe(true);
    expect(JSON.parse(cursor.render('start', { kind: 'context', text: 'c' }))).toEqual({ additional_context: 'c' });
    expect(JSON.parse(cursor.render('stop', { kind: 'block', reason: 'r' }))).toEqual({ followup_message: 'r' });
    expect(cursor.render('stop', { kind: 'none' })).toBe('{}');
    // os hooks do usuário rodam em ~/.cursor: sem a pasta na entrada nem no ambiente, não há pasta da sessão
    expect(sessionDir({}, cursor, null, '/home/u/.cursor')).toBeNull();
    expect(sessionDir({ CURSOR_PROJECT_DIR: '/w/x' }, cursor, null, '/home/u/.cursor')).toBe('/w/x');
  });
});

describe('sessões simuladas de ponta a ponta', { timeout: TEST_TIMEOUT_MS }, () => {
  const handleOf = (context: string) => /session_handle desta sessão: ([0-9A-Z]{26})/.exec(context)?.[1] ?? '';

  it('Codex', async () => {
    const id = '019a-codex-session';
    const start = one(
      (
        await hook('codex', 'start', {
          session_id: id,
          cwd: project,
          hook_event_name: 'SessionStart',
          source: 'startup',
        })
      ).stdout,
    ) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(start.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(start.hookSpecificOutput.additionalContext).toContain('Escopo: project:atlas');
    const handle = handleOf(start.hookSpecificOutput.additionalContext);
    expect(await readSession(brain, id)).toMatchObject({
      client: 'codex',
      session_handle: handle,
      scope: 'project:atlas',
    });

    const prompt = one(
      (
        await hook('codex', 'prompt', {
          session_id: id,
          turn_id: 't1',
          cwd: project,
          hook_event_name: 'UserPromptSubmit',
          prompt: 'quem lidera o projeto atlas hoje, a ana prado?',
        })
      ).stdout,
    ) as { hookSpecificOutput?: { additionalContext: string } };
    expect(prompt.hookSpecificOutput?.additionalContext ?? '').toContain('cabecao-dados-');

    const tool = await hook('codex', 'tool', {
      session_id: id,
      turn_id: 't1',
      hook_event_name: 'PostToolUse',
      tool_name: 'shell',
      tool_input: { command: ['ls'] },
      tool_response: 'x',
    });
    expect(tool).toMatchObject({ code: 0, stdout: '{}\n' });

    repo.status = ' M src/consumidor.ts\n';
    const stop = { session_id: id, turn_id: 't1', hook_event_name: 'Stop', stop_hook_active: false };
    const blocked = one((await hook('codex', 'stop', stop)).stdout);
    expect(blocked.decision).toBe('block');
    expect(String(blocked.reason)).toContain(`session_handle "${handle}"`);
    expect(one((await hook('codex', 'stop', { ...stop, stop_hook_active: true })).stdout)).toEqual({});
    expect(one((await hook('codex', 'stop', stop)).stdout)).toEqual({});

    const subagent = one(
      (await hook('codex', 'subagent', { session_id: id, agent_id: 'a', agent_type: 'explorer', turn_id: 't1' }))
        .stdout,
    ) as { hookSpecificOutput: { additionalContext: string } };
    expect(subagent.hookSpecificOutput.additionalContext).toContain(handle);

    const end = await hook(
      'codex',
      'end',
      { session_id: id, hook_event_name: 'SessionEnd', reason: 'other' },
      {},
      await fakeBin(),
    );
    expect(end).toMatchObject({ code: 0, stdout: '' });
    expect(await readFile(join(brain, '.cabecao', 'logs', 'sync.log'), 'utf8')).toContain(
      'hook SessionEnd do Codex, motivo other',
    );
  });

  it('Gemini CLI', async () => {
    const id = 'gemini-session-1';
    const env = { GEMINI_PROJECT_DIR: project };
    const start = one(
      (
        await hook(
          'gemini',
          'start',
          { session_id: id, cwd: '/', hook_event_name: 'SessionStart', source: 'startup' },
          env,
        )
      ).stdout,
    ) as { hookSpecificOutput: { additionalContext: string } };
    // a pasta do projeto vem do ambiente, não do cwd da entrada
    expect(start.hookSpecificOutput.additionalContext).toContain('Escopo: project:atlas');
    const prompt = await hook(
      'gemini',
      'prompt',
      {
        session_id: id,
        cwd: project,
        hook_event_name: 'BeforeAgent',
        prompt: 'o que o rabbitmq faz nas filas do atlas?',
      },
      env,
    );
    expect(Object.keys(one(prompt.stdout))).toEqual(['hookSpecificOutput']);
    repo.status = '?? novo.ts\n';
    const after = {
      session_id: id,
      hook_event_name: 'AfterAgent',
      prompt: 'x',
      prompt_response: 'y',
      stop_hook_active: false,
    };
    const denied = one((await hook('gemini', 'stop', after, env)).stdout);
    expect(denied.decision).toBe('deny');
    expect(String(denied.reason)).toContain('Cabeção, ponto de controle');
    expect(one((await hook('gemini', 'stop', { ...after, stop_hook_active: true }, env)).stdout)).toEqual({});
    expect(one((await hook('gemini', 'stop', after, env)).stdout)).toEqual({});
    // sem evento de ação nem de subagente
    expect((await hook('gemini', 'tool', { session_id: id })).stdout).toBe('{}\n');
    expect((await hook('gemini', 'subagent', { session_id: id })).stdout).toBe('{}\n');
  });

  it('Cursor', async () => {
    const id = 'conv-cursor-1';
    const base = { conversation_id: id, generation_id: 'g1', workspace_roots: [project] };
    const start = one(
      (
        await hook('cursor', 'start', {
          ...base,
          session_id: 's',
          hook_event_name: 'sessionStart',
          composer_mode: 'agent',
        })
      ).stdout,
    );
    expect(Object.keys(start)).toEqual(['additional_context']);
    expect(String(start.additional_context)).toContain('Escopo: project:atlas');
    const handle = handleOf(String(start.additional_context));
    repo.status = ' M src/x.ts\n';
    const stop = { ...base, hook_event_name: 'stop', status: 'completed', loop_count: 0 };
    const followup = one((await hook('cursor', 'stop', stop)).stdout);
    expect(Object.keys(followup)).toEqual(['followup_message']);
    expect(String(followup.followup_message)).toContain(handle);
    // a continuação que o hook pediu (loop_count 1) e um pedido interrompido nunca cobram
    expect(one((await hook('cursor', 'stop', { ...stop, loop_count: 1 })).stdout)).toEqual({});
    repo.status = ' M src/y.ts\n';
    expect(one((await hook('cursor', 'stop', { ...stop, status: 'aborted' })).stdout)).toEqual({});
    const end = await hook(
      'cursor',
      'end',
      { ...base, session_id: 's', hook_event_name: 'sessionEnd', reason: 'completed' },
      {},
      await fakeBin(),
    );
    expect(end).toMatchObject({ code: 0, stdout: '{}\n' });
    expect(await readFile(join(brain, '.cabecao', 'logs', 'sync.log'), 'utf8')).toContain(
      'hook sessionEnd do Cursor, motivo completed',
    );
  });

  it('qualquer problema: código 0 e a saída vazia do cliente', async () => {
    for (const client of ['codex', 'gemini', 'cursor']) {
      const result = await m.cabecao(['hook', 'stop', '--client', client], { readStdin: async () => '{quebrado' });
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('{}\n');
    }
  });
});
