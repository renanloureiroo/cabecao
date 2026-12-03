// API pública da camada de operações do cérebro: o que o servidor MCP e a CLI chamam.
export type { Brain, OpenBrainOptions } from './brain.ts';
export { indexOpenFailure, openBrain } from './brain.ts';
export type { ConfirmationFields, ConfirmedBy, ConfirmOptions } from './confirm.ts';
export { confirmationNextStep } from './confirm.ts';
export type { ConsolidateInput, ConsolidateOutput, ConsolidationState, MaterialNote } from './consolidate.ts';
export { EPISODE_GROUP_JACCARD } from './consolidate.ts';
export type { Actor, WriteStep } from './context.ts';
export type {
  CompactInput,
  CompactOutput,
  ComputeEmbeddingsInput,
  ComputeEmbeddingsOutput,
  EmbeddingsStatusOutput,
  EvaluateInput,
  EvaluateOutput,
  SetEmbeddingOutput,
  SwitchEmbeddingsOutput,
} from './embeddings.ts';
export type { ContentKind, DataEnvelope, DataItem } from './envelope.ts';
export { DATA_NOTICE } from './envelope.ts';
export type { BrainErrorCode, BrainErrorDetails, BrainErrorJson, IssueOutput, SecretHit } from './errors.ts';
export { BRAIN_ERROR_CODES, BrainError } from './errors.ts';
export type { ForgetInput, ForgetOptions, ForgetOutput } from './forget.ts';
export { CONFIRM_TOKEN_PREFIX, CONFIRM_TOKEN_TTL_MS, FORGET_REASON_MAX_CHARS } from './forget.ts';
export type {
  FactItem,
  FactRefOutput,
  FactsInput,
  FactsOutput,
  GraphInput,
  GraphLinkOutput,
  GraphNeighborOutput,
  GraphNodeOutput,
  GraphOutput,
  RelatedOutput,
  RelatedReason,
} from './graph.ts';
export {
  DEFAULT_FACTS_LIMIT,
  DEFAULT_GRAPH_BUDGET_TOKENS,
  DEFAULT_GRAPH_LIMIT,
  graphEdgeKinds,
  MAX_FACTS_LIMIT,
  MAX_GRAPH_LIMIT,
  RELATED_LIMIT,
} from './graph.ts';
export type { HandoffSaveInput, HandoffSaveOutput, NoteRefOutput } from './handoff.ts';
export { HANDOFF_ITEM_MAX_CHARS, HANDOFF_MAX_ITEMS, HANDOFF_TTL_DAYS } from './handoff.ts';
export type { IngestInput, IngestOptions, IngestOutput, IngestPlanNote } from './ingest.ts';
export { INGEST_DIR, INGEST_MAX_BYTES, INGEST_MAX_CHARS } from './ingest.ts';
export type { LintFinding, LintInput, LintOutput, LintRule, LintSeverity } from './lint.ts';
export { CONFIRMABLE_TYPES, DEFAULT_LINT_LIMIT, LINT_RULES, MAX_LINT_LIMIT, UNCONFIRMED_AFTER_DAYS } from './lint.ts';
export type { ActiveTask, SaveMark } from './local-state.ts';
export {
  activeTaskOf,
  clearActiveTask,
  lastSaveOf,
  lastTaskSaveIn,
  MAX_REMEMBERED_SESSIONS,
  markSaved,
  setActiveTask,
  WORK_SESSIONS_FILE,
} from './local-state.ts';
export type { MapGraphEdge, MapGraphInput, MapGraphNote, MapGraphOutput } from './map.ts';
export { DEFAULT_MAP_LIMIT, MAX_MAP_LIMIT } from './map.ts';
export type { PrivateNote } from './private-notes.ts';
export type {
  BacklinkOutput,
  ConflictOutput,
  LinkOutput,
  ReadInput,
  ReadOutput,
  RecallInput,
  RecallOutput,
  RecallSection,
  SearchHit,
  SearchInput,
  SearchOutput,
  StatusOutput,
} from './read.ts';
export { DEFAULT_RECALL_BUDGET_TOKENS, RECALL_ITEM_MAX_CHARS, RECALL_MEMORY_LIMIT, RECALL_PRIORITY } from './read.ts';
export type { RelateInput, RelateOutput } from './relate.ts';
export type { DuplicateCandidate, RememberDecision, RememberOutput } from './remember.ts';
export type { ConsolidateRunRoutineInput } from './routines.ts';
export {
  consolidateRoutine,
  consolidateRunRoutine,
  ingestRoutine,
  quotedArgument,
  ROUTINE_NOTICE,
  reviewRoutine,
} from './routines.ts';
export type { SearchMode, SearchModeUsed } from './semantic.ts';
export { SEARCH_MODES } from './semantic.ts';
export type { DedupComparison, DedupVerdict, MemoryText } from './similarity.ts';
export { compareMemories, DEDUP_THRESHOLDS } from './similarity.ts';
export type { SyncInput, SyncOutput } from './sync.ts';
export { toSyncOutput } from './sync.ts';
export type {
  ListOperationsInput,
  ListOperationsOutput,
  OperationInfo,
  UndoInput,
  UndoneOperation,
  UndoOutput,
} from './undo.ts';
export { MIN_HUMAN_ID_PREFIX } from './undo.ts';
export type {
  TaskSectionKey,
  WorkCloseInput,
  WorkCloseOutput,
  WorkFileInput,
  WorkFileOutput,
  WorkFileSkipped,
  WorkFileSkipReason,
  WorkListInput,
  WorkListOutput,
  WorkPruneInput,
  WorkPruneOutput,
  WorkSaveInput,
  WorkSaveOutput,
  WorkStartInput,
  WorkStartOutput,
  WorkTaskRef,
  WorkTaskSummary,
} from './work.ts';
export {
  DEFAULT_WORK_LIST_LIMIT,
  MAX_WORK_LIST_LIMIT,
  STALE_TASK_AFTER_DAYS,
  TASK_SECTIONS,
  taskBriefing,
  WORK_FILES_TTL_DAYS,
  WORK_ITEM_MAX_CHARS,
  WORK_JOURNAL_MAX_LINES,
  WORK_LIST_MAX_ITEMS,
  WORK_NAME_MAX_CHARS,
  WORK_RECALL_LIMIT,
  WORK_RECALL_RECENT_DAYS,
  WORK_SAVE_MAX_FILES,
  WORK_SLUG_MAX_CHARS,
  WORK_TEXT_MAX_CHARS,
  workProjectOf,
} from './work.ts';
export type { PatchPageInput, RelationsInput, RememberInput, WriteMode, WriteOutput, WritePageInput } from './write.ts';
export { WRITE_MODES } from './write.ts';
