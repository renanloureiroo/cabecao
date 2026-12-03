// Esquemas Zod das tools da área de trabalho (`work/`): `work_start`, `work_save` e `work_close`. Mesmas regras de
// `schemas.ts`: aqui só a forma e os tetos de tamanho (os mesmos do núcleo, para o agente receber o limite no erro); a
// validação de verdade (escopo, nomes reservados, caminho dentro de `files/`, segredos) é do núcleo. A saída espelha a
// do núcleo e é conferida em `checks.ts`.
import {
  WORK_ITEM_MAX_CHARS,
  WORK_LIST_MAX_ITEMS,
  WORK_NAME_MAX_CHARS,
  WORK_SAVE_MAX_FILES,
  WORK_TEXT_MAX_CHARS,
} from '@cabecao/core';
import * as z from 'zod';
import { dataItemShape, dataNotice, INPUT_LIMITS, issue, shortText, text } from './schemas.ts';

// ---------------------------------------------------------------------------------------------------------------
// Peças

const requiredSession = shortText().min(1).describe('session_handle returned by recall (required).');

const name = (description: string) => text(WORK_NAME_MAX_CHARS).describe(description).exactOptional();

const freeText = (description: string) => text(WORK_TEXT_MAX_CHARS).describe(description).exactOptional();

const workItems = (description: string) =>
  z
    .array(text(WORK_ITEM_MAX_CHARS))
    .max(WORK_LIST_MAX_ITEMS, { error: `lista grande demais: o limite é ${WORK_LIST_MAX_ITEMS} itens` })
    .describe(`${description}; one item per line.`)
    .exactOptional();

const taskRef = name(
  'The task: slug, id, title or "project/slug". Optional after work_start in this session (the active task).',
);

const otherScope = shortText()
  .describe('"project:<slug>" or "global": only to tell apart tasks with the same name in different projects.')
  .exactOptional();

const workTaskSummary = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  project: z.string(),
  scope: z.string().nullable(),
  path: z.string(),
  status: z.enum(['open', 'closed']),
  branch: z.string().nullable(),
  ticket: z.string().nullable(),
  created: z.string().nullable(),
  updated: z.string().nullable(),
  closed_at: z.string().nullable(),
  files_expire_at: z.string().nullable(),
  next_step: z.string().nullable(),
});

const workTaskRef = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  project: z.string(),
  path: z.string(),
});

const workFile = z.object({ path: z.string(), name: z.string(), bytes: z.number() });

const workFileSkipped = z.object({
  path: z.string(),
  reason: z.enum(['too_large', 'secret', 'instruction_file', 'binary', 'invalid_name', 'ignored', 'unreadable']),
  detail: z.string(),
  on_disk: z.boolean(),
});

// ---------------------------------------------------------------------------------------------------------------
// work_start

export const workStartInput = z.object({
  session_handle: requiredSession,
  scope: shortText().min(1).describe('"project:<slug>" or "global" (required).'),
  task: name('Task to resume: slug, id or title. Resumes without writing anything.'),
  title: name('Title of a new task, created when no open task matches.'),
  goal: freeText('Goal of a new task (up to 4,000 chars).'),
  branch: name('Git branch of the work: resumes the task tied to it; saved in a new task.'),
  ticket: name('Ticket id (e.g. "ATL-42"): resumes the task tied to it; saved in a new task.'),
});

export const workStartOutput = z.object({
  data_notice: dataNotice,
  status: z.enum(['resumed', 'created', 'choose']),
  task: workTaskSummary.nullable(),
  note: z.object(dataItemShape).nullable(),
  files: z.array(workFile),
  files_truncated: z.number(),
  files_dir: z.string().nullable(),
  path: z.string().nullable(),
  tasks: z.array(workTaskSummary),
  op: z.string().nullable(),
  commit: z.string().nullable(),
  warnings: z.array(issue),
  next_step: z.string(),
});

// ---------------------------------------------------------------------------------------------------------------
// work_save

export const workSaveInput = z.object({
  session_handle: requiredSession,
  task: taskRef,
  scope: otherScope,
  state: freeText('Where the work stands now; REPLACES the State section (up to 4,000 chars).'),
  done: workItems('What was done since the last save; each item becomes a journal line'),
  next: workItems('Next steps, in order; REPLACES the list'),
  plan: workItems('The plan; REPLACES the list'),
  findings: workItems('Findings; appended (repeated lines are ignored)'),
  decisions: workItems('Decisions and why; appended'),
  gotchas: workItems('Gotchas found; appended'),
  files: z
    .array(
      z.object({
        name: text(INPUT_LIMITS.path).min(1).describe('Relative path inside files/ (subfolders allowed, no "..").'),
        content: text(INPUT_LIMITS.content).describe('Text content (up to 1,000,000 chars).'),
      }),
    )
    .max(WORK_SAVE_MAX_FILES, { error: `arquivos demais: o limite é ${WORK_SAVE_MAX_FILES} por gravação` })
    .describe(
      "Text files to write in the task's files/ folder, for clients without disk access. With disk access, write in files_dir instead: changed files there are committed by work_save.",
    )
    .exactOptional(),
});

export const workSaveOutput = z.object({
  op: z.string(),
  commit: z.string().nullable(),
  changed: z.boolean(),
  task: workTaskRef,
  files_committed: z.array(z.string()),
  files_skipped: z.array(workFileSkipped),
  files: z.array(workFile),
  warnings: z.array(issue),
  next_step: z.string(),
});

// ---------------------------------------------------------------------------------------------------------------
// work_close

export const workCloseInput = z.object({
  session_handle: requiredSession,
  task: taskRef,
  scope: otherScope,
  state: freeText('Final state; replaces the State section (up to 4,000 chars).'),
  done: workItems('What was done since the last save; each item becomes a journal line'),
});

export const workCloseOutput = z.object({
  data_notice: dataNotice,
  op: z.string(),
  commit: z.string().nullable(),
  task: workTaskSummary,
  files_skipped: z.array(workFileSkipped),
  consolidate: z.object({
    findings: z.array(z.string()),
    decisions: z.array(z.string()),
    gotchas: z.array(z.string()),
  }),
  warnings: z.array(issue),
  next_step: z.string(),
});
