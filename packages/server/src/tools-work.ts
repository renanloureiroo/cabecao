// As tools da área de trabalho (`work/<projeto>/<tarefa>/`): `work_start`, `work_save` e `work_close`. Cascas finas
// sobre o núcleo, como as de `tools.ts`: a forma da entrada é conferida pelo Zod; as regras (escopo, nomes reservados,
// tarefa ativa da sessão, guarda dos arquivos de `files/`, commit e `undo`) são do núcleo. `work_list` e `work_prune`
// não viram tool: o `work_start` sem `task` nem `title` já é a lista, e a limpeza dos arquivos vencidos é do
// `cabecao sync` (e do `cabecao work prune`).
import type { McpServer } from '@modelcontextprotocol/server';
import {
  workCloseInput,
  workCloseOutput,
  workSaveInput,
  workSaveOutput,
  workStartInput,
  workStartOutput,
} from './schemas-work.ts';
import type { ToolRunner } from './tools-graph.ts';

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

/** `work_start`, `work_save` e `work_close`, registradas logo depois de `handoff_save`. */
export function registerWorkTools(server: McpServer, run: ToolRunner): void {
  server.registerTool(
    'work_start',
    {
      title: 'Start or resume task',
      description:
        "Open or resume a task in the work area (work/<project>/<task>/), for work that goes on beyond this answer. Resumes the open task matching task (slug, id or title), else ticket, else branch, writing nothing; creates one with title (one commit); with neither, returns status choose and the open tasks of the scope. Returns the whole task note and files_dir, the folder for the task's temporary files (they go to git). Needs the session_handle from recall.",
      inputSchema: workStartInput,
      outputSchema: workStartOutput,
      annotations: WRITE,
    },
    (args, ctx) => run(ctx, async (brain) => (await brain()).workStart(args)),
  );

  server.registerTool(
    'work_save',
    {
      title: 'Save task progress',
      description:
        'Checkpoint of the task, in one commit: state replaces where the work stands; next and plan replace their lists; done adds journal lines; findings, decisions and gotchas are appended. Files changed in files_dir (or sent in files) go in the same commit; a file over 5 MiB, with a possible secret or named like an AI-client instruction file stays out, only on this machine (files_skipped). Nothing changed: no commit. task is optional after work_start in this session.',
      inputSchema: workSaveInput,
      outputSchema: workSaveOutput,
      annotations: WRITE,
    },
    (args, ctx) => run(ctx, async (brain) => (await brain()).workSave(args)),
  );

  server.registerTool(
    'work_close',
    {
      title: 'Close task',
      description:
        'Finish the task in one commit: applies the final state and done, marks it closed and moves its folder to work/_archive/ (out of recall and search; undo restores). Its files leave the tree 30 days later. Returns consolidate (findings, decisions, gotchas): save what is durable with remember.',
      inputSchema: workCloseInput,
      outputSchema: workCloseOutput,
      // arquiva, como o `forget`: nada se perde (git e undo), mas a tarefa sai do que o agente enxerga
      annotations: { ...WRITE, destructiveHint: true },
    },
    (args, ctx) => run(ctx, async (brain) => (await brain()).workClose(args)),
  );
}
