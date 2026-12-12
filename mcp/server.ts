#!/usr/bin/env node
// P6 Clone MCP server: a headless Primavera P6 for AI agents, shared by many agents without dead stops.
// Projects stay open in memory between calls, every change is undoable (per caller), nothing reaches disk until
// `save`, and every failure comes back with a code and a next step. Same engine as the desktop app and the CLI.
//   stdio (one agent):  node mcp/server.ts            (or the bundled dist-cli/p6clone-mcp.cjs)
//   HTTP (many agents): node mcp/server.ts --http --root <storage dir> [--port 8765] [--host 127.0.0.1] [--token T]
//   Either: [--automation-read-root DIR] [--automation-write-root DIR] fence reads and writes like the craft forks.
//   On stdin EOF, SIGTERM or SIGINT every project with unsaved changes is saved as <name>.recovered-<stamp>.xer in the
//   write root (else the storage root, else the project's folder) before the process exits.
//   Environment: P6CLONE_ROOT, P6CLONE_TOKEN, P6CLONE_PORT, P6CLONE_MAX_HANDLES, P6CLONE_MEM_BUDGET_MB,
//   P6CLONE_IDLE_MINUTES. Run Node with --max-old-space-size above the memory budget for very large files.
import { minOf } from '../core/arrays.ts';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isMainThread, workerData } from 'node:worker_threads';
import { p6Refusals } from '../core/project/integrity.ts';
import { ensureCwd, safeCwd } from '../core/cwd.ts';
import { RUN_HERE, answerReasoner, computeWorkers, leveledRunSlots, leveledTurn, offload, reasonerState, startComputeWorker } from './compute.ts';
import { envNumber } from '../core/env.ts';
import { basename, dirname, join } from 'node:path';
import { cpus, tmpdir } from 'node:os';
import { detectFormat, exportFile, importChecks, readRaw, type Format } from '../renderer/io.ts';
import { NEW_XER_NOTE, NEW_XER_VERSION, writeXer, writeXerTo } from '../core/xer/write.ts';
import { detectEncoding, type TextEncodingName } from '../core/encoding.ts';
import { repairKeys } from '../core/xer/repair.ts';
import { REFUSED_ACTUALS, repairToValid, unidentified } from '../core/xer/repair-valid.ts';
import { lostKinds, p6Name, PROGRESS_FIELDS, STATUS_WORDS } from '../core/p6words.ts';
import { cutAnswer, fitPage, pagedCut, truncationNote } from './answerCap.ts';
import { evenly } from '../core/notes.ts';
import { argumentNotUsed, cancelledAfter, cap, dataDateWritten, leveledDatesNote, offBaselineNotes, scheduleRemovesLeveling, splitRefusal, datesNotCurrent, datesNotStored, isDuplicateRowNote, droppedOnSave, listCut, stillWorking, namesText, notRepaired, openedRepaired, plural, withoutAdvice } from '../core/notes.ts';
import { MAX_LEN, validateXer } from '../core/xer/validate.ts';
import { keptDatesText, mspDateChanges, mspUntouched } from '../core/msp/keep.ts';
import { mspLossNote } from '../core/msp/shared.ts';
import { p6xmlLossNotes, p6xmlLosses, writeP6Xml, writeP6XmlTo } from '../core/xml/p6xml.ts';
import { MspSaveRefused, writeMspdiTo } from '../core/msp/mspdi.ts';
import { MC_BARS, monteCarloCounts, readPeak, runActivities, workNeed } from './workset.ts';
import { readXerFile } from '../core/xer/parseFile.ts';
import type { ParseMeta } from '../core/xer/parse.ts';
import { syncAssignmentDates } from '../core/resource/assign.ts';
import { updateProgress } from '../core/progress/update.ts';
import { transferProgress, PARTS, type MatchBy, type TransferSpec } from '../core/progress/transfer.ts';
import { importIntoDb, REMOVABLE, type ImportPlan, type ProjectAction } from '../core/xer/import.ts';
import { levelResources, PRIORITY_NAMES, type LevelOptions, type LevelResult } from '../core/level/level.ts';
import { applyOps, expandSelects, OP_GUIDE } from '../core/project/ops.ts';
import { makeCtx } from '../core/project/ctx.ts';
import { ROWS, TOOLS as LOOKUPS, runTool, WHOLE } from '../core/query/tools.ts';
import { listTables, projectFilter, readTable } from '../core/query/rawtable.ts';
import { astaTaskIds, mppToMspdi, MppReaderMissing, type MpxjKind } from '../core/msp/mpp.ts';
import { markAsta, ppReadNote } from '../core/msp/asta.ts';
import { StuckError, watchReport } from '../core/bim/liveness.ts';
import { parseMspdi } from '../core/msp/mspdi.ts';
import { activityTable, linkTable, TABLE_GUIDE } from '../core/query/table.ts';
import { compareComputed, evaluate } from '../core/query/evaluate.ts';
import { parseScheduleOptions, SCHEDULE_OPTIONS_GUIDE } from '../core/schedule/options.ts';
import { reviewSchedule } from '../core/query/review.ts';
import { ANALYSIS_TOOLS, runAnalysis } from './analysis.ts';
import { buildAgentTools, SPECS, type ToolDef } from './agentTools.ts';
import { FORENSIC_TOOLS, forensicFiles, forensicNames, runForensics } from './forensics.ts';
import { compareModel, discardKeptMeshing, FOURD_FILES, FOURD_NAMES, FOURD_TOOLS, load4dSidecar, runFourD, save4dSidecar } from './fourd.ts';
import { LENGTH_UNITS } from '../core/bim/parse.ts';
import { LOB_FILES, LOB_NAMES, LOB_TOOLS, lobSidecars, lobSidecarText, readLobSidecar, runLob, scheduleWithLob } from './lob.ts';
import { lobGuard } from '../core/lob/view.ts';
import { loadLobModels } from '../core/lob/store.ts';
import { describeChanges, type FieldChange } from '../core/project/changes.ts';
import { storedDatesState } from '../core/schedule/stored-dates.ts';
import { isShortLoopNote, loopStopsDates, reportNotInBaseline, reportWithoutBaseline, tidyNotes } from '../core/notes.ts';
import { differentDatesNote, duplicateRowNotes, scheduleLogReport, scheduleNotes } from '../core/analysis/scheduleLog.ts';
import { baselineOf, dataDateGaps, dataDateUsedNotes, noBaselineReason } from '../core/analysis/common.ts';
import { assignedBaselineId } from '../core/cost/rollup.ts';
import { reasonerModelPath, reasonerStatus } from '../core/analysis/hrmRuntime.ts';
import { record, rollback, rollbackRunning } from '../core/journal.ts';
import { parseP6Date, formatP6Date } from '../core/dates.ts';
import { findingCount, worst, type Finding } from '../core/findings.ts';
import { addField, type Db, type Row } from '../core/db.ts';
import { findUnicodeFont } from '../renderer/print/system-font.ts';
import { compareSchedules, progressIntegrity, type ProgressIntegrity } from '../core/diff.ts';
import { printPages, printableColumns } from '../renderer/print/schedule.ts';
import { pagesToHtml, pagesToPdfParts } from '../renderer/print/output.ts';
import { PAPERS, PRINT_GUIDE } from '../renderer/print/layout.ts';
import { FILTERS as PRINT_FILTERS, userFilters } from '../renderer/views/activityRows.ts';
import { COLUMN_BY_ID } from '../renderer/model.ts';
import { readXlsx, writeXlsx } from '../core/excel/xlsx.ts';
import { applyImport, exportSheets, planImport, SHEET_TITLES, SHEETS, templateColumns } from '../core/excel/p6sheets.ts';
import { listReports, parseSpec, runReport, runSpec } from '../renderer/reports/engine.ts';
import { reportHtml, reportPages, reportText, reportXlsx } from '../renderer/reports/output.ts';
import { nowStamp } from '../core/report/reports.ts';
import { defaultEstimates, runMonteCarlo, type MonteCarloOptions, type Sampler } from '../core/risk/montecarlo.ts';
import { claimHere, keptPlace, IterationFile, keepWords, type Claim } from './keptRuns.ts';
import { baseCurrency, namesCurrency, withCurrency } from '../core/currency.ts';
import { RESULT_FILES_DOC, DEFAULT_FOLDER, defaultResultFolder, exportAfterChange, exportDoc, exportFolder, exportName, exportNameProp, exportOf, exportProp, exportResult, noteCuts, RESULT_FILE_TOOLS, LIST_KEYS } from './export.ts';
import { LISTED } from '../core/analysis/common.ts';
import { criticalityNote, sensitivityNote } from './mcNotes.ts';
import { dayHours } from '../core/project/units.ts';
import {
  MEASURE_FILE_BYTES, UNDO_DEPTH, heapNow, releaseIfGrown, retainedBytes, ToolError, asRefusal, fail, config, setRoot, setRoots, writeBase, unsavedEvicted, isDirty, pathArg, countArg, numArg, createSession, estimateBytes, getSession, closeSession, forgetEvicted, requireOwner,
  exclusive, change, changeAsync, followJob, dropLast, regrow, undo, redo, startJob, jobView, getJob, noteSilence, askWake, sweepIdle, sweepJobs, status, sessions, adoptRecovery, checkpointAll, scheduleCheckpoint, evictedList, recoveryStatus, reserveMemory, freeMemory, readCause, type Session,
} from './runtime.ts';

const VERSION = '2.0.0';
const prefsOf = (s: Session) => ({ hoursPerDay: s.hpd, dateFormat: 'dd-MMM-yy' as const, showTime: false, durationDecimals: 0, calendarDays: true });

// ---------------------------------------------------------------- tool list
/** The default result folder each session was given (session handle, tool, project argument -> folder), and which session holds each folder. A session's folder is decided at its
 *  first default write and never changes while it lives; closing the session frees its folders. */
const sessionFolders = new Map<string, string>(), folderHolders = new Map<string, string>();
const releaseFolders = (handle: string) => { for (const [k, f] of sessionFolders) if (k.startsWith(`${handle}\u0000`)) { sessionFolders.delete(k); if (folderHolders.get(f) === handle) folderHolders.delete(f); } };
const handleProp = { handle: { type: 'string', description: 'The handle returned by open_file or new_project' } };
const common = { caller: { type: 'string', description: 'Who is calling (set by the bridge); undo and redo act on your own changes' }, async: { type: 'boolean', description: 'Run as a job and return a job_id at once (job_status gives the result)' } };
const ownerProp = { owner_key: { type: 'string', description: 'The owner key returned when the project was opened' } };
const withHandle = (schema: Record<string, unknown>, owner = false) => ({ ...schema, properties: { ...handleProp, ...(owner ? ownerProp : {}), ...((schema.properties as object) ?? {}), ...common }, required: ['handle', ...(((schema.required as string[]) ?? []))] });
const ro = { readOnlyHint: true, openWorldHint: false };
const edit = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const ERRORS_DOC = ' Errors come back as {error: {code, reason, next_step, retry_after_ms?}} (also message, hint, retry_after in seconds): follow next_step (e.g. busy -> retry, unknown_handle -> open_file again). Answers of tools that can change a project carry unsaved_changes.';

/** find_activities' filters, which activity_table takes (item 29.4). */
/** find_activities' filters as activity_table takes them. */
const FIND_PROPS: Record<string, unknown> = Object.fromEntries(Object.entries(((LOOKUPS.find((t) => t.name === 'find_activities')!.parameters as { properties: Record<string, unknown> }).properties)).filter(([k]) => !['limit', 'offset', 'project'].includes(k)));
const FILTERS = ['text', 'status', 'critical', 'wbs', 'resource', 'starts_after', 'starts_before', 'finishes_after', 'finishes_before', 'max_total_float_days', 'min_total_float_days', 'milestones_only', 'activity_code', 'sort'];
/** Every implementation the engine has (the desktop app's panels call these by name: callEngineTool). An agent is given the tools of
 *  agentTools.ts (AGENT below): one tool per job, each running these. */
export const ENGINE_TOOLS = [
  { name: 'open_file', annotations: edit, description: 'Open an XER, P6 XML, Microsoft Project XML, MPX or Microsoft Project .mpp file (read without Microsoft Project, through MPXJ), or an Asta Powerproject .pp (read without Asta, through MPXJ; the clone does not write .pp: save as P6 XML, which Asta imports) and get a handle (for editing) and an owner_key (for save, close and undoing others\' changes). Returns P6 import diagnostics and a project summary. A file P6 would reject is refused (error p6_would_reject, with the fatal findings) unless lenient: true, which opens it anyway when its data could be read (the answer to the refusal says what P6 refuses, by kind and count, and how to carry on; the lenient answer says in file_as_given that the original is one P6 would refuse, and the user is to be told) and repairs what it safely can (a misspelled key column with unique ids is renamed; empty, missing or repeated ids nothing points at get fresh ones): diagnostics.repaired lists each repair, the notes say what was left and what to do about it, and still_rejected says whether a save would still be refused by P6. Nothing is written until save. Large files can take a while: pass async: true to get a job_id.' + ERRORS_DOC, inputSchema: { type: 'object', properties: { path: { type: 'string' }, hours_per_day: { type: 'number' }, lenient: { type: 'boolean', description: 'open a file P6 would reject, to repair it' }, encoding: { type: 'string', description: 'XER/MPX text encoding (default: recognised automatically): windows-1252, windows-1256 (Arabic), windows-1251, windows-1253, windows-1255, windows-1250, windows-1254, gbk, big5, shift_jis, utf-8' }, ...common }, required: ['path'] } },
  { name: 'new_project', annotations: edit, description: 'Start a new, empty project in memory (WBS root, a default calendar "Standard 5 Day Workweek", Mon–Fri 8 h, which new activities take as P6 gives a new project its default calendar (add_calendar, update_calendar and set_project calendar change it), P6 schedule options, the base currency given); returns handle and owner_key.', inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Project ID' }, name: { type: 'string' }, start: { type: 'string', description: 'Planned start YYYY-MM-DD' }, must_finish_by: { type: 'string', description: 'Must finish by (YYYY-MM-DD): late dates and float are measured to it' }, hours_per_day: { type: 'number' }, currency: { description: 'The base currency every cost is kept in (P6 asks for it when its database is set up): an ISO 4217 code ("EUR", "GBP", "SAR" …), or {code, [name], [symbol], [decimal_places], [decimal_symbol], [group_symbol]}. Changed later with edit set_currency.' }, ...common }, required: ['id', 'start', 'currency'] } },
  { name: 'server_status', annotations: ro, description: 'Memory use and budget, limits, open projects (busy, idle, unsaved), projects moved out, running jobs, and reasoner: whether the schedule reasoner (optimize_schedule\u2019s trained model) loaded, its model and runtime, or why not (checked in the background: the first call after the server starts may say checking: true, loaded: null).', inputSchema: { type: 'object', properties: {} } },
  { name: 'job_status', annotations: ro, description: 'Result of a job started with async: true (or one that outlived the call time). wait_seconds (at most 20; more is refused) waits for it to finish.', inputSchema: { type: 'object', properties: { job_id: { type: 'string' }, wait_seconds: { type: 'number' }, wake_after_s: { type: 'number', description: 'wake me (a no_progress pulse) if the job still shows no progress after this many seconds — counted from now or its next progress; the job is never stopped by it' } }, required: ['job_id'] } },
  { name: 'cancel_job', annotations: edit, description: 'Stop a running job (Monte Carlo and evaluate {scenarios} stop at their next step and return what they finished, marked partial; open_file, save and schedule stop between their phases, keeping or writing nothing; other work finishes its current step). MCP notifications/cancelled stops a running call the same way.', inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] } },
  { name: 'edit', annotations: edit, description: `Change the project with a list of operations, applied as ONE transaction: if any fails nothing changes and the error names it. Undo with undo.\n${OP_GUIDE}`, inputSchema: withHandle({ type: 'object', properties: { operations: { type: 'array', items: { type: 'object' } } }, required: ['operations'] }) },
  { name: 'activity_table', annotations: ro, description: `Every activity's computed fields as one compact table (columns, then one array per activity, in table order), paged with offset and limit (no cap on limit; default all, next_offset for the next page). Columns: ${TABLE_GUIDE}; names: true adds name and wbs (the WBS path) after id. of: assignments gives every resource assignment instead (project, activity, resource, role, budgeted / remaining / actual units, units_per_day, budgeted / remaining / actual cost), of: codes every activity code assignment (project, activity, code_type, code, description), paged the same way. Filters (the table of the activities they find, sorted by sort, default start; total is how many they found): text (in the ID or name), status, critical (on the longest path or critical; true also answers longest_path_flags_present), wbs (the WBS and everything under it), resource, starts_after / starts_before / finishes_after / finishes_before (YYYY-MM-DD), max_total_float_days / min_total_float_days, milestones_only, activity_code (\"civil\" or \"TYPE OF WORK=civil\"), sort (start, finish, total_float, duration).`, inputSchema: withHandle({ type: 'object', properties: { project: { type: 'string', description: 'Project ID (default: every project in the file)' }, offset: { type: 'number' }, limit: { type: 'number' }, names: { type: 'boolean' }, of: { type: 'string', enum: ['activities', 'assignments', 'codes'] }, ...FIND_PROPS } }) },
  { name: 'list_tables', annotations: ro, description: 'Every table the open file holds (the XER tables: PROJECT, PROJWBS, TASK, TASKPRED, CALENDAR, RSRC, ROLES, TASKRSRC, ACTVTYPE, ACTVCODE, TASKACTV, UDFTYPE, UDFVALUE, TASKMEMO, WBSMEMO, TASKPROC (steps), PROJCOST (expenses), EPS (PROJWBS of the EPS), OBS, ACCOUNT, RSRCRATE, SCHEDOPTIONS ... whatever the file has; a P6 XML object the clone has no table for as XML:<Element>; the clone’s own data as CLONE:<TABLE>: saved FILTER, REPORT, PORTFOLIO, TSLINE timesheet lines, RISKEST risk estimates), each with its columns and row count (of the project asked for, where the table has proj_id). Read any of them with read_table.', inputSchema: withHandle({ type: 'object', properties: { project: { type: 'string', description: 'Project ID, or a baseline’s (default: every project and baseline)' } } }) },
  { name: 'read_table', annotations: ro, description: 'Read any table of the open file as it is: every row, every column the file has, nothing summarised. Without table: the tables the file holds, each with its rows and columns. Answers columns, then one array per row: every row, or a part with offset and limit (no cap on limit; next_offset while more remain). Columns are the file’s own fields (XER names: dates "YYYY-MM-DD HH:MM", durations and lags in hours, as P6 writes them), then what a P6 XML file carries beyond them (xml:<Tag>) and a Microsoft Project file’s own elements (msp:<Name>: notes, baselines, custom fields, timephased data... as written); the clone’s own fields beside the file’s as clone:<field> (a project’s clone:eps_id, a baseline’s clone:baseline_of...); CALENDAR rows also give work_week (each day’s shifts) and exceptions ([{date, work}], work [] = non-work day) decoded from clndr_data. Baselines are projects: read their rows with project = the baseline’s Project ID. columns: only those columns.', inputSchema: withHandle({ type: 'object', properties: { table: { type: 'string' }, project: { type: 'string', description: 'Project ID, or a baseline’s (default: every row)' }, offset: { type: 'number' }, limit: { type: 'number', description: 'rows per page (default: every row)' }, columns: { type: 'array', items: { type: 'string' } } } }) },
  { name: 'schedule', annotations: edit, description: 'Schedule (F9) like P6: CPM with calendars, constraints, retained logic. Returns the finish date, stats (activity counts by status, finish and data date as dates), data_dates (by Project ID, when the projects\u2019 data dates differ: each is scheduled from its own), the full schedule log as data (log: errors, warnings and exceptions, each section with its activities and what it counts: loops, no predecessors, no successors, out of sequence, actuals after the data date, milestones with invalid relationships, critical activities, unsatisfied constraints and relationships, external dates, negative float; each section lists its first 25 activities, with activities_total and activities_note naming the file that holds the whole log; log: false leaves it out), notes (what the run left out or replaced: the data date it used, a calendar it replaced, the links it left out to break a loop; what P6\u2019s own schedule log says is in log, said once), and loops ([[activity IDs]] of each loop, each a set of activities that feed back into themselves; [] when none). break_loops: true schedules a network with loops by leaving out the links that close them (returned in broken_links; the links stay in the project); without it a loop fails the schedule, as in P6. options overrides the project\'s schedule options for this run only (set_schedule_options writes them): ' + SCHEDULE_OPTIONS_GUIDE + '. A project opened from Microsoft Project XML in which nothing that drives the dates changed keeps Microsoft Project\'s dates (kept_msp_dates); otherwise msp_dates_changed lists the dates the schedule replaced. data_date moves the data date of every project in the file first, or with project of that project only (the others schedule on their own data dates). level_resources: true is P6\'s "Level resources during scheduling": the resources are leveled after the calculation with the leveling settings the project stores, or with the options given as an object (those of the level_resources tool: {within_float: true, priority_by: "total_float"}); leveling holds what level_resources answers. Without it a calculation leaves no leveling in the dates.', inputSchema: withHandle({ type: 'object', properties: { data_date: { type: 'string' }, project: { type: 'string', description: 'Project ID: data_date applies to this project only' }, break_loops: { type: 'boolean' }, level_resources: { anyOf: [{ type: 'boolean' }, { type: 'object' }] }, options: { type: 'object' }, log: { type: 'boolean' } } }) },
  { name: 'update_progress', annotations: edit, description: 'Tools > Update Progress: move the data date and statuse activities from their planned dates, then reschedule. Answers data_date, finish, projects (by Project ID: started, completed, updated, data_date), and the reschedule\u2019s log and notes as schedule gives them. If scheduling fails nothing is kept.', inputSchema: withHandle({ type: 'object', properties: { data_date: { type: 'string' } }, required: ['data_date'] }) },
  { name: 'import_file', annotations: edit, description: 'File > Import into this open file, like P6\'s Import wizard: a project from a file (path: XER, P6 XML, Microsoft Project XML, MPX, .mpp or Asta Powerproject .pp) or another open project (other_handle). action: new (a new project; a Project ID already used gets -1, -2…), replace (Replace Existing Project: project\'s content becomes the file\'s; activities of the same Activity ID keep their identity, so relationships from other projects to them survive; the ones that cannot are reported), update (Update Existing Project: activities matched by Activity ID, WBS by code path, relationships by predecessor, successor and type, assignments by activity, resource and role, code and UDF values, notes, steps and expenses by their activity and name; matched objects are updated or kept per data type, new ones inserted, what the file lacks is kept unless remove_missing), add_into (Add Into Existing Project: the file\'s project becomes a WBS node of project, under wbs (a WBS code, default its top); an Activity ID already used gets -1). project: the target Project ID (replace, update, add_into). from_project: the Project ID in the file (default: its only project; new: every project in it). data (update): per data type — activities, wbs, relationships, assignments, activity_code_assignments, udf_values, notebooks, steps, expenses, issues, project_calendars, project_code_types, or a P6 table name — update (default), keep, skip (Do Not Import) or remove_missing (activities, relationships and assignments: also removes what the file lacks). dictionaries: per type — calendars, resources, roles, cost_accounts, activity_codes, udfs, obs, currencies, units, notebook_topics, expense_categories, resource_curves, project_codes, resource_codes, assignment_codes, financial_periods, resource_rates, role_rates, or a table name — keep (default: a row of the same name is used as it is), update, insert (a copy) or skip (Do Not Import: a match is used, the rest is left out with what needs it). dry_run: true answers the counts and findings without changing anything. Answers projects, counts per table {inserted, updated, kept, removed, skipped} and findings (IMPORT_ID_RENAMED, IMPORT_LINK_DROPPED, IMPORT_EPS_MATCHED, IMPORT_UNRESOLVED). One undoable change. A baseline cannot be the target.', inputSchema: withHandle({ type: 'object', properties: { path: { type: 'string' }, other_handle: { type: 'string' }, action: { type: 'string', enum: ['new', 'replace', 'update', 'add_into'] }, project: { type: 'string' }, from_project: { type: 'string' }, wbs: { type: 'string' }, data: { type: 'object' }, dictionaries: { type: 'object' }, dry_run: { type: 'boolean' } }, required: ['action'] }) },
  { name: 'transfer_progress', annotations: edit, description: 'Transfer progress from another schedule (a subcontractor\'s update: path or other_handle) onto this project\'s activities in one step, without importing their activities. match: activity_id (default), name, code (code_type: the activity code type whose value on this project\'s activities names theirs: their Activity ID, or the value of their from_code_type), udf (udf / from_udf likewise), or pairs [{from, to}] (their Activity ID -> this project\'s). One activity here may stand for several of theirs (a package summary): it takes the earliest actual start, the latest actual finish once all of them are finished, physical % weighted by their original durations, and the remaining duration until the last of them finishes (on its own calendar, from their data date); one of theirs may feed several here. Parts: dates (actual start / finish), percent (physical %), remaining (remaining duration), expected (expected finish), suspend (suspend / resume), units (actual and remaining labor and nonlabor units), assignments (matched by resource and role ID: units, dates; costs recomputed from this project\'s own rates unless costs: "copy"; add_assignments: true assigns a resource this project has but the activity lacks), expenses (by expense item name: actual and remaining cost), steps (by step name); include: {part: false} leaves a part out. data_date: "from" (theirs) or a date moves this project\'s data date. project / from_project: Project IDs (default: the only project; theirs: every project in the file). dry_run: true answers the changes without making them. Answers matched, updated, changed_fields (how many activities each field changed on), changes [{id, from, changed {field: [before, after]}}] (each field by its P6 name: Actual Start, Actual Finish, Activity Status, Physical % Complete, Remaining Duration (days) ...), unmatched_from (their activities nothing here matched), ambiguous (a name that matches more than one activity), assignments / expenses / steps {updated, added, unmatched} and notes (e.g. actual dates after the data date). Each list shows its first 25, with <list>_total and <list>_note naming the file that holds the whole answer. One undoable change; schedule afterwards to see the effect.', inputSchema: withHandle({ type: 'object', properties: { path: { type: 'string' }, other_handle: { type: 'string' }, match: { type: 'string', enum: ['activity_id', 'name', 'code', 'udf', 'pairs'] }, code_type: { type: 'string' }, from_code_type: { type: 'string' }, udf: { type: 'string' }, from_udf: { type: 'string' }, pairs: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } }, include: { type: 'object' }, costs: { type: 'string', enum: ['recompute', 'copy'] }, add_assignments: { type: 'boolean' }, data_date: { type: 'string' }, project: { type: 'string' }, from_project: { type: 'string' }, dry_run: { type: 'boolean' } } }) },
  { name: 'level_resources', annotations: edit, description: 'Tools > Level Resources, by P6\u2019s rules where its sources state them (resources with a Max Units/Time limit; a limit that changes by date is read on each day): an activity is taken once its predecessors are placed, in the order of the Leveling Priorities (then Activity ID), and is delayed whole until its resources have room on every day of it; an activity with a mandatory constraint is taken first and not delayed. The leveler decides the delays and the schedule\u2019s own calculation then dates every activity from them. An activity in progress is leveled too, as in P6: its remaining work is delayed whole, and its from / start / finish in the answer are the remaining work\u2019s. An As Late As Possible constraint is not applied in a leveling, as in P6: the activity stays where the schedule put it unless the leveling delays it. Options left out are the settings the project stores. preserve_scheduled_dates (P6\u2019s default, true): the leveled dates go to the Start and Finish (Remaining Early dates) and planned dates of the activities delayed, while Early, Late and Total Float stay as they were; false: every date and float is recalculated with the leveling in it, and a backward leveling brings late dates forward where the resources do not allow them. within_float: delay only up to the late date (it preserves the scheduled dates); only with it, min_float_days is the float to keep and over_allocation_pct the percent the limit is raised by for an activity that does not fit in its float. priority_by: one name or a list, the first deciding (activity_leveling_priority, activity_id, early_start, early_finish, late_start, late_finish, total_float, free_float, original_duration, remaining_duration, planned_start, planned_finish, project_leveling_priority; add " descending"). all_resources: true levels every resource that has a limit, false only those marked to be leveled (default: the project\u2019s Level all resources setting); resources: [resource IDs] levels just these. activity_priority: [Activity IDs, or {id, project} when an ID is in several projects] placed first, in that order, once their predecessors are placed. dry_run: true answers the leveled dates without changing the project (no undo entry). Answers delayed, moved [{id, from, start, finish, delayed_by: resource | predecessor}] (activities whose Start is later), cannot_be_leveled [{id, why}] (left where they were, over the limit), peaks [{resource, peak, limit, day, overallocated}] (unit-hours on the peak day; for a resource still over its limit, on the day it is most over), settings (those used) and report (the settings and counts as P6\u2019s log heads them); with several projects in the file each activity carries its project. Refused, nothing changed: a loop in the logic, activities with no calculated dates, saved dates that are not what the calculation gives (after an edit, or in a file as opened: schedule first, or use schedule level_resources: true), a schedule that cannot be calculated. A leveling goes on from the dates as they stand, so a second leveling keeps the delays of the first, as in P6. schedule calculates the dates again from the logic alone and so removes a leveling (schedule level_resources: true levels again after it). export: a folder (inside the write root) to write the result to as files as well (level_resources.json, level_resources-moved.csv, level_resources-cannot_be_leveled.csv, level_resources-peaks.csv; export_name keeps an experiment\u2019s files beside the others); without export no file is written.', inputSchema: withHandle({ type: 'object', properties: { export: exportProp, export_name: exportNameProp, preserve_scheduled_dates: { type: 'boolean' }, within_float: { type: 'boolean' }, min_float_days: { type: 'number' }, over_allocation_pct: { type: 'number' }, priority_by: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }, all_resources: { type: 'boolean' }, resources: { type: 'array', items: { type: 'string' } }, activity_priority: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object' }] } }, dry_run: { type: 'boolean' } } }) },
  { name: 'monte_carlo', annotations: ro, description: `Schedule risk analysis (Monte Carlo) like Primavera Risk Analysis: samples each activity's remaining duration from its three-point estimate (set with the set_estimates edit operation; default_estimates applies min/max percentages to activities without one, for this run only) and risk events from the risk register, schedules every iteration. When the run covers more than one project the milestone, criticality and sensitivity rows (and the tables of them in an export) also carry project, the Project ID of the activity, because an Activity ID can be in several. Returns finish percentiles P10-P90, mean, std dev, chance of meeting the deterministic finish, a histogram (always 20 equal date bars from the earliest to the latest simulated finish (one bar when every run finishes at the same moment): start, end, count, cum_pct) and cumulative (the S-curve: finish and cum_pct, one point for each distinct finish date, 25 of them shown spread from the first to the last, cumulative_total says how many there are), milestone percentiles, activity criticality index (each row also has milestone, deterministic_finish, mean_finish, p50_finish, p80_finish, sensitivity and min, mean and max remaining hours: the columns of the criticality table of an export), sensitivity ranking and risk-event impact (the milestones, criticality and sensitivity lists show 25 rows each, with milestones_total, criticality_total and sensitivity_total and a _note naming the file that holds all of them; criticality_note says what the 25 shown are, with critical_in_every_run and critical_in_any_run counting the activities critical in every run and in at least one run, over all of them), and the finishes in working days from the data date (working_days, with sigma marks: mean - 3 to + 3 standard deviations as days and dates). events: risk events for this run only, each {name, probability (0-1) or probability_pct, delay_days or delay_hours, activities?: [IDs]}: when it happens the delay is added to each activity named (days of its calendar), or with no activities to the project finish (a project-level delay, project calendar). sampler: a duration ratio per activity and iteration, {type: ratio_normal, mean, std, min_ratio, max_ratio} (default 1.12, 0.28, 0.3, 4) or {type: ratio_empirical, ratios: [..], weight (0-1, default 0.66), normal?: {mean, std, min_ratio, max_ratio}}: with probability weight a ratio drawn uniformly from ratios (only when there are at least 10), else from the normal (a slippage sampler; seeded), with scope all (default: instead of three-point estimates) or unestimated. re_anchor: true rescales each three-point estimate so its mean is the remaining duration. deadline (date): the chance of finishing by it. finish_bands: each P-value\u2019s 95% band from the run\u2019s own finishes (four times the iterations halve it): how far a short run can be trusted. level: true is Primavera Risk Analysis\u2019s "Resource level after each iteration": each iteration, and the deterministic run, is levelled with the project\u2019s own levelling settings (as level_resources reads them), and as P6 levels with "Preserve scheduled early and late dates" cleared, whatever the project stores: forward and backward, so the finishes, milestones, Total Float and the criticality read from it are the levelled ones, and an activity that drives the finish only by waiting for a resource counts as critical (leveled: true in the answer; with "Level resources only within activity Total Float" stored, P6 keeps the scheduled dates, and the criticality is the logic\u2019s float); without it every iteration is scheduled from the logic alone. A levelled iteration costs a whole levelling, which grows faster than the programme: measured on one core of a cloud server, about 0.05-0.2 s under 1,000 activities, 0.8 s at 2-6k, 3.8 s at 11k, 8 s at 16k, and a run takes the iterations times that; take these as the worst case (the hosted server, 2 vCPU and 8 GiB, is the smallest the platform runs on): a larger server or a PC is faster, and job_status gives the run\u2019s own time left, measured from its own iterations, which is what to tell the user once it runs. With no iterations a levelled run takes, by its activities: up to 1,000 — 2,000 iterations; 1,001-5,000 — 1,000; 5,001-10,000 — 500; over 10,000 — 300 (by those figures 5 to 25 minutes, 40 minutes at 16k; iterations_by_size says so). Before a longer levelled run say how long it will take; asked for thousands of levelled iterations on a programme of thousands of activities, say what it would cost (10,000 at 11k activities is about ten hours) and what the default gives with its bands, instead of starting it. Levelled runs go at most the CPU count less one at a time (at least one): on this server ${cpus().length} processor${cpus().length === 1 ? '' : 's'}, so ${leveledRunSlots()} at a time; another waits its turn and job_status says so. The project is not changed. Big projects: pass async: true (job_status shows the iterations done); notifications/cancelled or cancel_job stops it, and a progressToken gets notifications/progress. Each iteration is kept as it finishes, in a file in the write root (monte_carlo-<fingerprint>-s<seed>.parts/iterations.p6mc: the generator's position and everything the statistics need). A run that stops (cancelled, an iteration failed, its worker ended) answers the statistics of the iterations done, marked partial, with resume: the path of that file; to continue, call monte_carlo again with the same arguments and resume: that path, exactly as given (it is never searched for): only the remaining iterations run and the answer is the one an uninterrupted run with that seed gives (resumed_iterations says how many came from the file; redone_iterations how many kept ones did not check out, damaged as a power loss can leave a file or after a damaged one, and were run again). Without a seed the stopped run's seed is used. If the schedule, its estimates or risks, or an argument differ from the kept run, the call is refused with resume_mismatch; nothing kept is removed by a refusal. A run whose kept file another monte_carlo call in this server is still working on (a cancelled job answers before it has stopped; the same project open under two handles) is refused as run_busy, naming that job when it is one. A call without resume starts over (it replaces a kept file of the same name). A run that finishes removes its file and names its folder in parts_removed (so a copy of it elsewhere can go too).` + exportDoc('monte_carlo', ['iterations (iteration, finish, finish_days from the data date, each milestone\u2019s finish: the values the statistics come from, a resumed run\u2019s kept iterations too)', 'histogram (the same bars as the answer\u2019s chart)', 'percentiles (the engine\u2019s own P10-P90, mean, min, max, std, deterministic and the chances)', 'sigma', 'criticality (every activity)', 'sensitivity', 'milestones', 'risk_events', 'events']), inputSchema: withHandle({ type: 'object', properties: { export: exportProp, export_name: exportNameProp, iterations: { type: 'number', description: 'a whole number, default 2000 (a levelled run: by the programme\u2019s size, above), at least 10; no upper bound (memory decides, with the result files: a run that does not fit is refused up front, before any iteration, saying how many iterations fit)' }, resume: { type: 'string', description: 'the resume path a stopped monte_carlo answered (its kept iterations), to run only the iterations still missing; same arguments as that call' }, level: { type: 'boolean', description: 'true: level each iteration with the project\u2019s levelling settings, the dates not preserved (Resource level after each iteration); see the time it takes above' }, events: { type: 'array', items: { type: 'object' } }, sampler: { type: 'object' }, re_anchor: { type: 'boolean' }, deadline: { type: 'string' }, seed: { type: 'number', description: 'same seed, same result' }, risk_events: { type: 'string', enum: ['pre', 'post', 'off'], description: 'pre (default), post or off' }, project: { type: 'string' }, default_estimates: { type: 'object', description: '{min_pct: 90, max_pct: 125, dist: triangle|uniform|betapert} for activities without an estimate' }, exact: { type: 'boolean', description: 'true: the answer also carries the engine\'s own figures, not rounded, for a caller that shows them (the Risks window): `exact` {std_dev_days, prob_deterministic and prob_deadline as fractions 0-1, risk_events [{id, probability 0-1, hours, triggered_pct}], events}, and the criticality rows\' critical_pct and the sensitivity rows\' correlation unrounded. Leave out for the rounded answer.' } } }) },
  { name: 'validate', annotations: ro, description: 'P6 import diagnostics for the project as it is now (what real P6 would accept, warn about or reject), plus saved dates that P6 would change.' + exportDoc('validate', ['findings']), inputSchema: withHandle({ type: 'object', properties: { export: exportProp, export_name: exportNameProp } }) },
  { name: 'review', annotations: ro, description: 'Schedule quality review (DCMA-style checks graded pass/warn/fail): missing logic, leads, lags, relationship types, hard constraints, float, long durations, invalid dates, resources, out-of-sequence, loops, saved dates P6 would change. What each counts (open activities: not finished, no WBS summaries or LOE): loops (activities in a loop of relationships, which stops P6 calculating the schedule; none); logic (no predecessor, or no successor; start milestones without predecessors and finish milestones without successors are not counted; at most 5%); leads (relationships with a lag below 0; none); lags (above 0; at most 5%); rel_types (not finish to start; at most 10%); hard_constraints (Start On, Finish On and Mandatory; at most 5%); high_float (total float over 44 working days; at most 5%); negative_float (none); long_durations (remaining duration over 44 working days, no milestones; at most 5%); invalid_dates (forecast start before the data date on work not started, or an actual after it; none); resources (open activities with no resource, no milestones; none when the schedule carries assignments, else not judged); out_of_sequence (started while a finish-to-start predecessor has not finished; none); critical (informational); saved_dates (activities whose saved dates differ from what F9 gives; none). Each project is judged against its own data date. For the full DCMA 14-point (critical path test, CPLI, BEI, missed tasks, profiles, activity lists) use check_schedule {standard: dcma14}; for the P6 Check Schedule report use check_schedule.' + exportDoc('review', ['checks', 'activities (every activity each check found, by ID and name)', 'saved_dates']), inputSchema: withHandle({ type: 'object', properties: { export: exportProp, export_name: exportNameProp, project: { type: 'string', description: 'Project ID (default: every project in the file)' } } }) },
  ...ANALYSIS_TOOLS(withHandle),
  ...FORENSIC_TOOLS(withHandle),
  ...FOURD_TOOLS(withHandle),
  ...LOB_TOOLS(withHandle),
  // (earned_value is one of the analyses: it exports as they do)
  ...LOOKUPS.map((t) => (t.name === 'earned_value'
    ? { name: t.name, annotations: ro, description: t.description + ' The answer lists the 25 weakest activities of each kind (worst_cost_performance and worst_schedule_performance, with _total and _note); the files hold every activity.' + exportDoc('earned_value', ['totals (each project)', 'by_wbs', 'activities (every activity with cost, every figure)', 'worst_cost_performance', 'worst_schedule_performance']), inputSchema: withHandle({ ...t.parameters, properties: { ...(({ worst: _w, ...rest }) => rest)(t.parameters.properties as Record<string, unknown>), export: exportProp, export_name: exportNameProp } }) }
    : { name: t.name, annotations: ro, description: t.description, inputSchema: withHandle(t.parameters) })),
  { name: 'undo', annotations: edit, description: 'Undo your own last change on this project (edit, schedule, progress update, leveling, import). Refused only if someone else\'s later change touched the same items. any_caller: true (with owner_key) undoes the latest change whoever made it.', inputSchema: withHandle({ type: 'object', properties: { any_caller: { type: 'boolean' } } }, true) },
  { name: 'redo', annotations: edit, description: 'Re-apply your last undone change.', inputSchema: withHandle({ type: 'object', properties: {} }) },
  { name: 'save', annotations: writes, description: 'Write the project (needs owner_key): XER (P6 version 5.0-24.12; default the version it was read in; a project with none (new, or read from a non-P6 file) is stamped 7.0 so every P6 since 7 imports it (P6 refuses a file stamped newer than itself, silently). Tell the user: P6 8 and later treat a few things differently (actual dates; a finish pushed into non-work time), so after F9 in a newer P6 a few dates may move slightly), P6 XML (.xml), Microsoft Project XML (format: mspdi) or MPX (.mpx). .mpp and Asta Powerproject .pp are read, not written: Microsoft Project opens Microsoft Project XML; Asta imports P6 XML (with its baselines) and Microsoft Project XML. A Microsoft Project file holds one project: when the file has several, mspdi and mpx need project. A Microsoft Project XML (mspdi) carries the P6 custom fields (UDFs) of activities and resources, each in a free custom field of its kind on the Task or Resource (text to Text, number and integer to Number, cost to Cost, start date to Start, finish date to Finish, date to Date; an indicator or code field as Text, an integer field as Number) under its P6 name, and opening that file again gives the same fields back; the answer\'s notes name every custom field it could not carry (the format has a fixed number of slots of each kind, and no custom fields for the project, WBS, assignments, expenses or roles). MPX carries none. An XER names the currency its costs are in: a file that names no base currency (a converted file that named none) is not written as XER until one is set (edit set_currency). repair: true (after a lenient open P6 would still reject) writes a repaired copy P6 imports to a new path (never over the file opened): impossible values taken from the activity\'s own other fields (else P6\'s neutral value), only actual dates P6 refuses cleared (unreadable, before 1753, a finish before its start; never invented), actual dates P6 imports kept and listed in invalid_dates (after the data date, a finish without a start), rows that cannot be identified removed with what pointed at them; the answer lists every change (table, row, key, field, old, new, reason) and check says whether the copy, opened again, would still be rejected. XER and MPX: encoding defaults to the file\'s own (the encoding it was read in, BOM as read; a new project: the code page P6 would use). A changed project is not written when this session\'s changes left it holding what P6 would reject on import (an Activity ID used twice in a project, a Resource / Project ID used twice, a row that is its own ancestor, an activity linked to itself): the save is refused, naming them (allow_invalid: true writes it anyway). What the file already had when it was opened is never a refusal: it is saved as it was and listed in the answer (p6_would_reject). Paths are inside the storage root.', inputSchema: withHandle({ type: 'object', properties: { allow_invalid: { type: 'boolean', description: 'Write even when the changes made in this session added something P6 rejects on import (an Activity ID used twice, a parent cycle, an activity linked to itself); default false: the save is refused and names them' }, path: { type: 'string', description: 'Default: the file it was opened from (requires overwrite: true)' }, project: { type: 'string', description: 'Project ID to write (default: all projects; required for mspdi and mpx when the file holds several)' }, format: { type: 'string', description: 'xer, p6xml, mspdi or mpx (default from the extension; .xml = P6 XML)' }, version: { type: 'string' }, repair: { type: 'boolean', description: 'write a repaired copy P6 imports (a new path)' }, encoding: { type: 'string', description: 'XER/MPX text encoding; encoding defaults to the file\'s own (the one it was read in, BOM as read) while the text fits it; else, and for a new project, the code page P6 would use, e.g. windows-1256 for Arabic' }, overwrite: { type: 'boolean' } } }, true) },
  { name: 'export_pdf', annotations: writes, description: 'Print the schedule to a PDF file like P6 prints the Activities layout: every activity on as many pages as needed, the chosen columns and/or the Gantt chart, WBS bands, timescale and column titles on every page, header/footer with page numbers, legend. Path ending in .html writes the same pages as HTML. ' + PRINT_GUIDE + ' Layout options, beside settings: filter (all, critical, longest, notstarted, inprogress, completed, open, milestones, negfloat, late, constrained, started30, finished30, starting30, finishing30, nopreds, or a filter of the project\'s own as user:<id>), group_by (wbs, none), sort_by (start, finish, total_float, task_code, task_name, or a column as col:<id>, col:<id>:desc).', inputSchema: withHandle({ type: 'object', properties: { path: { type: 'string' }, settings: { type: 'object', description: 'Print settings (see description)' }, project: { type: 'string', description: 'Project ID when the file holds several (default: all)' }, filter: { type: 'string' }, group_by: { type: 'string' }, sort_by: { type: 'string' } }, required: ['path'] }) },
  { name: 'export_excel', annotations: writes, description: 'Export to an Excel workbook (.xlsx) like P6 File > Export > Spreadsheet (Oracle\'s XLSX data map): sheets TASK (activities), TASKPRED (relationships), PROJCOST (expenses), RSRC (resources), TASKRSRC (resource assignments); row 1 field names, row 2 titles ("(*)" = calculated, never imported), durations and lags in days, dates as Excel dates. sheets and columns are P6\'s Modify Template: the subject areas, and per sheet the columns (field names; the ones P6 requires are always written). Code and UDF columns: actv_code_<type id>_id, rsrc_catg_<id>_id, asgnmnt_catg_<id>_id, proj_catg_<id>_id (title: the code type), user_field_<udf id> (title: the UDF); "actv_code_*", "user_field_*"... pick every one of a kind, "*" every column of the sheet. describe: true lists every column of every sheet and writes nothing. Edit the workbook and bring it back with import_file {kind: spreadsheet}.', inputSchema: withHandle({ type: 'object', properties: { path: { type: 'string' }, project: { type: 'string', description: 'Project ID (default: all projects in the file)' }, sheets: { type: 'array', items: { type: 'string' }, description: 'Subject areas to write: TASK, TASKPRED, PROJCOST, RSRC, TASKRSRC (or their titles). Default: all' }, columns: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Per sheet, its columns, e.g. {"TASK": ["task_code", "task_name", "actv_code_*", "user_field_*"]}. A sheet left out gets its default columns' }, describe: { type: 'boolean', description: 'List the columns each sheet can carry (field, title, calc, required) and write nothing' } } }) },
  { name: 'import_excel', annotations: edit, description: 'Update the project from an Excel workbook in the save {format: xlsx} / P6 spreadsheet layout, as P6\'s spreadsheet import: activities (status, dates, durations, constraints, % complete type, calendar, activity codes, UDFs), relationships, expenses, resources (added and updated: calendar, units, role, unit of measure, contact fields, resource codes, UDFs) and resource assignments (added and updated: units, costs, actuals, dates, durations, role, cost account, curve, assignment codes, UDFs); "Y" in delete_record_flag deletes the row. Calculated columns ("(*)" titles) are ignored; a code value, calendar, role or other dictionary entry the file does not have is skipped with a warning (P6 does not import global data that does not exist). A row P6 would refuse is skipped and listed in refused (sheet, row, message); the rest is applied as one undoable change. dry_run returns the plan only.', inputSchema: withHandle({ type: 'object', properties: { path: { type: 'string' }, project: { type: 'string', description: 'Project ID to update (default: the only project)' }, dry_run: { type: 'boolean' } }, required: ['path'] }) },
  { name: 'compare', annotations: ro, description: 'Compare this project with another open project (other_handle) or a file (path), like P6\'s Claim Digger. Which side is which: the open project (handle) is always the EARLIER revision (a in the answer: only_in_a, the a column of the changes) and the other side is the LATER revision (b: only_in_b, the b column), whichever way it is named: other_handle (another open project), path (a file, read for this call only) or baseline (this project\'s own saved baseline, which is then the earlier side and the current project the later: the change is baseline to current). So a positive finish_shift_days (start_shift_days, duration_delta_days, …) means the later revision finishes later than the earlier one (a slip); negative means earlier. The answer names the two sides in compared. What is compared: projects by Project ID, WBS by code path, activities by Activity ID, relationships by predecessor, successor and type. Durations, lags and floats in days. baseline (project, bl1-bl3 or the name of any saved baseline) compares this project with its baseline stored in the file instead (computed). Activities match by Activity ID, then by a unique name (matched_by_name). mode: computed compares only what the schedule computes, per activity: duration_delta_days, remaining_delta_days, start_shift_days, finish_shift_days, total_float_delta_days (working days), became_critical / no_longer_critical, plus only_in_a / only_in_b. mode all (the default) also answers progress_integrity, the evidence-integrity check from the earlier revision to the later one, over every change (not only the 25 listed): retroactive_actuals (an actual start or actual finish the earlier revision already held that the later one changes or clears), progress_decreases (a % complete that went down, read from the two revisions\u2019 own figures for each activity\u2019s percent complete type: physical_pct, duration_pct or units_pct, a and b in percent) and status_regressions (complete to under way or not started, under way to not started; an activity counted here is not counted again as a duration or units % decrease), clean (true when all three are empty). Each of the three lists shows at most 25 rows with <list>_total beside it and, in the result file, <list>_note ("25 of N shown; all N in <file>"; the whole lists are in the files compare-retroactive_actuals.csv, compare-progress_decreases.csv, compare-status_regressions.csv). They are findings to disclose; who made the change and why is for the reviewer to ask. Not given with baseline or mode computed. MODEL: with model (a file open_model reads: IFC, Revit .rvt / .rfa, Navisworks .nwd / .nwc / .nwf, SYNCHRO .sp) the comparison is of the 3D MODEL instead of the schedule: the model attached to this project is the earlier revision (a), the file the later (b); nothing is changed, the attached model stays. Two model files with no schedule: open_model the earlier one with no handle (a project of its own), then compare there. Elements match by GlobalId; one whose GlobalId changed is re-identified by class, name, storey and shape (reidentified, with matched_guid). Each change says its kind (added, removed, modified, reidentified), the element (guid, class, name, storey, discipline, system) and what changed (geometry, placement, properties, type, material, storey, name) with the before and after in detail; geometry counts as changed only beyond tolerance_m (default 0.005: an exporter\'s noise is not a change — noise says how many elements it absorbed), and a row the match is unsure of has confidence low with its reason: a row to check, not a finding. The answer also gives models (each revision\'s schema, element count, and exported_by / exported_at from the file\'s own header), summary (added, removed, modified, reidentified, unchanged, low_confidence), by_discipline, by_storey, by_class (the classes whose count moved: a, b, delta) and quantities (the classes whose derived volume or an authored quantity moved, a against b). kind, class, storey, discipline filter the changes listed (the totals stay the whole model\'s). The answer lists the first 25 of them (changes_total says how many) and the result files hold every one, as for a schedule. A model comparison\'s files are compare_model.json (every change whatever the filters, every class and quantity) and compare_model-changes.csv, in the same folder.' + exportDoc('compare', ['changes (every change)', 'only_in_one (mode computed; empty otherwise)', 'retroactive_actuals, progress_decreases, status_regressions (mode all)']), inputSchema: withHandle({ type: 'object', properties: { export: exportProp, export_name: exportNameProp, other_handle: { type: 'string', description: 'the LATER revision (b), already open; the open project (handle) is the earlier (a)' }, path: { type: 'string', description: 'or a file holding the LATER revision (b) to compare against' }, model: { type: 'string', description: 'a MODEL file holding the later revision (b) of the model attached to this project (a): compares the models, not the schedules' }, length_unit: { type: 'string', enum: Object.keys(LENGTH_UNITS), description: 'model: the unit the file’s lengths are in, when it states none or the wrong one (as open_model’s)' }, tolerance_m: { type: 'number', description: 'model: geometry within this many metres is the same (default 0.005)' }, kind: { type: 'string', description: 'model: list only added, removed, modified or reidentified' }, class: { type: 'string', description: 'model: list only this IFC class (a prefix: IfcWall takes IfcWallStandardCase)' }, storey: { type: 'string', description: 'model: list only this storey' }, discipline: { type: 'string', description: 'model: list only this discipline' }, mode: { type: 'string', description: 'all (default) or computed' }, baseline: { type: 'string', description: 'project, bl1, bl2, bl3 or a saved baseline name: compare with that baseline in this file: the baseline is the earlier side (a), the current project the later (b)' }, project: { type: 'string' } } }) },
  { name: 'evaluate', annotations: ro, description: 'What-if without changing the project: schedules a scratch state of it (no undo entry, nothing kept) as it is and with overrides (edit operations, e.g. [{"op":"update_activity","id":"A1000","duration_days":15}]), with the same data_date (this call only) and options (as schedule takes them). Answers base_finish, finish, finish_delta_days (working days), critical (activity IDs), became_critical, no_longer_critical (each the first 25, with critical_total, became_critical_total and no_longer_critical_total when longer), and changed (per activity, each computed field that changed as [before, after]; the first 25, changed_total says how many there are); every list whole is in the file each _note names.' + exportDoc('evaluate', ['changed (every changed field of every activity)', 'critical_changes']), inputSchema: withHandle({ type: 'object', properties: { export: exportProp, export_name: exportNameProp, overrides: { type: 'array', items: { type: 'object' } }, options: { type: 'object' }, data_date: { type: 'string' }, project: { type: 'string' } } }) },
  { name: 'list_reports', annotations: ro, description: 'Reports available like P6 Tools > Reports: the standard reports by group and reports made with the edit operation create_report.', inputSchema: withHandle({ type: 'object', properties: {} }) },
  { name: 'run_report', annotations: ro, description: 'Run a report (id or name from report {action: list}, or an ad-hoc "definition" like the edit operation create_report takes). Without "path" the rows come back as data; with path it is written as PDF (.pdf), HTML (.html), CSV (.csv/.txt) or Excel (.xlsx).', inputSchema: withHandle({ type: 'object', properties: { report: { type: 'string' }, definition: { type: 'object' }, path: { type: 'string' }, settings: { type: 'object', description: 'print settings for PDF (see save {format: pdf})' }, project: { type: 'string' }, weeks: { type: 'number', description: 'lookahead weeks' }, max_rows: { type: 'number', description: 'rows a page without path (default: every row)' }, offset: { type: 'number', description: 'rows to skip: the next_offset of the previous page' } } }) },
  { name: 'create_report', annotations: edit, description: 'Save a report definition like the P6 Report Wizard (name, subject, columns, filter, group_by, sort_by, sort_desc, title, group). Kept with this open project for report {action: run} (not written into the XER). Subject areas: activities, assignments, wbs, resources, relationships (see report {action: list} for examples).', inputSchema: withHandle({ type: 'object', properties: { name: { type: 'string' }, subject: { type: 'string' }, columns: { type: 'array', items: { type: 'string' } }, filter: { type: 'string' }, group_by: { type: 'string' }, sort_by: { type: 'string' }, sort_desc: { type: 'boolean' }, title: { type: 'string' }, group: { type: 'string' } }, required: ['name', 'subject'] }) },
  { name: 'close', annotations: writes, description: 'Close the project and free its memory (needs owner_key). Refused (unsaved_changes) while it has unsaved changes: save first, or pass discard: true to drop them.', inputSchema: withHandle({ type: 'object', properties: { discard: { type: 'boolean', description: 'close even with unsaved changes (they are lost)' } } }, true) },
];

// ---------------------------------------------------------------- helpers
const allIds = (db: Db) => (db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of).map((p) => p.proj_id);
/** The summary of an opened project, and the notes of the open: the summary's own notes (a data date it has none of ...) go with the others in the one `notes` at the top of the answer. */
const inSummary = (s: Session, notes: string[], leaveOut?: (note: string) => boolean): { summary: Record<string, unknown>; notes?: string[] } => { const { notes: own, ...rest } = summary(s) as Record<string, unknown> & { notes?: string[] }; const all = tidyNotes([...notes, ...(own ?? []).filter((n) => !leaveOut?.(n))]); return { summary: rest, ...(all.length ? { notes: all } : {}) }; };
const summary = (s: Session) => runTool('project_summary', {}, s.db, makeCtx(s.db, { hoursPerDay: s.hpd }), [], s.hpd, true);
/** The findings of an answer by the list rule: the first LISTED, findings_total beside them when there are more, and the file that holds every one (`all`: every one in the answer, for an export;
 *  `note` false: an export of the call holds them and noteCuts names it). */
const cutFindings = <T extends object>(list: T[], all?: boolean, note = true, every?: T[]): { findings: T[]; findings_total?: number; findings_note?: string } => {
  // `every`: the list with the findings a folded line stands for (the validator's 5 a kind): when it is longer, the file holds it, and the note says so
  if (every && every.length > list.length && !all && note) {
    const cols = Object.keys(every[0]), shown = list.length <= LISTED ? list : list.slice(0, LISTED);
    const file = writeResultFile('findings', [cols.join(','), ...every.map((x) => cols.map((c) => `"${String((x as Record<string, unknown>)[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\r\n'), 'csv');
    return { findings: shown, findings_total: every.length, findings_note: listCut(shown.length, every.length, file ?? undefined) };
  }
  if (all || list.length <= LISTED) return { findings: all && every ? every : list };
  if (!note) return { findings: list.slice(0, LISTED), findings_total: list.length };
  const cols = Object.keys(list[0]);
  const file = writeResultFile('findings', [cols.join(','), ...list.map((x) => cols.map((c) => `"${String((x as Record<string, unknown>)[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\r\n'), 'csv');
  return { findings: list.slice(0, LISTED), findings_total: list.length, findings_note: listCut(LISTED, list.length, file ?? undefined) };
};
const brief = (f: Finding[], o: { fatalListedElsewhere?: string; all?: boolean; fileNote?: boolean } = {}) => ({ verdict: worst(f) ?? 'clean', counts: f.reduce<Record<string, number>>((a, x) => ((a[x.severity] = (a[x.severity] ?? 0) + findingCount(x)), a), {}), ...(o.fatalListedElsewhere && f.some((x) => x.severity === 'fatal') ? { fatal_listed_in: o.fatalListedElsewhere } : {}), ...(() => { const keep = (x: Finding) => !(o.fatalListedElsewhere && x.severity === 'fatal'), row = (x: Finding) => ({ severity: x.severity, code: x.code, where: [x.table, x.field, x.key].filter(Boolean).join(' '), message: x.message }); const every = f.flatMap((x) => (x.omitted != null ? x.hidden ?? [] : [x])).filter(keep); return cutFindings(f.filter(keep).map(row), o.all, !o.fileNote, f.some((x) => x.hidden?.length) ? every.map(row) : undefined); })() });
const dd = (v: unknown) => { if (v == null || v === '') return null; const t = parseP6Date(String(v)); if (t == null) fail('bad_input', `"${v}" is not a date.`, 'Use YYYY-MM-DD or YYYY-MM-DD HH:MM.'); return t; };
const projectIds = (db: Db, id: unknown) => {
  const ps = (db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of);
  if (id == null || id === '') return ps.map((p) => p.proj_id);
  const p = ps.find((x) => x.proj_short_name.toLowerCase() === String(id).toLowerCase());
  if (!p) fail('bad_input', `No project "${id}".`, `Projects in this file: ${ps.map((x) => x.proj_short_name).join(', ')}.`);
  return [p!.proj_id];
};
/** A .mpp read through MPXJ (core/msp/mpp.ts) as the Microsoft Project XML it turns it into; refused in words when this
 *  installation cannot (no MPXJ, no Java) or the file cannot be read. */
/** The other side of compare, import_file and transfer_progress: another open project (other_handle) or a file (path),
 *  read for this call only and counted in the memory budget while it is held (C14). */
async function readOther(a: Record<string, any>, what: string): Promise<{ db: Db; release: () => void; bytes: number; /** what P6 would refuse in the file read (path), as open_file says it */ asGiven?: ReturnType<typeof fileAsGiven>; /** the same, as the one note */ asGivenNote?: string }> {
  if (a.other_handle) { const o = getSession(a.other_handle); return { db: o.db, release: () => {}, bytes: o.bytes }; }
  if (!a.path) fail('bad_input', 'Give other_handle or path.', `other_handle: another open project; path: a file to ${what}.`);
  const p = pathArg(a.path), bytes = estimateBytes(fileSize(p));
  const release = reserveMemory(bytes, `Reading ${basename(p)} to ${what}`, `open the other file with open_file and pass other_handle when there is room`);
  try {
    let db: Db, findings: Finding[], format: ReturnType<typeof detectFormat>;
    const head = readHead(p);
    if ((format = detectFormat(p, head)) === 'xer') ({ db, findings } = readXerFile(p));
    else { const b = readBytes(p); format = detectFormat(p, b); ({ db, findings } = format === 'mpp' || format === 'pp' ? await readMpp(p, format) : readRaw(b, format)); }
    if (!db.tables.PROJECT?.rows.length) fail('bad_input', `${basename(p)} holds no project to ${what}.`, `Give an XER, P6 XML or Microsoft Project file. If this is the file the user asked about: ${outsideRoute(format, head)}.`);
    // the checks open_file runs on the file read: what P6 would refuse in it, said beside the answer (the call goes on as it always did)
    const fl = importChecks(db, findings, format), gv = fileAsGiven(fl, '');
    const rejected = gv.p6_would_reject ? `P6 would refuse ${basename(p)} as given (${namesText(fl.filter((x) => x.severity === 'fatal' && x.omitted == null).map((x) => x.message.replace(/\.$/, '')))}); this call used what could be read.` : '';
    return { db, release, bytes, asGiven: gv, ...(rejected ? { asGivenNote: rejected } : {}) };
  } catch (e) { release(); throw e; }
}
/** A project of this file by Project ID (default: its only non-baseline project). */
function projectOf(db: Db, id: unknown, where: string): Row {
  const P = (db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of);
  if (id != null && id !== '') return (db.tables.PROJECT?.rows ?? []).find((p) => p.proj_short_name === String(id)) ?? fail('bad_input', `${where} has no project ${id}.`, `Projects: ${P.map((p) => p.proj_short_name).join(', ')}.`);
  if (P.length === 1) return P[0];
  return fail('bad_input', `${where} holds ${P.length} projects: say which.`, `Projects: ${P.map((p) => p.proj_short_name).join(', ')}.`);
}
const IMPORT_DATA: Record<string, string[]> = { activities: ['TASK'], wbs: ['PROJWBS'], relationships: ['TASKPRED'], assignments: ['TASKRSRC'], activity_code_assignments: ['TASKACTV'], udf_values: ['UDFVALUE'], notebooks: ['TASKMEMO', 'WBSMEMO'], steps: ['TASKPROC'], expenses: ['PROJCOST'], issues: ['PROJISSU'], project_calendars: ['CALENDAR'], project_code_types: ['ACTVTYPE'] };
const IMPORT_DICT: Record<string, string[]> = { calendars: ['CALENDAR'], resources: ['RSRC'], roles: ['ROLES'], cost_accounts: ['ACCOUNT'], activity_codes: ['ACTVTYPE', 'ACTVCODE'], udfs: ['UDFTYPE'], obs: ['OBS'], currencies: ['CURRTYPE'], units: ['UMEASURE'], notebook_topics: ['MEMOTYPE'], expense_categories: ['COSTTYPE'], resource_curves: ['RSRCCURVDATA'], project_codes: ['PCATTYPE', 'PCATVAL'], assignment_codes: ['ASGNMNTCATTYPE', 'ASGNMNTCATVAL'], resource_codes: ['RCATTYPE', 'RCATVAL'], financial_periods: ['FINDATES'], resource_rates: ['RSRCRATE'], role_rates: ['ROLERATE'] };
/** {name or table: action} -> {table: action}, each action checked. */
function importActions<T extends string>(v: unknown, names: Record<string, string[]>, allowed: readonly T[], what: string): Partial<Record<string, T>> {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) fail('bad_input', `${what} must be an object of {type: action}.`, `e.g. {"${Object.keys(names)[0]}": "${allowed[0]}"}`);
  const out: Partial<Record<string, T>> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const tables = names[k.toLowerCase()] ?? (/^[A-Z]+$/.test(k) ? [k] : fail('bad_input', `${what}: unknown type "${k}".`, `Types: ${Object.keys(names).join(', ')} (or a P6 table name).`));
    if (!allowed.includes(x as T)) fail('bad_input', `${what}.${k} must be ${allowed.join(', ')}.`, `e.g. "${allowed[0]}"`);
    for (const t of tables) out[t] = x as T;
  }
  return out;
}

/** A file the clone cannot open (task continuity): the second route, outside the clone. A text file (an XER, XML, MPX) can still be read
 *  by the agent's own file tools and the work done from its tables directly, said to the user as work done outside the P6 engine. */
const TEXT_FORMAT: Record<string, string> = { xer: 'an XER is tab-separated tables: %T table, %F fields, %R rows', xml: 'P6 XML: elements for the project, its WBS, activities, relationships and resources', mspdi: 'Microsoft Project XML: a Task element for each activity, with its predecessor links', mpx: 'MPX is comma-separated records, one kind of record per line' };
const startsWith = (h: Uint8Array, ...b: number[]) => b.every((x, i) => h[i] === x);
/** What the first bytes of a file say it is, when it is not a schedule text: each its own true sentence and route. A text file (and a
 *  UTF-16 one, which has zero bytes) is not one of these. */
const notText = (head: Uint8Array | undefined): string | undefined => {
  if (!head) return undefined;
  if (!head.length) return 'the file is empty (0 bytes): there is nothing in it to read, and it is not damaged, nothing was ever written to it (a copy or download that failed leaves one); tell the user it is empty and ask for the file again';
  if (startsWith(head, 0x50, 0x4b)) return 'the file is a zip-packed Office file (an Excel workbook or another Office document), not a schedule file: a P6 Excel export (the P6 spreadsheet layout) is read by the import_file {kind: spreadsheet} tool, which updates a project that is open (open or create that project first, then call import_file {kind: spreadsheet} with this path); any other workbook or document holds no schedule the clone reads, so tell the user what it is and ask for the schedule as an XER, P6 XML or Microsoft Project XML file';
  if (startsWith(head, 0x25, 0x50, 0x44, 0x46)) return 'the file is a PDF: a document, not a schedule file, and it is not damaged. Read it with the document reader (your PDF or file-reading tool) as any document, and tell the user it is a PDF, so it holds no schedule the clone can open and whatever was taken from it was done outside the P6 engine; ask for the schedule as an XER, P6 XML or Microsoft Project XML file if the analysis needs one';
  const utf16 = startsWith(head, 0xff, 0xfe) || startsWith(head, 0xfe, 0xff);
  if (!utf16 && head.includes(0)) return 'the file is binary (not text) and not one of the schedule formats the clone reads (XER, P6 XML, Microsoft Project XML, MPX, .mpp, Asta Powerproject .pp): it cannot be read as text either. Tell the user the file is not a schedule file the clone can open, what it appears to be if you can tell from its name, and ask for the schedule as an XER, P6 XML or Microsoft Project XML file';
  return undefined;
};
const MPP_ROUTE = 'this .mpp is a binary file that cannot be read as text: open it in Microsoft Project and save it as Microsoft Project XML, then open that; if that cannot be done, tell the user the file could not be read, the cause given, and that no analysis of it was possible';
/** item 61: an Asta Powerproject .pp (a SQLite database from Powerproject 13 on) the reader could not read: Asta's own exports are the way on */
const PP_ROUTE = 'this .pp is in Asta Powerproject\'s own format, which the clone reads only through MPXJ: export it from Asta Powerproject as P6 XML or Microsoft Project XML, then open that; if that cannot be done, tell the user the file could not be read, the cause given, and that no analysis of it was possible';
const isSqlite = (h?: Uint8Array) => !!h && startsWith(h, ...[...'SQLite format 3'].map((c) => c.charCodeAt(0)), 0);
/** A real .mpp is an OLE2 file (D0 CF 11 E0 A1 B1 1A E1): binary by nature, so it is decided before notText, which calls any binary file "not a schedule". A file only named
 *  .mpp whose bytes are a PDF, a zip, empty ... is still told for what it is. */
const isOle = (h?: Uint8Array) => !!h && startsWith(h, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
// (a .pp: a SQLite database, or Asta's older text form; a file only named .pp — empty, a PDF, a zip, other binary — is told for what it is)
export const outsideRoute = (format: string, head?: Uint8Array) => (format === 'pp' && (!head || isSqlite(head))) ? PP_ROUTE : (format === 'mpp' && (!head || isOle(head))) ? MPP_ROUTE : notText(head) ?? (format === 'mpp'
  ? MPP_ROUTE : format === 'pp' ? PP_ROUTE
  : `the file is text (${TEXT_FORMAT[format] ?? TEXT_FORMAT.xer}): read it with your file-reading tool, do what the user asked from the tables directly (code or a spreadsheet), and tell the user the file is damaged, what is wrong with it, and that the analysis was done outside the P6 engine`);
/** The fatal findings of a file by kind, with counts, in the order first met. */
/** Every fatal finding, in words (open_file's refusal lists them all in data.fatal, and a lenient open in file_as_given.fatal). */
const fatalList = (f: Finding[], advice = true) => f.filter((x) => x.severity === 'fatal').map((x) => ({ code: x.code, where: [x.table, x.field, x.key].filter(Boolean).join(' '), message: advice ? x.message : withoutAdvice(x.message) }));
/** What P6 would refuse in a file as it was given: said every time a file is read, so the answer to the user can say it. */
/** The real number of fatal findings (the validator keeps 5 of a kind and a line that says how many more). */
const fatalTotal = (f: Finding[]) => f.filter((x) => x.severity === 'fatal').reduce((n, x) => n + findingCount(x), 0);
/** How many fatal findings are listed in words of the real total (a "…and N more" line stands for the rest of its kind). */
const fatalListed = (f: Finding[]) => f.filter((x) => x.severity === 'fatal' && x.omitted == null).length;
/** Every fatal finding, the ones the validator folds (5 a kind) included, by the list rule: the first 25 in `fatal`, the whole list in a
 *  findings file that `fatal_note` names (item 26: the folded ones were named nowhere). */
const fatalWhole = (f: Finding[], advice = true): { fatal: ReturnType<typeof fatalList>; fatal_note?: string } => {
  const every = fatalList(f.flatMap((x) => (x.omitted != null ? x.hidden ?? [] : [x])), advice);
  const c = cutFindings(every);
  return { fatal: c.findings, ...(c.findings_note ? { fatal_note: c.findings_note } : {}) };
};
const fileAsGiven = (f: Finding[], tell: string, o: { list?: boolean; advice?: boolean } = {}) => { const fatal = worst(f) === 'fatal'; return { p6_would_reject: fatal, ...(fatal ? { fatal_total: fatalTotal(f), fatal_kinds: fatalKinds(f), ...(o.list ? { fatal_listed: fatalListed(f), ...fatalWhole(f, o.advice !== false) } : {}), ...(tell ? { tell_the_user: tell } : {}) } : {}) }; };
const fatalKinds = (f: Finding[]) => { const m = new Map<string, number>(); for (const x of f) if (x.severity === 'fatal') m.set(x.code, (m.get(x.code) ?? 0) + findingCount(x)); return [...m].map(([code, count]) => ({ code, count })); };

/** A .mpp or an Asta Powerproject .pp (item 61), read through MPXJ as the Microsoft Project XML it makes of the file. */
async function readMpp(path: string, kind: MpxjKind = 'mpp'): Promise<{ db: Db; findings: Finding[] }> {
  let xml: Awaited<ReturnType<typeof mppToMspdi>>, ids: Map<string, string> | undefined;
  // a .pp: Asta's unique task IDs too (MPXJ's JSON: Microsoft Project XML has no place for them), as Asta writes them for P6
  try { xml = await mppToMspdi(path, kind); if (kind === 'pp') ids = await astaTaskIds(path); }
  catch (e) {
    if (e instanceof StuckError) return fail('file_unreadable', `Cannot read ${basename(path)}: ${e.message}`, e.stuck.alternatives, { data: { cause: 'stuck', stuck: e.stuck } });
    if (e instanceof MppReaderMissing) return fail('mpp_reader_missing', e.message, kind === 'pp' ? 'Export the schedule from Asta Powerproject as P6 XML or Microsoft Project XML and open that.' : 'Save the file as Microsoft Project XML in Microsoft Project (File > Save As > XML) and open that.');
    return fail('file_unreadable', `Cannot read ${basename(path)}: ${(e as Error).message}`, `Carry on outside the clone: ${outsideRoute(kind, readHead(path))}.`, { data: readCause(e) });
  }
  const r = parseMspdi(xml, { converted: true, ...(kind === 'pp' ? { source: 'pp' as const, activityIds: ids } : {}) }); // (what MPXJ made of the file: the format's own representation)
  if (kind === 'pp') markAsta(r.db); // whose dates they are, in what is said of them
  r.findings.push(kind === 'pp'
    ? ppReadNote(path)   // what the .pp did not bring (rule 1 of the notes: left out)
    : { severity: 'info', code: 'MPP_READ', message: 'Read without Microsoft Project: MPXJ turned the .mpp into Microsoft Project XML, read as such (every task, resource, assignment and calendar element is kept: read_table, msp:<Name>).', p6: 'P6 imports .mpp through an installed Microsoft Project.' });
  return r;
}
/** level_resources priority_by: P6's Leveling Priorities by name, as the file's columns. */
const LEVEL_PRIORITY: Record<string, string> = { ...Object.fromEntries(Object.entries(PRIORITY_NAMES).map(([field, name]) => [name.toLowerCase().replace(/ /g, '_'), field])), priority: 'priority_type', es: 'early_start_date', tf: 'total_float_hr_cnt' };
const levelPriorityName = (field: string) => Object.keys(LEVEL_PRIORITY).find((k) => LEVEL_PRIORITY[k] === field) ?? field;
/** The leveling options of a call (level_resources; schedule level_resources: {...}), as the leveler takes them: what is left out is the setting the project stores. */
function levelOptions(a: Record<string, unknown>, s: Session, only = false): LevelOptions {
  const KNOWN = ['preserve_scheduled_dates', 'within_float', 'min_float_days', 'over_allocation_pct', 'priority_by', 'all_resources', 'resources', 'activity_priority'];
  // (schedule's level_resources: {...} holds leveling options only: a name that is none is refused, not passed over)
  if (only) for (const k of Object.keys(a)) if (!KNOWN.includes(k)) fail('bad_input', `level_resources has no option "${k}".`, `Its options are those of the level_resources tool: ${KNOWN.join(', ')}.`);
  // priority_by: the Leveling Priorities by P6's names ("Total Float" or total_float), the first deciding; " descending" after a name for descending
  const names = Object.keys(LEVEL_PRIORITY).filter((k) => k.length > 2 && k !== 'priority');
  const priorities = a.priority_by == null ? undefined : (Array.isArray(a.priority_by) ? a.priority_by : [a.priority_by]).map((v) => {
    const m = /^(.*?)(?:\s+(asc|desc)(?:ending)?)?$/.exec(String(v).trim().toLowerCase())!, name = m[1].trim().replace(/[\s-]+/g, '_');
    const field = LEVEL_PRIORITY[name] ?? fail('bad_input', `priority_by does not know "${v}".`, `One of ${names.join(', ')}; add " descending" for descending.`);
    return { field, ...(m[2] === 'desc' ? { desc: true } : {}) };
  });
  const live = new Set(allIds(s.db)), R = s.db.tables.RSRC?.rows ?? [], T = (s.db.tables.TASK?.rows ?? []).filter((t) => live.has(t.proj_id));
  const list = (v: unknown, what: string, eg: string) => (Array.isArray(v) ? v : fail('bad_input', `${what} must be a list.`, `e.g. ${what}: ${eg}`));
  const rsrcIds = a.resources == null ? undefined : list(a.resources, 'resources', '["CREW"]').map((c) => R.find((r) => r.rsrc_short_name.toLowerCase() === String(c).toLowerCase())?.rsrc_id ?? fail('bad_input', `No resource "${c}".`, 'Use resource IDs (usage {of: resources, period: none} lists them).'));
  // activity_priority: Activity IDs, or {id, project} where an Activity ID is in several projects of the file
  const projName = (id: string) => s.db.tables.PROJECT.rows.find((p) => p.proj_id === id)?.proj_short_name ?? '';
  const first = a.activity_priority == null ? undefined : list(a.activity_priority, 'activity_priority', '["A1000"]').map((c) => {
    const id = String(c && typeof c === 'object' ? (c as { id?: unknown }).id : c), proj = c && typeof c === 'object' ? (c as { project?: unknown }).project : undefined;
    const hits = T.filter((t) => t.task_code === id && (proj == null || projName(t.proj_id).toLowerCase() === String(proj).toLowerCase()));
    if (!hits.length) fail('bad_input', `No activity "${id}"${proj != null ? ` in project "${proj}"` : ''}.`, 'Use Activity IDs.');
    if (hits.length > 1) fail('bad_input', `Activity "${id}" is in several projects (${hits.map((t) => projName(t.proj_id)).join(', ')}).`, `Say which: {id: "${id}", project: "${projName(hits[0].proj_id)}"}.`);
    return hits[0].task_id;
  });
  const pct = numArg(a.over_allocation_pct, 'over_allocation_pct', { min: 0 });
  if (pct != null && !(pct >= 0)) fail('bad_input', 'over_allocation_pct must be 0 or more.', 'e.g. 10 for 10 %.');
  for (const k of ['preserve_scheduled_dates', 'within_float', 'all_resources']) if (a[k] != null && typeof a[k] !== 'boolean') fail('bad_input', `${k} must be true or false.`, 'Leave it out for the setting the project stores.');
  const hold = numArg(a.min_float_days, 'min_float_days', { min: 0 });
  if (hold != null && !(hold >= 0)) fail('bad_input', 'min_float_days must be 0 or more.', 'The float to keep, in days.');
  return { ...(a.preserve_scheduled_dates != null ? { preserve: a.preserve_scheduled_dates as boolean } : {}), ...(a.within_float != null ? { withinFloat: a.within_float as boolean } : {}), ...(a.all_resources != null ? { allResources: a.all_resources as boolean } : {}), ...(hold != null ? { minFloatHrs: hold * s.hpd } : {}), ...(pct != null ? { overAllocPct: pct } : {}), ...(priorities ? { priorities } : {}), rsrcIds, first };
}
/** What a leveling answers (level_resources, and schedule with level_resources: true). */
const levelAnswer = (r: LevelResult, hpd: number, db: Db, given: LevelOptions) => {
  // (several projects in the file: each activity with its project, as an Activity ID can be in more than one)
  const live = db.tables.PROJECT.rows.filter((p) => !p._baseline_of);
  const projOf = live.length > 1 ? new Map((db.tables.TASK?.rows ?? []).map((t) => [t.task_id, live.find((p) => p.proj_id === t.proj_id)?.proj_short_name])) : null;
  const who = (taskId: string) => (projOf ? { project: projOf.get(taskId) } : {});
  // an option given that this run had no use for, as P6 has none for it
  const floatOnly = [given.minFloatHrs != null ? 'min_float_days' : '', given.overAllocPct != null ? 'over_allocation_pct' : ''].filter(Boolean);
  const unused = [
    ...(floatOnly.length && !r.settings.withinFloat ? [`${floatOnly.join(' and ')} ${floatOnly.length === 1 ? 'is' : 'are'} used only when leveling within float (within_float: true), as in P6: not used in this run.`] : []),
    ...(given.preserve === false && r.settings.withinFloat ? ['Leveling within float preserves the scheduled dates, as in P6: preserve_scheduled_dates: false was not used.'] : []),
  ];
  // the project's finish as leveled: its activities' latest Finish (the Remaining Early dates the leveling moved); the schedule's finish is the dates
  // before it (Preserve scheduled early and late dates), so the leveled one is said here, per project when the file has several
  const leveledFinish = (pid: string) => (db.tables.TASK?.rows ?? []).filter((t) => t.proj_id === pid && t.task_type !== 'TT_WBS').map((t) => String(t.act_end_date || t.reend_date || t.early_end_date || '')).filter(Boolean).sort().at(-1) ?? null;
  const finishes = !r.refused && r.leveled ? live.map((p) => ({ project: p.proj_short_name, finish: leveledFinish(p.proj_id) })) : [];
  return {
    ...(finishes.length === 1 ? { finish: finishes[0].finish } : finishes.length > 1 ? { finish_by_project: Object.fromEntries(finishes.map((f) => [f.project, f.finish])) } : {}),
    delayed: r.delayed, moved: r.moved.map((m) => ({ id: m.code, ...who(m.taskId), from: m.from, start: m.start, finish: m.finish, delayed_by: m.why })), cannot_be_leveled: r.cannot.map((c) => ({ id: c.code, ...who(c.taskId), why: c.why })),
    peaks: r.peaks.map((p) => ({ resource: p.code, peak: p.peak, limit: p.limit, day: p.day, overallocated: p.overallocated })),
    settings: { preserve_scheduled_dates: r.settings.preserve, within_float: r.settings.withinFloat, ...(r.settings.withinFloat ? { min_float_days: Math.round((r.settings.minFloatHrs / hpd) * 100) / 100, over_allocation_pct: r.settings.overAllocPct } : {}), priority_by: r.settings.priorities.map((p) => `${levelPriorityName(p.field)}${p.desc ? ' descending' : ''}`) },
    ...(r.refused ? {} : { report: r.report }), notes: [...r.notes, ...unused, ...(!r.refused && r.leveled && (r.delayed || !r.settings.preserve) ? [leveledDatesNote(r.settings.preserve), scheduleRemovesLeveling] : [])],
  };
};
const noEmptyNotes = <T extends { notes: string[] }>(r: T): Omit<T, 'notes'> & { notes?: string[] } => { const { notes, ...rest } = r; return notes.length ? { ...rest, notes } : rest; };
const openProblemsOf = (db: Db) => new Map(p6Refusals(db).map((x) => [x.key, x.count] as const));
/** A project restored from a recovery entry written before the open-time list existed has none: the file it was opened from, read again, gives it
 *  (when that file is still the one opened: this project was never saved over it). False when that cannot be done. */
async function rebuildOpenProblems(s: Session): Promise<boolean> {
  try {
    if (!s.path || s.savedTo === s.path || !existsSync(s.path)) return false;
    const fmt0 = detectFormat(s.path, readHead(s.path));
    // (an .xml's kind is read from the whole file: its root element may stand beyond the head)
    const whole = fmt0 === 'xer' || fmt0 === 'mpp' || fmt0 === 'pp' ? null : readBytes(s.path), fmt = whole ? detectFormat(s.path, whole) : fmt0;
    const r = fmt === 'mpp' || fmt === 'pp' ? await readMpp(s.path, fmt) : whole ? readRaw(whole, fmt, 'auto') : readXerFile(s.path, 'auto');
    s.openProblems = openProblemsOf(r.db);
    return true;
  } catch { return false; }
}
/** The first 4,000 bytes of a file (what detectFormat reads). */
const readHead = (p: string): Uint8Array => { try { const fd = openSync(p, 'r'); try { const b = Buffer.alloc(4000); return new Uint8Array(b.subarray(0, readSync(fd, b, 0, 4000, 0))); } finally { closeSync(fd); } } catch (e) { return fail('file_unreadable', `Cannot read ${p}: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (e as Error).message}.`, 'Check the path (relative paths are taken from the storage root).', { data: readCause(e) }); } };
const readBytes = (p: string) => { try { return new Uint8Array(readFileSync(p)); } catch (e) { return fail('file_unreadable', `Cannot read ${p}: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (e as Error).message}.`, 'Check the path (relative paths are taken from the storage root).', { data: readCause(e) }); } };
/** Write a file atomically: a temporary file in the same folder, flushed to disk, then renamed over the target (a crash
 *  leaves the old file or the new one, never half of one). Missing folders inside the write root are made. */
let writeNotice: ((tmp: string) => void) | null = null;
const writeTag = { value: '' };
const writeOut = (p: string, data: string | Uint8Array) => writeOutWith(p, (put) => put(data));
/** writeOut for a file made piece by piece: `make` hands each piece to `put`, which goes to the temporary file in
 *  writes of about 4 MB, so a file larger than memory (a P6 XML of a big schedule) is never one string. */
const writeOutWith = (p: string, make: (put: (piece: string | Uint8Array) => void) => void) => {
  // (in a compute worker the name carries the job's tag, and is logged where the main thread can read it even if the worker is ended
  //  at once: the main thread removes the file if the call is ended meanwhile)
  const tmp = join(dirname(p), `.${basename(p)}.${writeTag.value}${randomBytes(4).toString('hex')}.p6clone-tmp`);
  writeNotice?.(tmp);
  try {
    if (writeBase()) mkdirSync(dirname(p), { recursive: true });
    const fd = openSync(tmp, 'w');
    try {
      const flush = (b: Uint8Array) => { for (let at = 0; at < b.length;) at += writeSync(fd, b, at, b.length - at); };
      let held: string[] = [], size = 0;
      // a piece cut inside a surrogate pair (text cut every n characters) keeps its first half for the next write
      const out = (last: boolean) => {
        if (!held.length) return;
        let t = held.join(''); held = []; size = 0;
        const c = t.charCodeAt(t.length - 1);
        if (!last && c >= 0xd800 && c <= 0xdbff) { held = [t.slice(-1)]; size = 1; t = t.slice(0, -1); }
        flush(Buffer.from(t, 'utf8'));
      };
      make((piece) => {
        if (typeof piece !== 'string') { out(true); flush(piece); return; }
        held.push(piece); size += piece.length;
        if (size >= 4194304) out(false);
      });
      out(true); fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, p);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* gone */ }
    // the file system's refusals (EACCES, ENOSPC, EBUSY...) are the file's; anything else is a bug in the writer, said as one
    if (e instanceof ToolError || !/^E[A-Z]+$/.test(String((e as { code?: unknown }).code ?? ''))) throw e;
    fail('file_unwritable', `Cannot write ${p}: ${(e as Error).message}.`, 'Check that the folder exists and the file is not open elsewhere.');
  }
};
/** Item 26, rule 3 ("Lists inside Answers, Agreed"): every list of `answer` under one of `keys`, wherever it sits, longer than LISTED is cut
 *  to its first LISTED with `<list>_total` beside it. A tool that writes its result file every time (RESULT_FILE_TOOLS) gets each
 *  `<list>_note` from noteCuts, naming that file; for any other tool use listedAnswer, which writes the whole answer once first. */
/** An existing folder (a save onto one is refused by the write itself, as file_unwritable, naming the folder). */
const isFolder = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
/** default_estimates.dist: one of the three distributions, else refused in words (item 26: never read as triangle). */
const distOf = (v: unknown): 'triangle' | 'uniform' | 'betapert' => (v == null ? 'triangle' : v === 'triangle' || v === 'uniform' || v === 'betapert' ? v : fail('bad_input', `default_estimates.dist ${JSON.stringify(v)} is not an accepted value. dist is one of: triangle, uniform, betapert.`, 'Leave it out for triangle.'));
/** compare's lists: its changes, and the computed mode's critical and one-side lists. */
const COMPARE_LISTS = ['changes', 'became_critical', 'no_longer_critical', 'only_in_a', 'only_in_b'] as const;
/** The 4D and LOB tools' lists (item 26, rule 3); a reading tool's own list (list_elements' elements, element_info, lob_view's rows) is not among them. */
const MODEL_LISTS = ['unknown_guids', 'unknown_activities', 'examples', 'guids', 'conflicts', 'activities_without_elements', 'elements_on_several_activities', 'links_to_missing_elements', 'lost_elements', 'matched_examples', 'unmatched_tasks', 'task_list', 'would_create', 'late_elements', 'ahead_elements', 'misfits'] as const;
/** transfer_progress's lists: the changes, the unmatched activities of their file, the ambiguous ones, and the unmatched assignments, expenses and steps. */
const TRANSFER_LISTS = ['changes', 'unmatched_from', 'ambiguous', 'unmatched'] as const;
function cutListed<T>(answer: T, keys: readonly string[]): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      // a list already cut has a _total above its length and is left as it is; one whose _total is its own length is cut now
      const total = (v as Record<string, unknown>)[`${k}_total`];
      if (Array.isArray(x) && keys.includes(k) && x.length > LISTED && (total == null || total === x.length)) { out[k] = x.slice(0, LISTED).map(walk); out[`${k}_total`] = x.length; }
      else out[k] = walk(x);
    }
    return out;
  };
  return walk(answer) as T;
}
/** cutListed for a tool that keeps no result file: the whole answer is written once to a file, and each cut list's `<list>_note` names it. */
function listedAnswer<T>(tool: string, answer: T, keys: readonly string[]): T {
  const cut = cutListed(answer, keys);
  if (JSON.stringify(cut).length === JSON.stringify(answer).length) return answer;
  const file = writeResultFile(tool, JSON.stringify(answer));
  const note = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(note); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) { if (keys.includes(k) && typeof o[`${k}_total`] === 'number' && !(`${k}_note` in o)) o[`${k}_note`] = listCut(LISTED, o[`${k}_total`] as number, file ?? undefined); note(o[k]); }
  };
  note(cut);
  return cut;
}
const fileSize = (p: string) => { try { return statSync(p).size; } catch { return 0; } };
const iso = (t: number | null | undefined) => (t == null || !Number.isFinite(t) ? null : formatP6Date(t));
/** Between phases of long work: let waiting messages in (a cancellation), then stop if this call was cancelled. */
const checkpoint = async (ctx: Ctx) => { await new Promise((r) => setImmediate(r)); if (ctx.signal.aborted) fail('cancelled', 'The call was cancelled.', 'Nothing was kept or written by it; call again when needed.'); };

// ---------------------------------------------------------------- tool implementations
type Ctx = { caller: string; job?: ReturnType<typeof startJob>; signal: AbortSignal; /** the line of a call waiting for its turn (leveledTurn): a job made while it waits shows it */ waiting?: string; progress?: (done: number, total: number, message: string) => void; /** a finished row of the answer, sent out as it is done (a compute worker keeps it if it is ended) */ keep?: (row: unknown) => void; /** in a compute worker: how a run claims its kept file on the server's main thread (keptRuns.ts) */ claim?: Claim };

/** A levelled Monte Carlo's arguments, checked before it waits for its turn (as the tool checks them; the tool checks them again): the
 *  project, the iterations, events, sampler, deadline, default_estimates, resume. An unknown handle is left to the tool's own refusal. */
function checkMonteCarlo(handle: string, a: Record<string, any>): void {
  let s: Session;
  try { s = getSession(handle); } catch { return; }
  if (a.resume != null && (typeof a.resume !== 'string' || !a.resume.trim())) fail('bad_input', 'resume must be the path a stopped monte_carlo answered.', 'Pass that path exactly as given, or leave resume out to start over.');
  const ids = projectIds(s.db, a.project);
  monteCarloCounts(a, runActivities(s, a));
  monteCarloInputs(s, ids, a);
  if (a.default_estimates) { numArg(a.default_estimates.min_pct, 'default_estimates.min_pct', { min: 0 }); numArg(a.default_estimates.max_pct, 'default_estimates.max_pct', { min: 0 }); distOf(a.default_estimates.dist); }
}

/** monte_carlo's run-only inputs (events, sampler, re_anchor, deadline) for the engine; bad ones are refused. */
function monteCarloInputs(s: Session, ids: string[], a: Record<string, any>): Pick<MonteCarloOptions, 'events' | 'sampler' | 'reAnchor' | 'deadline'> {
  const dh = dayHours(s.db, s.hpd, true);
  const tasks = (s.db.tables.TASK?.rows ?? []).filter((t) => ids.includes(t.proj_id));
  const proj = s.db.tables.PROJECT.rows.find((p) => p.proj_id === ids[0]);
  const n = (v: unknown, what: string) => { const x = Number(v); return Number.isFinite(x) ? x : fail('bad_input', `${what} must be a number.`, 'See the monte_carlo description.'); };
  const events = a.events == null ? undefined : (Array.isArray(a.events) ? a.events : fail('bad_input', '"events" must be a list.', 'events: [{name, probability, delay_days, activities?}]')).map((e: any, i: number) => {
    const p = e?.probability_pct != null ? n(e.probability_pct, `events[${i}].probability_pct`) / 100 : n(e?.probability, `events[${i}].probability`);
    if (!(p >= 0 && p <= 1)) fail('bad_input', `events[${i}]: probability must be between 0 and 1 (or probability_pct 0-100).`, 'Give the chance the event happens.');
    const acts = Array.isArray(e.activities) ? e.activities.map((c: unknown) => tasks.find((t) => t.task_code === String(c)) ?? fail('bad_input', `events[${i}]: no activity "${c}".`, 'Use Activity IDs of the project.')) : [];
    const hours = (t?: Row) => (e.delay_hours != null ? n(e.delay_hours, `events[${i}].delay_hours`) : n(e.delay_days, `events[${i}].delay_days`) * (t ? dh.task(t) : dh.cal(proj?.clndr_id)));
    return { name: String(e.name ?? `Event ${i + 1}`), p, taskHours: acts.map((t: Row) => [t.task_id, hours(t)] as [string, number]), projectHours: acts.length ? 0 : hours() };
  });
  let sampler: Sampler | undefined;
  if (a.sampler != null) {
    const x = a.sampler, scope = x.scope == null || x.scope === 'all' || x.scope === 'unestimated' ? (x.scope ?? 'all') : fail('bad_input', `sampler.scope ${JSON.stringify(x.scope)} is not an accepted value. scope is one of: all, unestimated.`, 'Leave it out for all.');
    const normal = (y: any, at: string) => ({ ...(y?.mean != null ? { mean: n(y.mean, `${at}.mean`) } : {}), ...(y?.std != null ? { std: n(y.std, `${at}.std`) } : {}), ...(y?.min_ratio != null ? { minRatio: n(y.min_ratio, `${at}.min_ratio`) } : {}), ...(y?.max_ratio != null ? { maxRatio: n(y.max_ratio, `${at}.max_ratio`) } : {}) });
    if (x.type === 'ratio_normal') sampler = { type: 'ratio_normal', ...normal(x, 'sampler'), scope };
    else if (x.type === 'ratio_empirical') {
      const ratios = Array.isArray(x.ratios) && x.ratios.length ? x.ratios.map((v: unknown, i: number) => n(v, `sampler.ratios[${i}]`)) : fail('bad_input', 'sampler.ratios must be a list of numbers.', 'e.g. {type: "ratio_empirical", ratios: [...at least 10 history ratios], weight: 0.66}');
      const weight = x.weight == null ? 0.66 : typeof x.weight === 'number' && x.weight >= 0 && x.weight <= 1 ? x.weight : fail('bad_input', 'sampler.weight must be a number from 0 to 1: the chance a ratio is drawn from ratios (else from the normal).', 'e.g. weight: 0.66');
      sampler = { type: 'ratio_empirical', ratios, weight, ...(x.normal != null ? { normal: normal(x.normal, 'sampler.normal') } : {}), scope };
    } else fail('bad_input', 'sampler.type must be ratio_normal or ratio_empirical.', 'See the monte_carlo description.');
  }
  return { events, sampler, reAnchor: a.re_anchor === true, ...(a.deadline != null ? { deadline: dd(a.deadline) ?? fail('bad_input', 'deadline must be a date YYYY-MM-DD.', 'The date to give the chance of finishing by.') } : {}) };
}
const NO_HANDLE = new Set(['open_file', 'new_project', 'server_status', 'job_status', 'cancel_job']);
/** Tools that can change a project (their answers carry unsaved_changes). */
const MUTATES = new Set(ENGINE_TOOLS.filter((t) => !t.annotations.readOnlyHint && !['server_status', 'job_status', 'cancel_job'].includes(t.name)).map((t) => t.name));

/** A levelled Monte Carlo that holds its turn already (run: the gate is passed once). */
const HAS_TURN = Symbol('has its turn');
async function run(name: string, a: Record<string, any>, ctx: Ctx): Promise<unknown> {
  // a tool outside P6CLONE_TOOLSETS is not there at all: listed or called (L-8)
  if (ENGINE_TOOLS.some((t) => t.name === name) && !inToolsets(toolsetOf(name))) fail('unknown_tool', `${name} is not offered by this server (P6CLONE_TOOLSETS=${process.env.P6CLONE_TOOLSETS}).`, 'tools/list shows the tools.');
  if (name === 'open_model' && a.discard_kept === true) return discardKeptMeshing(a.path, a.length_unit);
  // a value outside an argument's declared enum is refused, naming the accepted values: a tool would otherwise run as if the argument were absent
  // (find_activities status "inprogress" found no rows) or take another value for it (render_4d format "gif" made an mp4). An absent, null or empty value is not a value.
  const props = ((ENGINE_TOOLS.find((t) => t.name === name)?.inputSchema as { properties?: Record<string, { enum?: unknown[]; type?: unknown }> } | undefined)?.properties) ?? {};
  // A value of the wrong type is refused the same way, naming the type (item 26, owner 2026-11-28, "wrong input — agreed"): it was
  // taken silently — the text "false" read as true applied a crash, a text where a number belongs listed every row or made a check pass.
  for (const [k, def] of Object.entries(props)) {
    const v = a[k], ty = def?.type;
    if (v == null || v === '' || typeof ty !== 'string') continue;
    // (a number that is not whole, negative or out of range is the tool's own parser's to refuse, with its own words: countArg)
    const ok = ty === 'number' || ty === 'integer' ? typeof v === 'number'
      : ty === 'boolean' ? typeof v === 'boolean' : ty === 'string' ? typeof v === 'string'
      : ty === 'array' ? Array.isArray(v) : ty === 'object' ? typeof v === 'object' && !Array.isArray(v) : true;
    if (ok) continue;
    const got = typeof v === 'string' ? `the text ${JSON.stringify(v)}` : Array.isArray(v) ? 'a list' : typeof v === 'number' ? `the number ${v}` : typeof v === 'boolean' ? String(v)
      : typeof v === 'object' ? `an object with the keys ${Object.keys(v as object).slice(0, 5).map((x) => JSON.stringify(x)).join(', ') || '(none)'}` : typeof v;
    const as = ty === 'number' ? 'a number (not in quotes)' : ty === 'integer' ? 'a whole number (not in quotes)' : ty === 'boolean' ? 'true or false (not in quotes)' : ty === 'string' ? 'text, in quotes' : ty === 'array' ? 'a list' : 'an object';
    const what = typeof (def as { description?: unknown }).description === 'string' ? ` (${k}: ${(def as { description: string }).description})` : '';
    fail('bad_input', `${shownAs(a, name)}: ${k} must be ${as}; got ${got}.`, `Send ${k} as ${as}${what}, or leave it out. Nothing was run.`);
  }
  for (const [k, def] of Object.entries(props)) {
    if (!Array.isArray(def?.enum) || a[k] == null || a[k] === '' || def.enum.includes(a[k])) continue;
    fail('bad_input', `${shownAs(a, name)}: ${k} ${JSON.stringify(a[k])} is not an accepted value. ${k} is one of: ${def.enum.map(String).join(', ')}.`, `Send ${k} as exactly one of ${def.enum.map(String).join(', ')} (or leave it out). Nothing was run.`);
  }
  // export (the analysis tools): a folder outside the write root, or one that cannot be made, is refused before anything is worked out or changed
  if ((ENGINE_TOOLS.find((t) => t.name === name)?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties?.export) {
    if (a.export != null && (a as Record<symbol, unknown>)[DEFAULT_FOLDER] !== true) exportFolder(a.export);
    exportName(a.export_name, a.export != null || RESULT_FILE_TOOLS.has(name), name); // export_name: a bad name, or one with no folder, is refused here too
  }
  switch (name) {
    case 'server_status': return { version: VERSION, ...status(), recovery: recoveryStatus(), reasoner: reasonerState(reasonerStatus, reasonerModelPath) };
    case 'job_status': {
      const job = getJob(a.job_id);
      // AGREED LIMIT (owner, 2026-11-28): 20 s — the longest job_status waits for a job to end before it answers — why: an answer comes back
      // well inside any client's own time limit, and the agent asks again — arbitrary by agreement. More is refused in words (item 26).
      const wait = (numArg(a.wait_seconds, 'wait_seconds', { min: 0, max: 20 }) ?? 0) * 1000;
      // the agent may ask to be woken again if the job still shows no progress after wake_after_s (its own choice; nothing is stopped)
      const wake = numArg(a.wake_after_s, 'wake_after_s', { min: 0 });
      if (wake) askWake(job, wake);
      for (const t0 = Date.now(); !job.done && Date.now() - t0 < wait;) await new Promise((r) => setTimeout(r, 200));
      return jobView(job);
    }
    case 'cancel_job': { const job = getJob(a.job_id); job.abort?.abort(); return { job_id: job.id, cancel_requested: true, notes: [['monte_carlo', 'open_file', 'save', 'schedule', 'evaluate_batch', 'crash_schedule', 'optimize_schedule', 'windows_analysis', 'lint', 'render_4d', 'lob_create', 'lob_edit', 'lob_takt', 'lob_import'].includes(job.impl ?? job.tool) ? 'The job stops at its next step.' : 'This kind of job cannot be interrupted; it will finish its current step.'] }; }
    case 'open_file': {
      const path = pathArg(a.path);
      // an XER is read from its file a chunk at a time; the other formats are read whole (XML trees, MPX)
      const head = readHead(path), size = fileSize(path), headFormat = detectFormat(path, head);
      const bytes = headFormat === 'xer' ? null : readBytes(path);
      // (an .xml's kind is read from the whole file: its root element may stand beyond the head — a long comment before it)
      const format0 = bytes ? detectFormat(path, bytes) : headFormat;
      const need = estimateBytes(size);
      // reserve the memory first, so a big file is refused (with a way forward) instead of exhausting the process: the
      // project as it stays in memory, and while it is read the reader's own peak above that (workset.ts READ_PEAK)
      const s0 = createSession({ tables: {} }, { path, format: 'xer', hpd: numArg(a.hours_per_day, 'hours_per_day', { above: 0, max: 24 }) ?? 8, bytes: need, dirty: false });
      const heap0 = size >= MEASURE_FILE_BYTES ? heapNow() : 0; // (a big file: what the project holds is measured once it is read)
      let reading = () => {};
      try { const peak = readPeak(format0, size); if (peak > need) reading = reserveMemory(peak - need, `Reading ${basename(path)} (${Math.round(size / 1048576)} MB)`, 'save it as XER from P6 or Microsoft Project (the XER reader needs the least), or split it by project', s0.handle); }
      catch (e) { closeSession(s0); forgetEvicted(s0.handle); throw e; }
      try {
        await checkpoint(ctx);
        const format = format0;
        const r: { db: Db; findings: Finding[]; meta?: ParseMeta } = format === 'mpp' || format === 'pp' ? await readMpp(path, format) : bytes ? readRaw(bytes, format, a.encoding ?? 'auto') : readXerFile(path, a.encoding ?? 'auto');
        await checkpoint(ctx);
        const f = importChecks(r.db, r.findings, format);
        await checkpoint(ctx);
        const fatal = worst(f) === 'fatal';
        // lenient: the file is opened to be repaired, when there is a project to hold (a file that could not be read has none)
        if (fatal && !(a.lenient === true && allIds(r.db).length)) {
          // what P6 refuses (every kind, with its count, and the first few in words; the total is said when the words are cut), and how to
          // carry on: lenient first when there is a project to repair, else (or if that fails) the file read as text outside the clone
          const bad = f.filter((x) => x.severity === 'fatal'), total = fatalTotal(f), listed = fatalListed(f), kinds = fatalKinds(f);
          const noProject = !allIds(r.db).length, cause = bad.slice(0, LISTED).map((x) => x.message).join(' ');
          fail('p6_would_reject', `Not opened: P6 would refuse ${basename(path)} (${plural(total, 'fault')}: ${bad.slice(0, LISTED).map((x) => x.message.replace(/\.$/, '')).join('; ')}${total > Math.min(LISTED, bad.length) ? `; and ${total - Math.min(LISTED, bad.length)} more (data.fatal lists ${total > LISTED ? `${LISTED}; every one is in the file data.fatal_note names` : 'them'})` : ''}).`,
            noProject
              ? `The clone could not read a project from this file, so lenient: true cannot open it either. Carry on outside the clone: ${outsideRoute(format, head)}.`
              : `Call open_file again with lenient: true to open a repaired copy.`,
            { data: { cause: 'damaged', fatal_total: total, fatal_kinds: kinds, fatal_listed: listed, ...fatalWhole(f), diagnostics: brief(f, { fatalListedElsewhere: 'fatal' }) } });
        }
        s0.db = r.db; s0.openProblems = openProblemsOf(r.db); s0.format = format; /* (openProblems: what P6 would reject in the file as it is; save refuses only what edits add) */ s0.encoding = r.meta ? xerEncoding(r.db, r.meta) : readEncoding(bytes!, format, r.db, a.encoding);
        if (size >= MEASURE_FILE_BYTES) { s0.bytes = retainedBytes(heap0); } // what the project really holds (heap after a full gc, +25 % for undo and schedule work), and the parse's garbage given back
        const side4d = load4dSidecar(r.db, path); // <file>.4d.json: the 4D model and links saved with it (a damaged one is said: item 26)
        // <file>.lob.json: the LOB models as last saved (used when a notebook was damaged outside the clone)
        const lobSide = readLobSidecar(path);
        if (lobSide) lobSidecars.set(s0.handle, lobSide);
        const lobInfo = [...loadLobModels(r.db, lobSide)].map(([pid, x]) => ({ project: r.db.tables.PROJECT.rows.find((p) => p.proj_id === pid)!.proj_short_name, model_from: x.from, ...(x.problems.length ? { problems: x.problems } : {}) }));
        const lob = lobInfo.length ? { lob: lobInfo } : {};
        // opened from a Microsoft Project file (by its format: the .mpx / MSPDI content the reader saw): Project's rules
        if (format === 'mspdi' || format === 'mpx' || format === 'mpp' || format === 'pp') for (const p of r.db.tables.PROJECT?.rows ?? []) if (p._msp_source !== 'Y') { addField(r.db.tables.PROJECT, '_msp_source'); p._msp_source = 'Y'; }
        // activities P6 does not load (rows made from damaged lines, no readable id): named with their line, so a reader
        // of the file's rows (read_table) knows they are not activities; a save with repair removes them
        // (worked out once for the state of the file it is asked at — before or after the repair — so that its list file is written once, and the note names
        // the rows from the whole list, not from its first 25)
        const unreadableNow = () => {
          const T = r.db.tables.TASK?.rows ?? [], at = new Map(T.map((t, i) => [t, i]));
          const list = [...unidentified(r.db).why].map(([t, why]) => { const i = at.get(t) ?? -1; return { table: 'TASK', row: i + 1, ...(r.meta?.taskLines?.[i] ? { line: r.meta.taskLines[i] } : {}), task_id: t.task_id ?? '', activity_id: String(t.task_code ?? ''), reason: why }; }).sort((x, y) => x.row - y.row);
          const damaged = typeof side4d === 'object' ? [side4d.damaged] : [];
          if (!list.length) return { field: {}, note: damaged };
          const n = list.length;
          return {
            field: { unreadable_rows: listedAnswer('unreadable_rows', { total: n, rows: list }, ['rows']) },
            note: [...damaged, `${plural(n, 'line')} of the file ${n === 1 ? 'is' : 'are'} not loaded as ${n === 1 ? 'an activity' : 'activities'} (damaged, no Activity ID): rows ${namesText(list.map((x) => String(x.row)))}; save with repair: true removes ${n === 1 ? 'it' : 'them'}.`],
          };
        };
        // (a fact of the file a caller must not miss, so it is a field of its own: diagnostics.findings lists the first 25 by the list rule)
        const noUid = f.some((x) => x.code === 'MPX_NO_UNIQUE_ID') ? { tasks_without_unique_id: true } : {};
        if (a.lenient !== true) { const u = unreadableNow(); return { handle: s0.handle, owner_key: s0.ownerKey, file: basename(path), format, diagnostics: brief(f), ...inSummary(s0, u.note), ...noUid, ...u.field, ...lob }; }
        // lenient: repair what can be repaired without guessing (key columns, ids), then judge the file again
        const fix = repairKeys(r.db);
        const g = fix.repaired.length ? importChecks(r.db, r.findings, format) : f;
        await checkpoint(ctx);
        if (fix.repaired.length) s0.dirty = true; // the repairs reach the file with the next save
        const still = worst(g) === 'fatal' || g.some((x) => x.code === 'EMPTY_KEY');
        // errors left as they are (repairing them would mean guessing or cutting data): named, so nothing is a surprise
        const BAD_VALUE = new Set(['BAD_ENUM', 'BAD_DATE', 'BAD_NUMBER', 'BAD_FLAG']);
        const left = new Map<string, Finding[]>();
        // (a value that is not one P6 has is grouped by its column and by what the repair does with it, the column's default or the whole activity removed: one
        // sentence is then true of the whole group)
        const kindOf = (x: Finding) => (BAD_VALUE.has(x.code) ? `${x.code}|${x.table}.${x.field}|${/removes this activity/.test(x.message) ? 'removed' : 'put'}` : x.code);
        for (const x of g) if (x.severity === 'fatal' || x.severity === 'error') { const k = kindOf(x), l = left.get(k); if (l) l.push(x); else left.set(k, [x]); }
        // each fatal finding is listed once (file_as_given.fatal); what is left of it says only what to call. Errors that are not fatal are not listed there: they carry their message.
        const SAVE_REPAIRS = new Set(['NO_PROJ_NODE', 'DUP_KEY', 'MISSING_KEY_FIELD', 'EMPTY_KEY', 'WBS_ORPHAN']);

        const notRepairedNotes: string[] = [...fix.not_repaired];
        for (const [kind, xs] of left) {
          const code = kind.split('|')[0], n = xs.reduce((k, x) => k + findingCount(x), 0), fixable = SAVE_REPAIRS.has(code);
          if (BAD_VALUE.has(code)) {
            // one column: the first value in words, how many values of the column are such, and what the repair does to the column (an activity the repair removes whole says so itself)
            const plain = xs[0], advice = /; (save with repair: true [^;]*)\.$/.exec(plain.message)?.[1] ?? null;
            notRepairedNotes.push(notRepaired(n === 1 ? plain.message : `${withoutAdvice(plain.message).replace(/\.$/, '')} (${n} such values in this column)`, n === 1 ? null : advice?.replace('removes this activity', 'removes each of these activities') ?? null));
            continue;
          }
          notRepairedNotes.push(xs[0].severity === 'fatal'
            ? notRepaired(n === 1 ? xs[0].message : `${xs[0].message.replace(/\.$/, '')} (${n} of this kind)`, /save with repair/.test(xs[0].message) ? null : fixable ? 'save with repair: true fixes it' : 'no repair fixes it; edit the rows (edit set_fields; read_table shows them)')
            : notRepaired(n === 1 ? xs[0].message : `${xs[0].message.replace(/\.$/, '')} (${n} of this kind)`, null));
        }
        // the file as given: said every time, so the answer to the user can say it (a repaired copy is not the user's file)
        // (the fatal findings are listed here by the list rule: 25, and every one in the file data.fatal_note names)
        const asGiven = fileAsGiven(f, '', { list: true, advice: false }); // (the next step of each fault is in the notes: not repaired)
        const uR = unreadableNow(); // (after the repair: its state now)
        return {
          handle: s0.handle, owner_key: s0.ownerKey, file: basename(path), format, lenient: true, still_rejected: still, file_as_given: asGiven,
          diagnostics: { ...brief(g, { fatalListedElsewhere: 'file_as_given.fatal' }), repaired: fix.repaired, ...(fix.repaired.length ? { before_repairs: { verdict: worst(f) ?? 'clean', counts: brief(f).counts } } : {}) }, ...inSummary(s0, [...(fatal && fix.repaired.length ? [openedRepaired(basename(path), fix.repaired.length)] : []), ...notRepairedNotes, ...uR.note], left.has('DUP_KEY') ? isDuplicateRowNote : undefined), ...noUid, ...uR.field, ...lob,
        };
      } catch (e) { closeSession(s0); throw e; } finally { reading(); }
    }
    case 'new_project': {
      // the file's base currency (P6 asks for it when the database is set up): given, never assumed — but for the model-only workspace
      // open_model makes for a model with no schedule (no costs: it has none until set_currency)
      const modelOnly = (a as Record<symbol, unknown>)[MODEL_ONLY] === true;
      if (a.currency == null && !modelOnly) fail('bad_input', 'new_project needs currency: the base currency every cost of the project is kept in, as an ISO 4217 code ("EUR", "GBP", "SAR" …).', 'Give currency: the project\'s currency code (or {code, symbol, decimal_places, …}).');
      const db: Db = { tables: {} };
      const r = applyOps(db, [{ op: 'add_project', id: a.id, name: a.name ?? a.id, start: a.start, ...(a.must_finish_by ? { must_finish_by: a.must_finish_by } : {}), ...(a.currency != null ? { currency: a.currency } : {}) }]);
      if (!r.ok) fail('bad_input', r.error!.message, 'Give id (Project ID), start (YYYY-MM-DD) and currency (an ISO 4217 code).');
      const s = createSession(db, { path: null, format: 'xer', hpd: numArg(a.hours_per_day, 'hours_per_day', { above: 0, max: 24 }) ?? 8, bytes: 8 * 1048576, dirty: true });
      s.openProblems = new Map(); // (nothing in it yet: whatever a later edit leaves that P6 rejects is that edit's)
      return { handle: s.handle, owner_key: s.ownerKey, project: a.id };
    }
  }

  const s = getSession(a.handle);
  // every analysis tool writes its whole result to a file without being asked (owner 2026-11-12): without export, to the default folder
  // analysis/<project short name>[__<opened file's name>[__<handle>]]/<tool>; a failure to write it there is said in the answer (exported.error), never a
  // refused call. The marker that it is the default folder is a symbol on the call's arguments (DEFAULT_FOLDER), never a key a caller can send.
  if (RESULT_FILE_TOOLS.has(name) && a.export == null) {
    const namesOf = (x: Session) => { try { return (a.project != null && a.project !== '' ? projectIds(x.db, a.project) : allIds(x.db)).map((id) => x.db.tables.PROJECT.rows.find((p) => p.proj_id === id)?.proj_short_name).filter((n): n is string => !!n); } catch { return []; /* the tool refuses the project itself */ } };
    const names = namesOf(s), key = `${s.handle}\u0000${name}\u0000${a.project ?? ''}`;
    // decided once, at the session's first default write, and kept as long as the session lives (the handle outlives a move out of memory): a later session that would
    // write to a folder another session holds gets the handle added to its own; so two sessions never share a default folder and no session's folder changes
    let folder = sessionFolders.get(key);
    if (folder === undefined) {
      const plain = defaultResultFolder(name, names, s.path);
      folder = plain && folderHolders.has(plain) && folderHolders.get(plain) !== s.handle ? defaultResultFolder(name, names, s.path, s.handle) : plain;
      if (folder) { sessionFolders.set(key, folder); folderHolders.set(folder, s.handle); }
    }
    if (folder) a = { ...a, export: folder, [DEFAULT_FOLDER]: true };
  }
  // a levelled Monte Carlo that did not come through callToolRun (which takes the turn before the project's lock) waits for its turn here
  if (isMainThread && name === 'monte_carlo' && a.level === true && !(a as Record<symbol, unknown>)[HAS_TURN]) {
    const done = await leveledTurn(ctx);
    try { return await run(name, { ...a, [HAS_TURN]: true }, ctx); } finally { done(); }
  }
  // the main thread only routes: a tool that can run long works on a copy of its project in a worker thread (compute.ts)
  if (isMainThread && offloads(name, a)) { const r = await offload(name, a, s, ctx); if (r !== RUN_HERE) return r; }
  switch (name) {
    case 'edit': {
      // Microsoft Project has no project notebook to put one in (its project notes are one plain text on the summary
      // task, without topics, and the clone does not write notebooks to its files): refused, not silently lost
      const ops = Array.isArray(a.operations) ? a.operations : [];
      const pn = ops.findIndex((o: any) => o?.op === 'set_notebook' && (o.activity == null || o.activity === ''));
      if (pn >= 0 && (s.format === 'mspdi' || s.format === 'mpx')) return { ok: false, error: { code: 'unsupported_for_format', index: pn, op: ops[pn], format: s.format, message: `A project notebook cannot be kept in a ${s.format === 'mpx' ? 'MPX' : 'Microsoft Project XML'} file: Microsoft Project has no notebook topics, and its project notes do not map onto a P6 notebook.`, hint: 'Nothing was changed. Save the project as XER or P6 XML (save with format xer or p6xml), open that, and set the notebook there; or put the text on an activity notebook.' } };
      // an LOB plan's activities: their structure is the plan's (lob_edit), progress and the rest are free
      // a select's activities checked one by one (link_activities and renumber_activities included)
      const lobRefusal = lobGuard(s.db, ops.some((o: any) => o?.select !== undefined) ? expandSelects(s.db, ops) : ops);
      if (lobRefusal) return { ok: false, error: { code: 'op_failed', message: lobRefusal, hint: lobHint() } };
      let r!: ReturnType<typeof applyOps>;
      try { change(s, ctx.caller, 'Edit', (d) => { r = applyOps(d, a.operations, { hoursPerDay: s.hpd, calendarDays: true, strictFields: true }); if (!r.ok) throw new Error('refused'); }); }
      catch (e) { if (r && !r.ok) return { ok: false, error: { code: 'op_failed', ...r.error, hint: 'Fix that operation (the message says what is wrong) and send the list again; nothing was changed.' } }; throw e; }
      s.history[s.history.length - 1].label = `Edit (${r.applied} operation${r.applied === 1 ? '' : 's'})`;
      const { warnings: opWarnings, ...applied } = r as typeof r & { warnings?: string[] };
      const { stale, ...confirmed } = confirmChanges(s);
      const notes = tidyNotes([...(opWarnings ?? []), ...stale]);
      // each operation's result, by the list rule (item 26, rule 3): the first 25, results_total, the whole answer in a file
      return listedAnswer('edit', { ...applied, ...confirmed, ...(notes.length ? { notes } : {}) }, ['results']);
    }
    case 'evaluate': {
      let options: ReturnType<typeof parseScheduleOptions> = {};
      if (a.options != null) { try { options = parseScheduleOptions(a.options, (m) => { throw new Error(m); }, s.hpd); } catch (e) { fail('bad_input', (e as Error).message, `Options: ${SCHEDULE_OPTIONS_GUIDE}.`); } }
      if (a.overrides != null && !Array.isArray(a.overrides)) fail('bad_input', `"overrides" must be a list of edit operations; received ${typeof a.overrides === 'object' ? `an object with the keys ${Object.keys(a.overrides).map((k) => `"${k}"`).join(', ') || '(none)'}` : `${typeof a.overrides} ${JSON.stringify(a.overrides)}`}.`, 'e.g. [{"op":"update_activity","id":"A1000","duration_days":15}]');
      const ev = evaluate(s.db, a.project != null && a.project !== '' ? projectIds(s.db, a.project) : allIds(s.db), { overrides: a.overrides ?? [], options, dataDate: dd(a.data_date) ?? undefined, hoursPerDay: s.hpd });
      if (!ev.ok) return ev;
      const evDates = dataDateUsedNotes(s.db.tables.PROJECT.rows.filter((p: Record<string, string>) => (a.project != null && a.project !== '' ? projectIds(s.db, a.project) : allIds(s.db)).includes(p.proj_id))); // (the data date the run used, when it is the planned start)
      if (evDates.length) ev.notes = [...evDates, ...(ev.notes ?? [])];
      // the answer lists 25 (LISTED) changed activities, changed_total says how many there are; the files hold every one
      if (a.export == null) return { ...ev, changed: ev.changed.slice(0, LISTED) };
      // (one row per field that changed; an added activity's fields come from nothing, a deleted one is a row of its own)
      const evRows = (ev.changed as { id: string; [k: string]: unknown }[]).flatMap((c) => (c.deleted ? [{ id: c.id, change: 'deleted' }] : Object.entries(c).filter(([, v]) => Array.isArray(v)).map(([field, v]) => ({ id: c.id, change: c.added ? 'added' : 'changed', field, before: (v as unknown[])[0], after: (v as unknown[])[1] }))));
      return { ...ev, changed: ev.changed.slice(0, LISTED), exported: exportResult('evaluate', a.export, ev, [
        { name: 'changed', columns: ['id', 'change', 'field', 'before', 'after'], rows: evRows },
        { name: 'critical_changes', columns: ['id', 'change'], rows: [...ev.became_critical.map((id: string) => ({ id, change: 'became_critical' })), ...ev.no_longer_critical.map((id: string) => ({ id, change: 'no_longer_critical' }))] },
      ], writeOutWith, exportOf(a)) };
    }
    case 'list_tables': { let ids: string[] | null; try { ids = projectFilter(s.db, a.project); } catch (e) { return fail('bad_input', (e as Error).message, 'Leave project out for every table and project.'); } return { tables: listTables(s.db, ids) }; }
    case 'read_table': {
      // (no table: the tables the file holds, as list_tables gave them — item 29.4)
      if (a.table == null || a.table === '') { let ids: string[] | null; try { ids = projectFilter(s.db, a.project); } catch (e) { return fail('bad_input', (e as Error).message, 'Leave project out for every table and project.'); } return { tables: listTables(s.db, ids) }; }
      if (typeof a.table !== 'string') fail('bad_input', 'table must be the name of a table.', 'Leave table out for the list of the tables.');
      try { return readTable(s.db, a.table, projectFilter(s.db, a.project), { offset: countArg(a.offset, 'offset'), limit: countArg(a.limit, 'limit', { min: 1 }), columns: Array.isArray(a.columns) ? a.columns.map(String) : undefined }); }
      catch (e) { if (e instanceof RangeError) return fail('bad_input', e.message, 'read_table with no table gives the tables and their columns.'); throw e; }
    }
    case 'activity_table': if (FILTERS.some((k) => a[k] != null && a[k] !== '')) {
      // the activities a filter finds (item 29.4: find_activities and critical_path are this table, filtered), in its sort order (default: start)
      if (a.of != null && a.of !== 'activities') fail('bad_input', 'The filters find activities: leave of out (or of: activities).', 'Filter the activities, or read of: assignments / codes whole.');
      const f = runTool('find_activities', { ...Object.fromEntries(FILTERS.map((k) => [k, a[k]])), ...(a.project != null && a.project !== '' ? { project: a.project } : {}), [ROWS]: true }, s.db, makeCtx(s.db, { hoursPerDay: s.hpd }), [], s.hpd, true) as { rows?: Row[]; longest_path_flags_present?: boolean; error?: string };
      if (f.error) fail('bad_input', f.error.replace(/^Refused: /, ''), 'Fix that filter and call again.');
      const tbl = activityTable(s.db, a.project != null && a.project !== '' ? projectIds(s.db, a.project) : allIds(s.db), { offset: countArg(a.offset, 'offset'), limit: countArg(a.limit, 'limit', { min: 1 }), names: a.names === true, hoursPerDay: s.hpd, only: f.rows ?? [] });
      // (critical: a project with no data date and no start has no critical path to give, as critical_path said)
      const critNotes = () => { const ids = a.project != null && a.project !== '' ? projectIds(s.db, a.project) : allIds(s.db); const projs = s.db.tables.PROJECT.rows.filter((p) => ids.includes(p.proj_id)); return [...dataDateGaps(projs, '', 'data_date', false), ...savedDatesNotes(s, a.project)]; };
      return { ...tbl, ...(a.critical === true ? { longest_path_flags_present: f.longest_path_flags_present, ...(() => { const n = critNotes(); return n.length ? { notes: n } : {}; })() } : {}) };
    }
      if (a.of === 'assignments' || a.of === 'codes') return linkTable(s.db, a.project != null && a.project !== '' ? projectIds(s.db, a.project) : allIds(s.db), a.of, { offset: countArg(a.offset, 'offset'), limit: countArg(a.limit, 'limit', { min: 1 }), hoursPerDay: s.hpd });
      if (a.of != null && a.of !== 'activities') fail('bad_input', 'of must be activities, assignments or codes.', 'Leave it out for the activities.');
      return activityTable(s.db, a.project != null && a.project !== '' ? projectIds(s.db, a.project) : allIds(s.db), { offset: countArg(a.offset, 'offset'), limit: countArg(a.limit, 'limit', { min: 1 }), names: a.names === true, hoursPerDay: s.hpd });
    case 'schedule': {
      const t = dd(a.data_date);
      let over: ReturnType<typeof parseScheduleOptions> = {};
      if (a.options != null) { if (typeof a.options !== 'object') fail('bad_input', '"options" must be an object.', SCHEDULE_OPTIONS_GUIDE); try { over = parseScheduleOptions(a.options, (m) => { throw new Error(m); }, s.hpd); } catch (e) { fail('bad_input', (e as Error).message, `Options: ${SCHEDULE_OPTIONS_GUIDE}.`); } }
      if (a.break_loops === true) over.breakLoops = true;
      const only = a.project != null && a.project !== '' ? projectIds(s.db, a.project)[0] : null;
      // Schedule Options "Level resources during scheduling": true levels with the settings the project stores, an object with those options of the level_resources tool
      const lr = a.level_resources;
      const levelWith: LevelOptions | null = lr == null || lr === false ? null : lr === true ? {} : typeof lr === 'object' && !Array.isArray(lr) ? levelOptions(lr as Record<string, unknown>, s, true) : fail('bad_input', 'level_resources must be true, false or the options of a leveling.', 'true levels the resources after the calculation with the leveling settings the project stores; {within_float: true, ...} gives options of the level_resources tool for this run.');
      await checkpoint(ctx);
      // a project read from Microsoft Project XML in which nothing that drives the dates changed keeps Microsoft
      // Project's own dates: F9 leaves it alone (a new data date for it is a change)
      const name = (id: string) => s.db.tables.PROJECT.rows.find((p) => p.proj_id === id)!.proj_short_name;
      const keptMsp = allIds(s.db).filter((id) => (t == null || (only != null && id !== only)) && mspUntouched(s.db, id) === true);
      const todo = allIds(s.db).filter((id) => !keptMsp.includes(id));
      const kept = keptMsp.length ? { kept_msp_dates: keptMsp.map(name) } : {}, keptNote = keptMsp.length ? [`Not rescheduled: ${keptDatesText(s.db, keptMsp)}, as nothing that drives them changed.`] : [];
      if (!todo.length) {
        // the same answer shape as a real F9, from the dates Microsoft Project wrote
        const ids = new Set(keptMsp), tasks = (s.db.tables.TASK?.rows ?? []).filter((x) => ids.has(x.proj_id));
        const finish = tasks.reduce((m, x) => Math.max(m, parseP6Date(x.act_end_date || x.reend_date || x.early_end_date || x.target_end_date) ?? -Infinity), -Infinity);
        const dataDate = minOf(keptMsp.map((id) => parseP6Date(s.db.tables.PROJECT.rows.find((p) => p.proj_id === id)!.last_recalc_date) ?? Infinity));
        // (level_resources: the leveling is asked for whether or not the dates were calculated again)
        const lv = levelWith ? change(s, ctx.caller, 'Level Resources', (d) => levelAnswer(levelResources(d, keptMsp, levelWith), s.hpd, d, levelWith)) : undefined;
        return { ok: true, ...kept, loops: [], data_date: iso(dataDate), finish: iso(finish), stats: { activities: tasks.length, dataDate: iso(dataDate), finish: iso(Number.isFinite(finish) ? finish : null), kept_msp_dates: true }, ...(lv ? { leveling: { ...lv, notes: undefined } } : {}), notes: [...keptNote, ...(lv ? lv.notes.filter((n) => n !== scheduleRemovesLeveling) : [])] };
      }
      const was = s.dirty;
      let leveling: ReturnType<typeof levelAnswer> | undefined;
      const res = change(s, ctx.caller, 'Schedule', (d) => {
        // with "project" the data date moves on that project only; the others schedule on their own
        if (only && t != null) d.tables.PROJECT.rows.find((p) => p.proj_id === only)!.last_recalc_date = formatP6Date(t);
        const x = scheduleWithLob(d, todo, s.hpd, { ...over, ...(t != null && !only ? { dataDate: t } : {}) }, lobSidecars.get(s.handle)).schedule; if (x.ok) syncAssignmentDates(d);
        // Schedule Options "Level resources during scheduling": the leveling follows the calculation, with the settings the project stores
        // (it follows this run's calculation: the schedule options given for the run are the leveling's too)
        if (x.ok && levelWith) leveling = levelAnswer(levelResources(d, todo, { ...levelWith, schedule: over }), s.hpd, d, levelWith);
        return x;
      });
      if (!res.ok) { dropLast(s); return { ok: false, loops: res.loops ?? [], error: { code: 'schedule_failed', ...(res.findings.some((f) => f.code === 'SCHED_NO_DATA_DATE') ? (() => { const w = res.findings.filter((f) => f.code === 'SCHED_NO_DATA_DATE').map((f) => splitRefusal(f.message)); return { message: `Refused: ${w.map((x) => x.wrong).join('; ')}.`, hint: `${cap(w[0].instead)}.` }; })() : { message: res.findings.filter((f) => f.severity === 'error').map((f) => f.message).join(' '), hint: res.loops?.length ? 'Not scheduled: the logic has loops (loops lists them); fix the logic, or call schedule with break_loops: true. Nothing was changed.' : 'Not scheduled: fix what the message names, then call schedule again. Nothing was changed.' }) } }; }
      const code = new Map((s.db.tables.TASK?.rows ?? []).map((x) => [x.task_id, x.task_code]));
      const loopInfo = { loops: res.loops ?? [], ...(over.breakLoops ? { broken_links: (res.broken ?? []).map((x) => ({ pred: code.get(x.pred_task_id) ?? x.pred_task_id, succ: code.get(x.task_id) ?? x.task_id, type: (x.pred_type || 'PR_FS').slice(3) })) } : {}) };
      try { await checkpoint(ctx); } catch (e) { dropLast(s); s.dirty = was; throw e; }
      // F9 on a project from Microsoft Project XML: say which of Microsoft Project's dates the clone's schedule replaced
      const fromMsp = todo.filter((id) => mspUntouched(s.db, id) !== null);
      const mspChanged = fromMsp.length ? { msp_dates_changed: Object.fromEntries(fromMsp.map((id) => [name(id), mspDateChanges(s.db, id)])) } : {};
      // the log is the one home of every list of activities (statistics are the answer's `stats`, in dates); `warnings` says each kind once, with its count and where the list is
      // every activity of each section; the answer cuts each section's list to the first 25 with its total, the whole log in a file (item 26, rule 3)
      const report = scheduleLogReport(s.db, todo, res, 0);
      const { statistics: _stats, ...logWhole } = report;
      const logOnly = listedAnswer('schedule_log', logWhole, ['activities']);
      const ownDates = Object.fromEntries(todo.map((id) => [name(id), iso(res.projects[id]?.dataDate)]));
      const differ = new Set(Object.values(ownDates)).size > 1;
      const fileRows = (s.db.tables.TASK?.rows ?? []).filter((x) => todo.includes(x.proj_id)).length, rowsMerged = Math.max(0, fileRows - res.stats.activities);
      return { ok: true, ...kept, ...mspChanged, ...loopInfo, ...(only ? { project: s.db.tables.PROJECT.rows.find((p) => p.proj_id === only)!.proj_short_name } : {}), data_date: iso(only ? res.projects[only].dataDate : res.stats.dataDate), ...(differ ? { data_dates: ownDates } : {}), finish: iso(res.stats.finish), stats: { ...res.stats, finish: iso(res.stats.finish), dataDate: iso(res.stats.dataDate) }, log: a.log === false ? undefined : logOnly, ...(leveling ? { leveling: { ...leveling, notes: undefined } } : {}), notes: [...keptNote, ...(differ ? [differentDatesNote(ownDates, 'each project\u2019s own date')!] : []), ...(rowsMerged ? duplicateRowNotes(s.db, todo, 'scheduled') : []), ...scheduleNotes(res), ...(leveling ? leveling.notes.filter((n) => n !== scheduleRemovesLeveling) : [])] };
    }
    case 'update_progress': {
      const t = dd(a.data_date) ?? fail('bad_input', 'Give data_date.', 'The new data date, YYYY-MM-DD.');
      const nameOf = (d: Db, id: string) => d.tables.PROJECT.rows.find((p) => p.proj_id === id)!.proj_short_name;
      const res = change(s, ctx.caller, 'Update Progress', (d) => {
        const by = Object.fromEntries(allIds(d).map((id) => { const u = updateProgress(d, id, t); return [nameOf(d, id), { started: u.started, completed: u.completed, updated: u.updated, data_date: u.dataDate }]; }));
        const x = scheduleWithLob(d, allIds(d), s.hpd, { dataDate: t }, lobSidecars.get(s.handle)).schedule;
        if (x.ok) syncAssignmentDates(d);
        // the reschedule's findings, as schedule gives them: the log holds every list, the warnings say each kind once
        const report = x.ok ? scheduleLogReport(d, allIds(d), x, 0) : null;
        const { statistics: _st, ...logWhole } = report ?? { statistics: null };
        const logOnly = listedAnswer('update_progress_log', logWhole, ['activities']);
        return { ok: x.ok, data_date: iso(t), finish: iso(x.stats.finish), projects: by, ...(report ? { log: logOnly, notes: [...Object.entries(by).map(([proj, u]) => `Progress updated to data date ${formatP6Date(t).slice(0, 10)} in ${proj}: ${u.started} started, ${u.completed} completed, ${u.updated} updated.`), ...scheduleNotes(x)] } : {}), errors: x.findings.filter((f) => f.severity === 'error').map((f) => f.message) };
      });
      if (!res.ok) { dropLast(s); return { ok: false, error: { code: 'schedule_failed', message: res.errors.join(' '), hint: 'Progress not updated: scheduling failed; nothing was changed. Fix what the message names, then call schedule {update_progress: true} again.' } }; }
      const { errors: _e, ...answer } = res;
      return answer;
    }
    case 'import_file': {
      const action = String(a.action ?? '');
      if (!['new', 'replace', 'update', 'add_into'].includes(action)) fail('bad_input', 'action must be new, replace, update or add_into.', 'update: Update Existing Project (matched objects updated, new ones added).');
      const data = importActions(a.data, IMPORT_DATA, ['update', 'keep', 'skip', 'remove_missing'] as const, 'data');
      for (const [t, x] of Object.entries(data)) if (x === 'remove_missing' && !REMOVABLE.includes(t)) fail('bad_input', `remove_missing is for activities, relationships and assignments, not ${t}.`, 'Use update, keep or skip.');
      if (Object.keys(data).length && action !== 'update') fail('bad_input', 'data actions apply to action: update.', 'Leave data out, or use action update.');
      const dict = importActions(a.dictionaries, IMPORT_DICT, ['keep', 'update', 'insert', 'skip'] as const, 'dictionaries');
      const target = action === 'new' ? undefined : projectOf(s.db, a.project, 'This file');
      if (target?._baseline_of) fail('bad_input', `${target.proj_short_name} is a baseline.`, 'Import into the project itself.');
      const { db: src, release, asGiven, asGivenNote } = await readOther(a, 'import');
      try {
        const theirs = (src.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of);
        const from = a.from_project != null ? [projectOf(src, a.from_project, 'The file')] : action === 'new' ? theirs : [projectOf(src, undefined, 'The file')];
        let wbsId: string | undefined;
        if (action === 'add_into' && a.wbs != null) {
          const ws = (s.db.tables.PROJWBS?.rows ?? []).filter((w) => w.proj_id === target!.proj_id && w.wbs_short_name === String(a.wbs));
          if (ws.length !== 1) fail('bad_input', ws.length ? `More than one WBS of code ${a.wbs}.` : `No WBS ${a.wbs} in ${target!.proj_short_name}.`, 'project_summary {wbs} lists the WBS codes.');
          wbsId = ws[0].wbs_id;
        }
        const plan: ImportPlan = { projects: from.map((p) => ({ srcProjId: p.proj_id, action: action as ProjectAction, targetProjId: target?.proj_id, wbsId })), dict, data };
        if (action === 'new') for (const b of (src.tables.PROJECT?.rows ?? []).filter((p) => p._baseline_of && from.some((f) => f.proj_id === p._baseline_of))) plan.projects.push({ srcProjId: b.proj_id, action: 'new' }); // their baselines come with them
        const run = (d: Db) => { const r = importIntoDb(d, src, plan); return { projects: r.projIds.map((id) => d.tables.PROJECT.rows.find((p) => p.proj_id === id)?.proj_short_name), counts: r.counts, notes: [...(asGivenNote ? [asGivenNote] : []), ...r.findings.map((f) => f.message)] }; };
        if (a.dry_run === true) { let out!: ReturnType<typeof run>; const j = record(s.db, (d) => { out = run(d); }); rollback(j); return { dry_run: true, ...out, ...(asGiven ? { file_as_given: asGiven } : {}) }; }
        const out = change(s, ctx.caller, `Import (${action})`, run);
        regrow(s); // what the project now holds with the imported rows
        return { ...out, ...(asGiven ? { file_as_given: asGiven } : {}) };
      } finally { release(); }
    }
    case 'transfer_progress': {
      const by = String(a.match ?? 'activity_id') as MatchBy;
      if (!['activity_id', 'name', 'code', 'udf', 'pairs'].includes(by)) fail('bad_input', 'match must be activity_id, name, code, udf or pairs.', 'activity_id when both schedules share Activity IDs.');
      if (by === 'code' && !a.code_type) fail('bad_input', 'match code needs code_type.', 'The activity code type whose value names their activity.');
      if (by === 'udf' && !a.udf) fail('bad_input', 'match udf needs udf.', 'The activity UDF whose value names their activity.');
      if (by === 'pairs' && !Array.isArray(a.pairs)) fail('bad_input', 'match pairs needs pairs: [{from, to}].', 'from: their Activity ID; to: this project\'s.');
      const include = a.include == null ? undefined : typeof a.include === 'object' ? a.include : fail('bad_input', 'include must be {part: true|false}.', `Parts: ${PARTS.join(', ')}.`);
      for (const k of Object.keys(include ?? {})) if (!(PARTS as readonly string[]).includes(k)) fail('bad_input', `include: unknown part "${k}".`, `Parts: ${PARTS.join(', ')}.`);
      if (a.costs != null && a.costs !== 'recompute' && a.costs !== 'copy') fail('bad_input', 'costs must be recompute or copy.', 'recompute: this project\'s own rates.');
      if (a.data_date != null && a.data_date !== 'from' && !dd(a.data_date)) fail('bad_input', 'data_date must be "from" or a date.', 'e.g. "from" or 2026-03-02.');
      const target = projectOf(s.db, a.project, 'This file');
      if (target._baseline_of) fail('bad_input', `${target.proj_short_name} is a baseline.`, 'Transfer onto the project itself.');
      const { db: src, release, asGiven, asGivenNote } = await readOther(a, 'transfer progress from');
      try {
        const from = a.from_project != null ? [projectOf(src, a.from_project, 'Their file')] : (src.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of);
        const spec: TransferSpec = { from: src, fromProjIds: from.map((p) => p.proj_id), toProjId: target.proj_id, by, codeType: a.code_type, fromCodeType: a.from_code_type, udf: a.udf, fromUdf: a.from_udf, pairs: a.pairs?.map((x: any) => ({ from: String(x?.from ?? ''), to: String(x?.to ?? '') })), include, costs: a.costs, addAssignments: a.add_assignments === true, dataDate: a.data_date == null ? undefined : String(a.data_date) };
        const run = (d: Db) => { const r = transferProgress(d, spec); if ('error' in r) throw new ToolError('bad_input', r.error, 'Check the match options (project_summary {dictionaries} lists code types and UDFs).'); return r; };
        // the answer sized for an agent: counts per changed field, and each list (the changes, every unmatched list) cut to the first 25
        // with its total, the whole answer in a file; thousands of activities stay a few kilobytes
        const brief = (r: ReturnType<typeof run>) => {
          // each changed field by P6's name, with the value a person reads: a status by its word, the remaining duration in days of the activity's calendar, percentages and units as numbers
          const mine = new Map((s.db.tables.TASK?.rows ?? []).filter((t) => t.proj_id === target.proj_id).map((t) => [t.task_code, t])), dh = dayHours(s.db, s.hpd, true);
          const said = (id: string, f: string, v: string): string | number | null => (v === '' ? null : f === 'status_code' ? STATUS_WORDS[v] ?? v : f === 'remain_drtn_hr_cnt' ? Math.round((Number(v) / (mine.get(id) ? dh.task(mine.get(id)!) : s.hpd)) * 100) / 100 : /_qty$|_pct$/.test(f) ? Number(v) : v);
          const named = r.changes.map((c) => ({ id: c.id, from: c.from, changed: Object.fromEntries(Object.entries(c.changed).map(([f, [was, now]]) => [PROGRESS_FIELDS[f] ?? f, [said(c.id, f, was), said(c.id, f, now)]])) }));
          const fields: Record<string, number> = {};
          for (const c of named) for (const f of Object.keys(c.changed)) fields[f] = (fields[f] ?? 0) + 1;
          // every list whole here; the answer cuts each to the first 25 with its total, the whole answer in a file (item 26, rule 3)
          return listedAnswer('transfer_progress', { ...r, changed_fields: fields, changes: named }, TRANSFER_LISTS);
        };
        if (a.dry_run === true) { let out!: ReturnType<typeof run>; const j = record(s.db, (d) => { out = run(d); }); rollback(j); return { dry_run: true, ...brief(out), ...(asGiven ? { file_as_given: asGiven } : {}) }; }
        return { ...brief(change(s, ctx.caller, 'Transfer Progress', run)), ...(asGiven ? { file_as_given: asGiven } : {}) };
      } finally { release(); }
    }
    case 'level_resources': {
      const opts = levelOptions(a, s);
      // (a dry run leveled nothing, so there is no leveling for schedule to remove)
      const answer = (r: ReturnType<typeof levelResources>, d: Db) => { const x = levelAnswer(r, s.hpd, d, opts); return noEmptyNotes(a.dry_run === true ? { ...x, notes: x.notes.filter((n) => n !== scheduleRemovesLeveling) } : x); };
      // (leveling for real has changed the project before the export is written: a failure to write it is said beside the result)
      const levelOut = <T extends ReturnType<typeof answer>>(r: T) => {
        if (a.export == null) return r;
        const withProject = r.moved.some((m) => 'project' in m) || r.cannot_be_leveled.some((m) => 'project' in m);
        const make = () => exportResult('level_resources', a.export, r, [
          { name: 'moved', columns: ['id', ...(withProject ? ['project'] : []), 'from', 'start', 'finish', 'delayed_by'], rows: r.moved },
          { name: 'cannot_be_leveled', columns: ['id', ...(withProject ? ['project'] : []), 'why'], rows: r.cannot_be_leveled },
          { name: 'peaks', columns: ['resource', 'peak', 'limit', 'day', 'overallocated'], rows: r.peaks },
        ], writeOutWith, { name: a.export_name });
        return { ...r, ...(a.dry_run === true ? { exported: make() } : exportAfterChange(make)) };
      };
      // what stops a leveling (a loop in the logic, activities with no dates, a schedule that cannot be calculated): refused, nothing changed
      let refused: string | undefined;
      const run = (d: Db) => { const r = levelResources(d, allIds(d), opts); refused = r.refused; return answer(r, d); };
      // (a project that keeps Microsoft Project's dates is not calculated again by a plain schedule: the call that does is said)
      const keptByMsp = allIds(s.db).filter((id) => mspUntouched(s.db, id) === true);
      const nothing = () => `Nothing was changed.${refused && /not what the calculation gives/.test(refused) && keptByMsp.length ? ` ${keptDatesText(s.db, keptByMsp)}, which a plain schedule leaves alone: schedule with data_date calculates ${keptByMsp.length === 1 ? 'it' : 'them'} again.` : ''}`;
      if (a.dry_run === true) { let out!: ReturnType<typeof answer>; const j = record(s.db, (d) => { out = run(d); }); rollback(j); if (refused) fail('level_failed', refused, nothing()); return levelOut({ dry_run: true, ...out }); }
      const done = change(s, ctx.caller, 'Level Resources', run);
      if (refused) { dropLast(s); fail('level_failed', refused, nothing()); }
      return levelOut(done);
    }
    case 'monte_carlo': {
      // a project leveled (its activities' Finish later than the schedule's): each iteration is scheduled from the logic without the resources' limits,
      // so the deterministic finish and the percentiles are the unleveled ones; said, with the leveled finish (Primavera Risk Analysis levels each
      // iteration only when "Resource level after each iteration" is set, which this run does not do)
      const leveledLater = (): string[] => {
        const mine = new Set(projectIds(s.db, a.project));
        const T = (s.db.tables.TASK?.rows ?? []).filter((t) => mine.has(t.proj_id) && t.task_type !== 'TT_WBS' && !t.act_end_date);
        const fin = T.map((t) => String(t.reend_date || '')).filter(Boolean).sort().at(-1), early = T.map((t) => String(t.early_end_date || '')).filter(Boolean).sort().at(-1);
        return fin && early && fin > early ? [`The project is leveled: its activities finish at ${fin} as leveled, later than the ${early} the schedule gives without the resources' limits. Each iteration is scheduled from the logic without those limits (no leveling in the iterations), so the deterministic finish and the percentiles are the unleveled ones; level: true levels each iteration (see the time it takes).`] : [];
      };
      if (a.resume != null && (typeof a.resume !== 'string' || !a.resume.trim())) fail('bad_input', 'resume must be the path a stopped monte_carlo answered.', 'Pass that path exactly as given, or leave resume out to start over.');
      const ids = projectIds(s.db, a.project);
      // the iterations, refused before any run when not a whole number of 10 or more (and, in withWorkingSet, when they do not fit)
      const { iterations, bySize } = monteCarloCounts(a, runActivities(s, a));
      // default estimates only for this run: applied in a journal and rolled back afterwards
      const j = a.default_estimates ? record(s.db, (d) => { defaultEstimates(d, ids, numArg(a.default_estimates.min_pct, 'default_estimates.min_pct', { min: 0 }) ?? 90, numArg(a.default_estimates.max_pct, 'default_estimates.max_pct', { min: 0 }) ?? 125, distOf(a.default_estimates.dist), true); }) : null;
      try {
        const mc = monteCarloInputs(s, ids, a);
        let last = 0;
        // the time left, from the pace of this call's iterations so far (a resumed run's kept ones are not timed): what the agent tells the user
        let first = -1, tFirst = 0;
        const timeLeft = (i: number): string => {
          if (first < 0) { first = i; tFirst = Date.now(); return ''; }
          const per = (Date.now() - tFirst) / Math.max(1, i - first), left = (iterations - i) * per / 60000;
          return i >= iterations ? '' : left >= 1 ? `, about ${left >= 90 ? `${Math.round(left / 6) / 10} hours` : `${Math.round(left)} minutes`} left` : ', under a minute left';
        };
        // every iteration is kept as it finishes (keptRuns.ts); in a compute worker the file's path goes out first, so the answer of a
        // worker that was ended names it
        // (one run at a time on a kept file: a second is refused as run_busy, naming the job that holds it)
        // (the iterations asked go out first: an ended worker's answer says them, whatever the count was made from)
        ctx.keep?.({ iterations_requested: iterations });
        const store = new IterationFile(a.resume ?? null, ctx.claim ?? claimHere(() => ctx.job?.id), ctx.keep ? (path) => ctx.keep!({ resume: path }) : undefined);
        const r = await runMonteCarlo(s.db, ids, { iterations, seed: countArg(a.seed, 'seed'), riskEvents: a.risk_events === 'post' || a.risk_events === 'off' ? a.risk_events : 'pre', signal: ctx.signal, ...mc, store, samples: true, ...(a.level === true ? { level: true } : {}), ...(ctx.keep ? { onIteration: (f: number) => ctx.keep!(f) } : {}),
          // AGREED LIMIT (owner, 2026-11-28): 250 ms — Monte Carlo progress at most every 250 ms (the last iteration always) — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement.
          onProgress: (i) => { const line = `${i} of ${iterations} iterations${timeLeft(i)}`; if (ctx.job) ctx.job.progress = line; const now = Date.now(); if (i === iterations || now - last > 250) { last = now; ctx.progress?.(i, iterations, line); } } }).finally(() => store.release());
        const wd = (x: number) => Math.round(x * 100) / 100;
        // the finishes counted in bins of width w from lo (the last bin takes the latest finish)
        const bins = (lo: number, w: number, n: number) => {
          const hist = Array.from({ length: n }, (_, i) => ({ start: iso(lo + i * w), end: iso(lo + (i + 1) * w), count: 0, cum_pct: 0 }));
          for (const t of r.finishSamples) hist[Math.min(n - 1, Math.floor((t - lo) / w))].count++;
          let acc = 0; for (const b of hist) { acc += b.count; b.cum_pct = Math.round((acc / r.finishSamples.length) * 1000) / 10; }
          return hist;
        };
        const lo = r.min, hi = r.max;
        // the chart: MC_BARS equal date bars from the earliest to the latest finish (the desktop screens, config.screens, read the engine's own whole-day bins)
        // (every run finishing at the same moment leaves no range to divide: one bar holds all the runs, and histogram_note says so)
        const oneMoment = lo === hi;
        const noVariation = !(r.sensitivity.length || r.events.length);
        const hist = config.screens ? r.histogram.map((b) => ({ start: iso(b.start), end: iso(b.end), count: b.count, cum_pct: b.cumPct })) : oneMoment ? [{ start: iso(lo), end: iso(hi), count: r.finishSamples.length, cum_pct: 100 }] : bins(lo, (hi - lo) / MC_BARS, MC_BARS);
        // more than one project in the run: an Activity ID can be in several, so each row names its project (as the other answers do)
        const multi = ids.length > 1, projOfTask = new Map<string, string>();
        if (multi) { const pn = new Map((s.db.tables.PROJECT?.rows ?? []).map((p) => [p.proj_id, p.proj_short_name as string])); const mine = new Set(ids); for (const t of s.db.tables.TASK?.rows ?? []) if (mine.has(t.proj_id)) projOfTask.set(t.task_id, pn.get(t.proj_id)!); }
        const named = (taskId: string) => (multi ? { project: projOfTask.get(taskId) } : {});
        const milestones = r.milestones.map((m) => ({ id: m.code, ...named(m.taskId), name: m.name, deterministic: iso(m.deterministic), P10: iso(m.P10), P50: iso(m.P50), P80: iso(m.P80), P90: iso(m.P90) }));
        // an activity's row as the export's criticality table has it (the answer lists the first `top`, the export all): the Risks window's grid reads it whole
        const criticalityRow = (x: (typeof r.activities)[number], exact = false) => ({ id: x.code, ...named(x.taskId), name: x.name, milestone: x.milestone, critical_pct: exact ? x.criticality : Math.round(x.criticality * 100) / 100, deterministic_finish: iso(x.deterministicFinish), mean_finish: iso(x.meanFinish), p50_finish: iso(x.p50Finish), p80_finish: iso(x.p80Finish), sensitivity: x.sensitivity, min_remaining_hours: x.minDur, mean_remaining_hours: x.meanDur, max_remaining_hours: x.maxDur });
        const criticality = r.activities.map((x) => criticalityRow(x, a.exact === true));
        // the S-curve: a point for each distinct finish date, with the share of runs finished by then (the files hold all of them; the answer lists
        // LISTED of them, spread evenly from the first to the last, with cumulative_total beside; the desktop screens get the engine's own thinned curve)
        const sortedFin = Float64Array.from(r.finishSamples).sort();
        const fullCurve: { finish: string | null; cum_pct: number }[] = [];
        for (let i = 0; i < sortedFin.length; i++) if (i + 1 === sortedFin.length || sortedFin[i + 1] !== sortedFin[i]) fullCurve.push({ finish: iso(sortedFin[i]), cum_pct: (100 * (i + 1)) / sortedFin.length });
        const cumulative = config.screens ? r.cumulative.map((p) => ({ finish: iso(p.t), cum_pct: p.pct })) : evenly(fullCurve, LISTED);
        const sensitivity = r.sensitivity.map((x) => ({ id: x.code, ...named(x.taskId), name: x.name, correlation: a.exact === true ? x.rho : Math.round(x.rho * 100) / 100 }));
        // the lists are cut to LISTED (the desktop screens read them whole) and say how many there are
        const listed = (key: string, list: unknown[]) => (config.screens ? { [key]: list } : { [key]: list.slice(0, LISTED), [`${key}_total`]: list.length });
        // exact counts from the full activities list (never from the rows listed): critical in every run (100%) and in at least one run (above 0)
        const criticalCounts = { critical_in_every_run: r.activities.filter((x) => x.criticality === 100).length, critical_in_any_run: r.activities.filter((x) => x.criticality > 0).length };
        const answer = {
          iterations: r.iterations, seed: r.seed, elapsed_seconds: Math.round(r.elapsedMs / 100) / 10, data_date: iso(r.dataDate),
          deterministic_finish: iso(r.deterministicFinish), chance_of_meeting_deterministic: Math.round(r.probDeterministic * 1000) / 10,
          finish: { P10: iso(r.percentiles.P10), P50: iso(r.percentiles.P50), P80: iso(r.percentiles.P80), P90: iso(r.percentiles.P90), mean: iso(r.mean), min: iso(r.min), max: iso(r.max), std_dev_days: Math.round(r.stdDevDays * 10) / 10 },
          finish_bands: Object.fromEntries((['P10', 'P50', 'P80', 'P90'] as const).map((k) => [k, { from: iso(r.percentileBands[k][0]), to: iso(r.percentileBands[k][1]) }])),
          ...(r.leveled ? { leveled: true } : {}),
          ...(bySize ? { iterations_by_size: `${iterations.toLocaleString('en-US')} iterations: the levelled default for ${runActivities(s, a).toLocaleString('en-US')} activities (pass iterations for more; four times as many halve the bands)` } : {}),
          histogram: hist, cumulative, ...(config.screens ? {} : { cumulative_total: fullCurve.length }),
          // exact: true (the screens pass it): the engine's own figures, not rounded, in its own units (the rows above carry theirs too: critical_pct, correlation)
          ...(a.exact === true ? { exact: { std_dev_days: r.stdDevDays, prob_deterministic: r.probDeterministic, ...(r.probDeadline != null ? { prob_deadline: r.probDeadline } : {}), risk_events: r.risks.map((x) => ({ id: x.code, probability: x.probability, hours: x.hours, triggered_pct: x.triggeredPct })), events: r.events.map((x) => ({ name: x.name, probability: x.probability, triggered_pct: x.triggeredPct })) } } : {}),
          ...listed('milestones', milestones), ...listed('criticality', criticality), ...criticalCounts, ...listed('sensitivity', sensitivity),
          risk_events: r.risks.map((x) => ({ id: x.code, name: x.name, probability_pct: Math.round(x.probability * 1000) / 10, impact_days: Math.round((x.hours / s.hpd) * 10) / 10, activities: x.activities, triggered_pct: Math.round(x.triggeredPct * 10) / 10 })),
          working_days: { from: iso(r.days.from), hours_per_day: r.days.hoursPerDay, deterministic: wd(r.days.deterministic), mean: wd(r.days.mean), std: wd(r.days.std), min: wd(r.days.min), max: wd(r.days.max), P10: wd(r.days.P10), P50: wd(r.days.P50), P80: wd(r.days.P80), P90: wd(r.days.P90), sigma: r.days.sigma.map((x) => ({ k: x.k, days: wd(x.days), date: iso(x.date) })) },
          ...(r.probDeadline != null ? { deadline: { date: iso(mc.deadline!), probability_pct: Math.round(r.probDeadline * 1000) / 10 } } : {}),
          ...(r.events.length ? { events: r.events.map((x) => ({ name: x.name, probability_pct: Math.round(x.probability * 1000) / 10, triggered_pct: Math.round(x.triggeredPct * 10) / 10 })) } : {}),
          ...(r.partial ? { partial: true, stopped: r.partial.stopped, iterations_done: r.iterations, iterations_requested: r.partial.requested, ...(r.partial.error ? { error: r.partial.error } : {}), ...(r.partial.kept ? { resume: r.partial.kept } : {}) } : {}),
          ...(r.resumed ? { resumed_iterations: r.resumed } : {}),
          // kept iterations that did not check out (a power loss can leave zeros or old bytes), with every one after them: run again, said
          ...(r.redone ? { redone_iterations: r.redone } : {}),
          // a finished run removed its kept file: named, so a copy of it elsewhere (the platform's mirror of the outputs) goes too
          ...(!r.partial && !r.keptNote && store.path ? { parts_removed: keptPlace(store.path) } : {}),
          ...(r.partial ? { note: r.partial.error ? `Stopped after ${r.iterations} of ${r.partial.requested} iterations (${String(r.partial.error).replace(/\.$/, '')}): the result covers those only.` : cancelledAfter(r.iterations, r.partial.requested, 'iterations', false) } : {}),
          ...(() => { const mcProjs = s.db.tables.PROJECT.rows.filter((p: Record<string, string>) => ids.includes(p.proj_id)), differ = differentDatesNote(Object.fromEntries(mcProjs.map((p) => [p.proj_short_name, parseP6Date(p.last_recalc_date) != null ? p.last_recalc_date : null])), 'each project\u2019s own date'); const n = [...dataDateUsedNotes(mcProjs), ...(differ ? [differ] : []), ...(mc.sampler?.type === 'ratio_empirical' && mc.sampler.ratios.length < 10 ? [`sampler.ratios has ${mc.sampler.ratios.length} ratio${mc.sampler.ratios.length === 1 ? '' : 's'}, fewer than the 10 an empirical draw needs: every ratio was drawn from the sampler's normal (mean ${mc.sampler.normal?.mean ?? 1.12}, std ${mc.sampler.normal?.std ?? 0.28}).`] : []), ...(r.redone ? [`${r.redone} kept iteration${r.redone === 1 ? '' : 's'} did not check out (damaged) and ${r.redone === 1 ? 'was' : 'were'} run again.`] : []), ...(!r.partial && r.keptNote ? [r.keptNote] : []), ...(noVariation ? ['No spread: no activity has a three-point estimate and no risk event applies; set estimates with edit set_estimates or pass default_estimates.'] : []), ...(r.leveled ? [] : leveledLater())]; return n.length ? { notes: n } : {}; })(),
        };
        if (a.export == null) return answer;
        // the result files: every list whole, every iteration in the order it ran (a resumed run's kept ones first), the engine's own values
        const sm = r.samples!;
        const mileKey = r.milestones.map((m, j, all) => (all.findIndex((x) => x.code === m.code) === j ? `${m.code}_finish` : `${m.code}_finish_${j + 1}`));
        const pct = (x: number) => x * 100;
        const full = {
          ...answer,
          // (histogram: the answer's own bars, so a chart drawn from the file is the chart the answer shows)
          cumulative: fullCurve,
          milestones: r.milestones.map((m) => ({ id: m.code, ...named(m.taskId), name: m.name, deterministic: iso(m.deterministic), mean: iso(m.mean), P10: iso(m.P10), P50: iso(m.P50), P80: iso(m.P80), P90: iso(m.P90) })),
          criticality: r.activities.map((x) => criticalityRow(x, true)), // (exact; the answer's are to 2 decimals)
          sensitivity: r.sensitivity.map((x) => ({ id: x.code, ...named(x.taskId), name: x.name, correlation: x.rho })),
          risk_events: r.risks.map((x) => ({ id: x.code, name: x.name, probability_pct: pct(x.probability), impact_days: x.hours / s.hpd, activities: x.activities, triggered_pct: x.triggeredPct })),
          events: r.events.map((x) => ({ name: x.name, probability_pct: pct(x.probability), triggered_pct: x.triggeredPct })),
          percentiles: [
            ...(['P10', 'P50', 'P80', 'P90'] as const).flatMap((k) => [{ statistic: k, date: iso(r.percentiles[k]), working_days: r.days[k], value: null, unit: null },
              // (its 95% band, as finish_bands gives it)
              { statistic: `${k}_band_from`, date: iso(r.percentileBands[k][0]), working_days: null, value: null, unit: null }, { statistic: `${k}_band_to`, date: iso(r.percentileBands[k][1]), working_days: null, value: null, unit: null }]),
            { statistic: 'mean', date: iso(r.mean), working_days: r.days.mean, value: null, unit: null }, { statistic: 'min', date: iso(r.min), working_days: r.days.min, value: null, unit: null }, { statistic: 'max', date: iso(r.max), working_days: r.days.max, value: null, unit: null },
            { statistic: 'std_dev', date: null, working_days: r.days.std, value: r.stdDevDays, unit: 'calendar days' },
            { statistic: 'deterministic', date: iso(r.deterministicFinish), working_days: r.days.deterministic, value: null, unit: null },
            { statistic: 'prob_deterministic', date: iso(r.deterministicFinish), working_days: null, value: pct(r.probDeterministic), unit: '%' },
            ...(r.probDeadline != null ? [{ statistic: 'prob_deadline', date: iso(mc.deadline!), working_days: null, value: pct(r.probDeadline), unit: '%' }] : []),
          ],
          sigma: r.days.sigma.map((x) => ({ k: x.k, working_days: x.days, date: iso(x.date) })),
          samples: r.finishSamples.map((f, i) => ({ iteration: i + 1, finish: iso(f), finish_days: sm.finishDays[i], ...Object.fromEntries(mileKey.map((key, j) => [key, iso(sm.milestones[j][i])])) })),
        };
        const exp = exportResult('monte_carlo', a.export, full, [
          { name: 'iterations', columns: ['iteration', 'finish', 'finish_days', ...mileKey], rows: full.samples },
          { name: 'histogram', columns: ['start', 'end', 'count', 'cum_pct'], rows: full.histogram },
          { name: 'percentiles', columns: ['statistic', 'date', 'working_days', 'value', 'unit'], rows: full.percentiles },
          { name: 'sigma', columns: ['k', 'working_days', 'date'], rows: full.sigma },
          { name: 'cumulative', columns: ['finish', 'cum_pct'], rows: fullCurve },
          { name: 'criticality', columns: ['id', ...(multi ? ['project'] : []), 'name', 'milestone', 'critical_pct', 'deterministic_finish', 'mean_finish', 'p50_finish', 'p80_finish', 'sensitivity', 'min_remaining_hours', 'mean_remaining_hours', 'max_remaining_hours'], rows: full.criticality },
          { name: 'sensitivity', columns: ['id', ...(multi ? ['project'] : []), 'name', 'correlation'], rows: full.sensitivity },
          { name: 'milestones', columns: ['id', ...(multi ? ['project'] : []), 'name', 'deterministic', 'mean', 'P10', 'P50', 'P80', 'P90'], rows: full.milestones },
          { name: 'risk_events', columns: ['id', 'name', 'probability_pct', 'impact_days', 'activities', 'triggered_pct'], rows: full.risk_events },
          { name: 'events', columns: ['name', 'probability_pct', 'triggered_pct'], rows: full.events },
        ], writeOutWith, exportOf(a, { partial: !!r.partial }));
        // the notes of the two ranked lists, as the platform's own tool built them (mcNotes.ts): they name the CSV that holds every row, when it was written
        const csv = (table: string) => exp.files.find((f) => f.path.endsWith(`-${table}.csv`))?.path;
        const cNote = config.screens ? undefined : criticalityNote(criticality.length > LISTED ? LISTED : criticality.length, criticality.length, csv('criticality'));
        const sNote = config.screens ? undefined : sensitivityNote(Math.min(LISTED, sensitivity.length), sensitivity.length, csv('sensitivity'));
        return { ...answer, ...(cNote ? { criticality_note: cNote } : {}), ...(sNote ? { sensitivity_note: sNote } : {}), exported: exp };
      } catch (e) { if (ctx.signal.aborted) fail('cancelled', 'The Monte Carlo run was cancelled.', 'Start it again when needed.'); throw e; }
      finally { if (j) rollback(j); }
    }
    case 'validate': {
      const found = importChecks(s.db, [], s.format), all = brief(found, { all: true }), answer = brief(found, { fileNote: a.export != null }); // (the file is named by the result-file note of noteCuts)
      if (a.export == null) return answer;
      return { ...answer, exported: exportResult('validate', a.export, all, [{ name: 'findings', columns: ['severity', 'code', 'where', 'message'], rows: all.findings }], writeOutWith, exportOf(a)) };
    }
    case 'review': {
      // worked out with every activity listed: the answer shows LISTED (25) per check (examples_total says how many there are, examples_note where the file is), the result file all
      const full = reviewSchedule(s.db, { hoursPerDay: s.hpd, calendarDays: true, activities: a.export != null, ...(a.project != null && a.project !== '' ? { projIds: projectIds(s.db, a.project) } : {}) });
      // what a check could not assess, the data date the schedule put in and the saved dates that are not current are notes of the answer (said once, in `notes`), not a check's detail
      const noted = (c: { id: string; grade: string; detail?: string }) => !!c.detail && (c.grade === 'not_assessed' || c.id === 'invalid_dates' || c.id === 'saved_dates' || c.id === 'loops');
      const sentences = full.sentences ?? {}; delete full.sentences; // (each sentence of a check is a note of its own; the answer and its export carry the checks, not this list)
      const said = full.checks.filter(noted).flatMap((c) => (sentences[c.id]?.length ? sentences[c.id] : [c.detail!]));
      const answer = { ...full, checks: full.checks.map(({ activities: _a, ...c }) => { const { detail: _d, ...rest } = c; const k = noted(c) ? rest : c; return k.examples.length > LISTED ? { ...k, examples: k.examples.slice(0, LISTED), examples_total: k.examples.length } : k; }), ...(said.length ? { notes: said } : {}) };
      if (a.export == null) return answer;
      return { ...answer, exported: exportResult('review', a.export, full, [
        { name: 'checks', columns: ['id', 'title', 'grade', 'count', 'of', 'percent', 'limit', 'detail', 'examples_total'], rows: full.checks.map(({ examples: _e, activities: _a, ...c }) => c) },
        { name: 'activities', columns: ['check', 'id', 'name'], rows: full.checks.flatMap((c) => (c.activities ?? []).map((x) => ({ check: c.id, ...x }))) },
        { name: 'saved_dates', columns: ['message'], rows: (full.checks.find((c) => c.id === 'saved_dates')?.examples ?? []).map((message) => ({ message })) },
      ], writeOutWith, exportOf(a)) };
    }
    case 'undo': {
      if (a.any_caller) requireOwner(s, a.owner_key ?? fail('owner_key_required', 'any_caller undo needs the owner key.', 'Pass owner_key, or undo only your own changes.'), 'Undoing other callers\' changes');
      const r = undo(s, ctx.caller, !!a.any_caller);
      return r.undone ? { undone: r.undone, by: r.by, your_remaining_changes: s.history.filter((h) => h.caller === ctx.caller).length } : { undone: null, notes: [a.any_caller ? 'Nothing to undo.' : `You (${ctx.caller}) have no change to undo on this project.`, ...(s.undoDropped ? [`Undo keeps the last ${UNDO_DEPTH} changes of a project: ${s.undoDropped} older change${s.undoDropped === 1 ? ' is' : 's are'} no longer undoable.`] : [])] };
    }
    case 'redo': { const r = redo(s, ctx.caller); return r.redone ? r : { redone: null, notes: ['Nothing to redo.'] }; }
    case 'save': {
      requireOwner(s, a.owner_key, 'Saving');
      const path = a.path ? pathArg(a.path, 'path', 'write') : s.path ?? fail('bad_input', 'Give "path" (this project was created in memory).', 'Pass a file path inside the storage root.');
      if (a.repair === true) {
        const same = (x: string | null) => { if (!x) return false; try { return realpathSync(x) === realpathSync(path); } catch { return x === path; } };
        if (!a.path || same(s.path)) fail('bad_input', 'A repaired copy is a new file: it never overwrites the file the project was opened from.', 'Pass a new path for the repaired copy.');
      }
      if (!a.path && !a.overwrite) fail('confirm_overwrite', `Saving would overwrite ${path}.`, 'Pass overwrite: true, or a new path.');
      // the format from format, else from the path's extension; an extension that names none is refused, never written as an XER (item 26)
      const fromExt = /\.mpx$/i.test(path) ? 'mpx' : /\.xml$/i.test(path) ? 'p6xml' : /\.xer$/i.test(path) ? 'xer' : null;
      // a file only its own program writes: refused, with the format that program opens (item 61: Asta imports P6 XML with its baselines)
      if (/\.ppb?$/i.test(path) || /^ppb?$/i.test(String(a.format ?? ''))) fail('bad_input', a.format != null && !/^ppb?$/i.test(String(a.format)) ? `${basename(path)} ends in the extension of Asta Powerproject's own files, which only Asta writes: a ${String(a.format)} file saved under it would be taken for one.` : `The clone does not write Asta Powerproject files (${basename(path)}): only Asta writes them.`, 'Save as P6 XML (a path ending .xml), which Asta Powerproject imports with its baselines, or as Microsoft Project XML (format: "mspdi"); the user saves it as .pp in Asta after importing.');
      if (/\.mpp$/i.test(path) || /^mpp$/i.test(String(a.format ?? ''))) fail('bad_input', a.format != null && !/^mpp$/i.test(String(a.format)) ? `${basename(path)} ends .mpp, the extension of Microsoft Project's own files, which only Microsoft Project writes: a ${String(a.format)} file saved under it would be taken for one.` : `The clone does not write .mpp (${basename(path)}): only Microsoft Project writes it.`, 'Save as Microsoft Project XML (format: "mspdi", a path ending .xml), which Microsoft Project opens and saves as .mpp.');
      if (a.format == null && fromExt == null && !isFolder(path)) fail('bad_input', `${basename(path)} names no format the clone writes (.xer, .xml or .mpx).`, 'Give the path one of those extensions, or pass format.');
      const fmt = String(a.format ?? fromExt ?? 'xer').toLowerCase(); // (an existing folder: the write is refused as file_unwritable, naming it)
      // an XER names the currency its costs are in: a file that names none (a project made with none, a converted file that named none) is not written as one
      if (fmt === 'xer' && !s.db.header?.raw && !baseCurrency(s.db)) fail('no_currency', 'The file names no base currency, and an XER names the currency its costs are in.', 'Set it first with edit set_currency (an ISO 4217 code such as "EUR"), then save.');
      const projIds = a.project != null && a.project !== '' ? projectIds(s.db, a.project) : undefined;
      const names = () => allIds(s.db).map((id) => s.db.tables.PROJECT.rows.find((p) => p.proj_id === id)!.proj_short_name).join(', ');
      // repair: true writes a repaired copy P6 imports (repair-valid.ts), as one undoable change; never over the original
      let repairs: ReturnType<typeof repairToValid> | null = null;
      if (a.repair === true) {
        if (fmt !== 'xer' && fmt !== 'p6xml' && fmt !== 'xml') fail('bad_input', 'repair writes XER or P6 XML.', 'Save the repaired copy as .xer (or .xml).');
        repairs = change(s, ctx.caller, 'Repair to valid', (d) => { repairKeys(d); return repairToValid(d); });
      }
      if ((fmt === 'mspdi' || fmt === 'mpx') && !projIds && allIds(s.db).length > 1) fail('bad_input', `A Microsoft Project file holds one project, and this file holds ${allIds(s.db).length}: ${names()}.`, 'Pass "project" with the Project ID to write (save once per project).');
      // a project changed in this session is not written holding what P6 rejects on import (the edit tools refuse these as they are made; this is the net under the rest)
      // Violations the file ALREADY had when it was opened are reported in the answer, never a refusal; the ones this session's edits added are refused.
      let p6found: ReturnType<typeof p6Refusals> = [], rebuilt = false;
      if (a.repair !== true && (fmt === 'xer' || fmt === 'p6xml' || fmt === 'xml')) {
        if (!s.openProblems && s.dirty) rebuilt = await rebuildOpenProblems(s);
        p6found = p6Refusals(s.db, projIds);
        const was = s.openProblems;
        const fresh = s.dirty && a.allow_invalid !== true && was ? p6found.filter((x) => !((was.get(x.key) ?? 0) >= x.count)) : [];
        if (fresh.length) fail('invalid_for_p6', `Not saved: this session's changes leave faults P6 refuses: ${namesText(fresh.map((x) => x.message.replace(/\.$/, '')))}.`, 'Fix them, or save with allow_invalid: true.');
      }
      // what P6 would still reject in the project as it stands (a root WBS element missing, a parent cycle...): every fatal finding, so a plain save is never silent about it
      const stillFatal = a.repair !== true && (fmt === 'xer' || fmt === 'p6xml' || fmt === 'xml') ? validateXer(s.db).filter((x) => x.severity === 'fatal' && ['NO_PROJ_NODE', 'NO_PROJECT', 'MISSING_KEY_FIELD'].includes(x.code)).map((x) => x.message) /* (duplicate ids and parent cycles are p6Refusals's: not listed twice) */ : [];
      await checkpoint(ctx);
      let bytes: string | Uint8Array | null = null, label: string;
      let xerOut: ((put: (b: Uint8Array) => void) => void) | null = null; // an XER goes to the file a chunk at a time
      const notes: string[] = [];
      // P6 XML goes to the file as it is made (never one string the size of the file)
      if (fmt === 'p6xml' || fmt === 'xml') label = 'P6 XML';
      else if (fmt === 'mspdi') label = 'Microsoft Project XML';
      else if (fmt === 'mpx') { bytes = exportFile(s.db, fmt as Format, { version: '', projIds: projIds ?? allIds(s.db).slice(0, 1), encoding: a.encoding ?? 'auto', readAs: s.encoding, report: notes }); label = fmt === 'mpx' ? 'MPX' : 'Microsoft Project XML'; }
      else if (fmt === 'xer') {
        // the label is the version written; a project without one is stamped NEW_XER_VERSION, and the answer says what that means
        const stamped = a.version == null && s.db.header?.version == null;
        const o = { version: a.version ?? s.db.header?.version ?? NEW_XER_VERSION, encoding: a.encoding ?? 'auto', readAs: s.encoding, projIds, report: notes };
        xerOut = (put) => writeXerTo(s.db, o, put); label = `XER ${o.version}`;
        if (stamped) notes.push(NEW_XER_NOTE);
      }
      else return fail('bad_input', `Unknown format "${a.format}".`, 'Use xer, p6xml, mspdi or mpx.');
      await checkpoint(ctx); // nothing is written once the call is cancelled; the write itself is one step
      if (xerOut) writeOutWith(path, xerOut);
      else if (bytes == null && fmt === 'mspdi') writeOutWith(path, (put) => { try { writeMspdiTo(s.db, { projIds: projIds ?? allIds(s.db).slice(0, 1), report: notes }, put); } catch (e) { if (e instanceof MspSaveRefused) fail(e.code, e.message, e.hint); throw e; } });
      else if (bytes == null) { writeOutWith(path, (put) => writeP6XmlTo(s.db, { version: a.version ?? '19.12', projIds }, put)); if (a.version == null) notes.push('Written as P6 XML version 19.12, the version given when none is asked (pass version for another): a P6 older than 19.12 may refuse it.'); }
      else writeOut(path, bytes);
      // what P6's XML has no place for, with values in this data: said once in the notes, in P6's words, never silent
      let xmlLosses: ReturnType<typeof p6xmlLosses> = [];
      if (fmt === 'p6xml' || fmt === 'xml') { xmlLosses = p6xmlLosses(s.db, projIds); if (xmlLosses.length) {
        // the sentence says the kinds; the file lists every field (what it is in P6's words, where the file keeps it, how many values, why P6 XML has no place for it)
        const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const file = writeResultFile('not_written_to_p6_xml', ['what,table,field,values,why', ...xmlLosses.map((l) => [p6Name(l.table, l.field), l.table, l.field, l.rows, l.reason].map(q).join(','))].join('\r\n'), 'csv');
        notes.push(droppedOnSave('P6 XML', lostKinds(xmlLosses), file));
      } }
      // a schedule that put the planned start in as the data date: the file now carries it as if it had been there, said once (and no longer assumed: the saved file has it)
      for (const p of s.db.tables.PROJECT.rows.filter((x: Record<string, string>) => (projIds ?? allIds(s.db)).includes(x.proj_id) && x._dd_assumed && x._dd_assumed === x.last_recalc_date)) { notes.push(dataDateWritten(p.proj_short_name, p.last_recalc_date.slice(0, 16))); p._dd_assumed = ''; }
      // the 4D model, links and rules travel beside the file (<file>.4d.json); XER and P6 XML have no place for them
      const sidecar = fmt === 'xer' || fmt === 'p6xml' || fmt === 'xml' ? save4dSidecar(s.db, path, projIds ?? allIds(s.db), writeOut) : null;
      if (sidecar) notes.push(`4D links are not in ${basename(path)}: they were written to ${basename(sidecar)}; keep it with the file.`);
      // the LOB plans travel inside the XER / P6 XML (a notebook); a copy beside it in case P6 damages that notebook
      const lobText = fmt === 'xer' || fmt === 'p6xml' || fmt === 'xml' ? lobSidecarText(s.db, projIds ?? allIds(s.db)) : null;
      if (lobText) { writeOut(`${path}.lob.json`, lobText); notes.push(`The LOB plans are in ${basename(path)} (the notebook topic "LOB model (P6 clone)"); a copy was written to ${basename(path)}.lob.json in case P6 changes that notebook: keep it with the file.`); }
      if (!projIds || allIds(s.db).length === 1) { s.dirty = false; s.savedTo = path; }
      if (fmt === 'mspdi' || fmt === 'mpx') { const lost = mspLossNote(s.db, projIds ?? allIds(s.db).slice(0, 1), fmt); if (lost) notes.push(lost); }
      if (repairs) {
        // the repaired copy, opened again as P6 would: it must not be rejected
        const bytes2 = readBytes(path), fmt2 = detectFormat(path, bytes2);
        const back = readRaw(bytes2, fmt2, 'auto');
        const g = importChecks(back.db, back.findings, fmt2);
        const still = worst(g) === 'fatal' || g.some((x) => x.code === 'EMPTY_KEY');
        const dateField = (f: string) => /_date$/.test(f), clearedDates = repairs.changes.some((c) => dateField(c.field) && c.new === ''), clearedActual = repairs.changes.some((c) => (c.field === 'act_start_date' || c.field === 'act_end_date') && c.new === '');
        // the repairs by the list rule (item 26, rule 3): the first 25 changes and invalid dates, their totals, the whole answer in a file
        return listedAnswer('save', { saved: path, format: label, repaired: true, changes: repairs.changes.map((c) => ({ table: c.table, row: c.row, key: c.key, field: c.field, old: c.old, new: c.new, reason: c.reason })), changes_total: repairs.changes.length,
          // kept as the customer recorded them (P6 imports them), reported as DCMA's invalid dates
          invalid_dates: repairs.findings, check: { ...brief(g), still_rejected: still },
          notes: [...notes, still ? `Repaired copy written, but P6 would still refuse it: ${namesText(g.filter((x) => x.severity === 'fatal' && x.omitted == null).map((x) => withoutAdvice(x.message).replace(/\.$/, '')))}.` : (repairs.changes.length ? `Repaired copy written: ${plural(repairs.changes.length, 'repair')} (changes lists them)` : 'Copy written: the file needed no repair') + `${clearedActual ? `; ${plural(repairs.changes.filter((c) => (c.field === 'act_start_date' || c.field === 'act_end_date') && c.new === '').length, 'actual date')} cleared: run schedule` : ''}.`] }, ['changes', 'invalid_dates']);
      }
      return { saved: path, format: label, ...(notes.length || p6found.length || stillFatal.length ? { notes: [...notes, ...(p6found.length || stillFatal.length ? [`${basename(path)} has ${plural(p6found.length + stillFatal.length, 'fault')} P6 refuses${s.openProblems ? ', already in the file when it was opened' : ''}: ${namesText([...p6found.map((x) => x.message), ...stillFatal].map((m) => withoutAdvice(m).replace(/\.$/, '')))}; save with repair: true fixes it.`] : [])] } : {}), ...(projIds ? { project: s.db.tables.PROJECT.rows.find((p) => p.proj_id === projIds[0])!.proj_short_name } : {}) };
    }
    case 'close': {
      requireOwner(s, a.owner_key, 'Closing');
      if (s.dirty && a.discard !== true) fail('unsaved_changes', 'This project has unsaved changes, so it was not closed.', 'Save it first (save), or close with discard: true to drop the changes.');
      closeSession(s); forgetEvicted(s.handle); releaseFolders(s.handle); return { closed: s.handle, had_unsaved_changes: s.dirty };
    }
    case 'export_pdf': {
      checkPrint(a, s);
      const path = pathArg(a.path, 'path', 'write');
      const r = printPages(s.db, { projIds: projectIds(s.db, a.project), setup: a.settings ?? {}, filter: a.filter, groupBy: a.group_by, sortBy: a.sort_by, prefs: prefsOf(s) });
      // a PDF goes to the file in its pieces, each page's drawing let go once compressed
      if (/\.html?$/i.test(path)) writeOut(path, pagesToHtml(r.pages, r.title));
      else { const parts = await pagesToPdfParts(r.pages, r.title, { release: true, font: (cs) => findUnicodeFont(cs, a.settings?.font_path ? pathArg(a.settings.font_path, 'font_path') : undefined) }); writeOutWith(path, (put) => { for (const b of parts) put(b); }); }
      return { saved: path, pages: r.pages.length, activities: r.activities, ...(r.unknownColumns.length ? { unknown_columns: r.unknownColumns, printable_columns: printableColumns(s.db).map((c) => c.id) } : {}) };
    }
    case 'export_excel': {
      if (a.sheets != null && !Array.isArray(a.sheets)) fail('bad_input', '"sheets" must be a list of subject areas.', 'e.g. ["TASK", "PROJCOST"]');
      if (a.columns != null && (typeof a.columns !== 'object' || Array.isArray(a.columns) || Object.values(a.columns).some((v) => !Array.isArray(v)))) fail('bad_input', '"columns" must map a sheet to its list of columns.', 'e.g. {"TASK": ["task_code", "task_name", "actv_code_*"]}');
      const ids = projectIds(s.db, a.project), template = { sheets: a.sheets?.map(String), columns: a.columns };
      const t = templateColumns(s.db, ids, template, s.hpd, true);
      if (a.describe) return { sheets: Object.fromEntries(SHEETS.map((n) => [n, { title: SHEET_TITLES[n], columns: t.available[n] }])) };
      if (!Object.keys(t.columns).length) fail('bad_input', `No subject area to write: ${t.unknown.join(', ')}.`, `Sheets: ${SHEETS.join(', ')}.`);
      const path = pathArg(a.path, 'path', 'write');
      writeOut(path, await writeXlsx(exportSheets(s.db, ids, s.hpd, true, template)));
      return { saved: path, sheets: Object.keys(t.columns), columns: Object.fromEntries(Object.entries(t.columns).map(([k, v]) => [k, v!.map((c) => c.field)])), ...(t.unknown.length ? { unknown_columns: t.unknown, hint: 'describe: true lists every column of every sheet.' } : {}) };
    }
    case 'import_excel': {
      const path = pathArg(a.path);
      const ids = projectIds(s.db, a.project);
      if (ids.length !== 1) fail('bad_input', 'The file holds several projects.', 'Say which one with "project".');
      const pid = s.db.tables.PROJECT.rows.find((p) => p.proj_id === ids[0])!.proj_short_name;
      let sheets;
      try { sheets = await readXlsx(readBytes(path)); } catch (e) { if (e instanceof ToolError) throw e; fail('bad_file', (e as Error).message, 'Use an .xlsx saved by save {format: xlsx} or Excel in that layout.'); }
      const plan = planImport(s.db, sheets!, pid, s.hpd, true);
      const lobRefusal = lobGuard(s.db, plan.ops);
      // a refused row as the answer lists it (the dry run and the real run alike); a missing WBS says what to do next
      const refusedRows = (list: { sheet: string; row: number; op: { op: string }; message: string }[]) => list.map((x) => ({ sheet: x.sheet, row: x.row, op: x.op.op, message: x.message, ...(/^No WBS /.test(x.message) ? { next: 'Create the WBS element first with edit add_wbs, then import again.' } : {}) }));
      if (a.dry_run || !plan.ops.length) {
        // a dry run applies the plan with the real run's own applyImport and rolls it back: every row the real run refuses is listed, with its message
        let res = undefined as ReturnType<typeof applyImport> | undefined;
        if (plan.ops.length && !lobRefusal) { const j = record(s.db, (d) => { res = applyImport(d, plan, { hoursPerDay: s.hpd, calendarDays: true }); }); rollback(j); }
        const refused = refusedRows((res as ReturnType<typeof applyImport> | undefined)?.refused ?? []);
        return listedAnswer('import_excel', { applied: false, summary: plan.summary, notes: tidyNotes([...plan.warnings, ...(refused.length ? [`${plural(refused.length, 'row')} would be refused and skipped by the real run; the rest would be applied.`] : [])]), ...(lobRefusal ? { refused_all: lobRefusal } : {}), ...(refused.length ? { refused } : {}), operations: plan.ops.map((o, i) => ({ ...o, sheet_row: `${plan.rows[i].sheet}!${plan.rows[i].row}` })) }, ['operations', 'refused']); // (the first 25 with operations_total and refused_total, all of them in a file: item 26)
      }
      if (lobRefusal) return { ok: false, error: { code: 'op_failed', message: lobRefusal, hint: lobHint() } };
      const res = change(s, ctx.caller, `Import ${basename(path)}`, (d) => applyImport(d, plan, { hoursPerDay: s.hpd, calendarDays: true }));
      if (!res.applied) dropLast(s);
      const refused = refusedRows(res.refused);
      const { stale, ...confirmed } = res.applied ? confirmChanges(s) : { stale: [] as string[] };
      return listedAnswer('import_excel', { applied: res.applied > 0, operations_applied: res.applied, summary: plan.summary, ...confirmed, ...(refused.length ? { refused } : {}), notes: tidyNotes([...plan.warnings, ...res.warnings, ...(refused.length ? [`${plural(refused.length, 'row')} ${refused.length === 1 ? 'was' : 'were'} refused and skipped; the rest was applied.`] : []), ...(res.applied ? [] : ['Every row with a change was refused; nothing was changed.']), ...stale]) }, ['refused']); // (the first 25 with refused_total, all of them in a file: item 26)
    }
    case 'compare': {
      // the export: every change (the answer lists the first 25 of each list) and the activities on one side only
      const COMPUTED = ['id', 'duration_delta_days', 'remaining_delta_days', 'start_shift_days', 'finish_shift_days', 'total_float_delta_days', 'became_critical', 'no_longer_critical'];
      const names = (d: Db) => (d.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of).map((p) => p.proj_short_name).join(', ');
      const sides = (earlier: string, later: string) => `${earlier} (earlier) \u2192 ${later} (later)`;
      // whole: the answer's lists as they are before the answer cuts them (progress_integrity's three lists); the result files hold them whole
      const FINDING = ['id', 'name', 'field', 'a', 'b', 'via'];
      const compared = <T extends object>(answer: T, changes: object[], columns: string[], only?: { only_in_a: string[]; only_in_b: string[] }, whole?: ProgressIntegrity) => (a.export == null ? answer : { ...answer, exported: exportResult('compare', a.export, { ...answer, ...(whole ? { progress_integrity: { ...whole, retroactive_actuals_total: whole.retroactive_actuals.length, progress_decreases_total: whole.progress_decreases.length, status_regressions_total: whole.status_regressions.length } } : {}), changes, truncated: false, offset: undefined, next_offset: undefined }, [
        { name: 'changes', columns, rows: changes },
        { name: 'only_in_one', columns: ['id', 'only_in'], rows: only ? [...only.only_in_a.map((id) => ({ id, only_in: 'a' })), ...only.only_in_b.map((id) => ({ id, only_in: 'b' }))] : [] },
        ...(whole ? [{ name: 'retroactive_actuals', columns: FINDING, rows: whole.retroactive_actuals }, { name: 'progress_decreases', columns: FINDING, rows: whole.progress_decreases }, { name: 'status_regressions', columns: FINDING, rows: whole.status_regressions }] : []),
      ], writeOutWith, exportOf(a)) });
      if (a.model != null) { // the MODEL attached to the project against another revision of it: not the schedule
        if (a.other_handle != null || a.path != null || a.baseline != null || a.mode != null) fail('bad_input', 'model compares the 3D model attached to this project with another revision of it; other_handle, path, baseline and mode compare the schedule.', 'Give model alone, or leave it out to compare the schedule.');
        const KINDS = ['added', 'removed', 'modified', 'reidentified'];
        if (a.kind != null && !KINDS.includes(String(a.kind))) fail('bad_input', `kind must be one of ${KINDS.join(', ')}.`, 'Leave it out for every change.');
        // (the call's progress and its cancel point while the file is read: the same steps as the tick of the tools further down)
        const tick = async (done: number, total: number, message: string) => { if (ctx.job) ctx.job.progress = message; ctx.progress?.(done, total, message); await checkpoint(ctx); };
        const { a: sideA, b: sideB, diff: d, units } = await compareModel(a, s, { projectIds, allIds, tick });
        const low = (v: unknown) => String(v ?? '').toLowerCase();
        const row = (c: (typeof d.changes)[number]) => ({ kind: c.kind, guid: c.guid, ...(c.matchedGuid ? { matched_guid: c.matchedGuid } : {}), class: c.ifcClass, name: c.name, storey: c.storey, discipline: c.discipline, ...(c.system ? { system: c.system } : {}), what: c.what, detail: c.detail, confidence: c.confidence, ...(c.reason ? { reason: c.reason } : {}), ...(c.owner ? { owner: c.owner } : {}) });
        const every = d.changes.map(row);
        const listed = every.filter((c) => (a.kind == null || c.kind === a.kind) && (a.class == null || low(c.class).startsWith(low(a.class))) && (a.storey == null || low(c.storey) === low(a.storey)) && (a.discipline == null || low(c.discipline) === low(a.discipline)));
        const filtered = a.kind != null || a.class != null || a.storey != null || a.discipline != null;
        // who wrote each revision, and when (the file's own header): how a wave of new GlobalIds is told from a redesign
        const side = (r: typeof d.revA, unit: string) => ({ schema: r.schema, elements: r.elements, length_unit: unit, ...(r.header.application ? { exported_by: r.header.application } : {}), ...(r.header.timestamp ? { exported_at: r.header.timestamp } : {}) });
        // the answer lists what moved; the whole tables (every class, every quantity) are in the result file
        const classesMoved = Object.fromEntries(Object.entries(d.byClass).filter(([, v]) => v.delta !== 0));
        const quantitiesMoved = Object.fromEntries(Object.entries(d.quantities).filter(([, q]) => q.volumeA !== q.volumeB || Object.values(q.authored).some((r) => r.a !== r.b)));
        const head = {
          compared: sides(`${sideA} (the model attached to the project)`, `${sideB} (the file)`), mode: 'model', tolerance: { metres: d.tolerance.metres, volume: d.tolerance.volume },
          models: { a: side(d.revA, units.a), b: side(d.revB, units.b) },
          summary: { added: d.summary.added, removed: d.summary.removed, modified: d.summary.modified, reidentified: d.summary.reidentified, unchanged: d.summary.unchanged, low_confidence: d.summary.lowConfidence },
          noise: { within_tolerance: d.noise.withinTolerance, guid_churn: d.noise.guidChurn },
          by_discipline: d.byDiscipline, by_storey: d.byStorey,
        };
        const answer = cutListed({ ...head, by_class: classesMoved, quantities: quantitiesMoved, changed: every.length, ...(filtered ? { listed: listed.length, listed_note: 'changes holds only the rows the filters keep; summary, the by_ tables and the result files are of the whole model' } : {}), changes: listed }, COMPARE_LISTS);
        if (a.export == null) return answer;
        // the files: EVERY change whatever the filters and the page, under their own name (a schedule comparison's files in the same folder stay)
        return { ...answer, exported: exportResult('compare', a.export, { ...head, by_class: d.byClass, quantities: d.quantities, changed: every.length, changes: every }, [
          { name: 'changes', columns: ['kind', 'guid', 'matched_guid', 'class', 'name', 'storey', 'discipline', 'system', 'what', 'detail', 'confidence', 'reason', 'owner'], rows: every.map((c) => ({ ...c, what: c.what.join('+'), detail: JSON.stringify(c.detail), owner: c.owner ? JSON.stringify(c.owner) : '' })) },
        ], writeOutWith, exportOf(a, { as: 'compare_model' })) };
      }
      // (what filters a model comparison is said when it was sent for a comparison of schedules: it was not used)
      const modelOnly = ['kind', 'class', 'storey', 'discipline', 'tolerance_m'].filter((k) => a[k] != null);
      const said = <T extends object>(r: T): T => (modelOnly.length ? { ...r, notes: [...((r as { notes?: string[] }).notes ?? []), `${modelOnly.join(', ')} ${modelOnly.length === 1 ? 'belongs' : 'belong'} to a comparison of models (model): not used in this comparison of schedules.`] } : r);
      if (a.baseline) { // this project against its baseline stored in the same file (computed fields)
        const cur = (s.db.tables.PROJECT?.rows ?? []).find((p) => !p._baseline_of && (a.project == null || p.proj_short_name === a.project)) ?? fail('bad_input', 'No project to compare.', 'Pass project.');
        const bl = baselineOf(s.db, cur, String(a.baseline) as 'project') ?? fail('bad_input', `The project has no ${a.baseline} baseline in this file.`, 'Use project, bl1, bl2, bl3 or the name of a saved baseline.');
        const c = compareComputed(s.db, s.db, s.hpd, { aProjIds: [bl.projId], bProjIds: [cur.proj_id] });
        return said(compared(cutListed({ compared: sides(`${cur.proj_short_name} baseline ${bl.name}`, `${cur.proj_short_name} as it is now`), mode: 'computed', baseline: bl.name, ...c, changed: c.changes.length, changes: c.changes }, COMPARE_LISTS), c.changes, COMPUTED, c));
      }
      // a file compared against is read for this call only, and counted in the memory budget while it is held (C14)
      const { db: other, release } = await readOther(a, 'compare with');
      try {
      const theSides = sides(`${names(s.db)} (the open project)`, a.other_handle ? `${names(other)} (the other open project)` : `${basename(String(a.path))} (the file)`);
      if (a.mode === 'computed') { const c = compareComputed(s.db, other, s.hpd); return said(compared(cutListed({ compared: theSides, mode: 'computed', changed: c.changes.length, changes: c.changes, became_critical: c.became_critical, no_longer_critical: c.no_longer_critical, only_in_a: c.only_in_a, only_in_b: c.only_in_b }, COMPARE_LISTS), c.changes, COMPUTED, c)); }
      if (a.mode != null && a.mode !== 'all') fail('bad_input', 'mode must be all or computed.', 'Leave it out to compare everything.');
      const cs = compareSchedules(s.db, other, s.hpd, true);
      const count = (o: string, k: string) => cs.filter((c) => c.object === o && c.kind === k).length;
      // the evidence-integrity check over every change (never a page of them); each of its lists is cut to LISTED, with the true total beside it
      const integrity = progressIntegrity(s.db, other, cs);
      const cut = (list: unknown[]) => list.slice(0, LISTED);
      const shown = { ...integrity, retroactive_actuals: cut(integrity.retroactive_actuals), retroactive_actuals_total: integrity.retroactive_actuals.length, progress_decreases: cut(integrity.progress_decreases), progress_decreases_total: integrity.progress_decreases.length, status_regressions: cut(integrity.status_regressions), status_regressions_total: integrity.status_regressions.length };
      return said(compared(cutListed({ compared: theSides, summary: Object.fromEntries(['project', 'wbs', 'activity', 'relationship'].map((o) => [o, { added: count(o, 'added'), deleted: count(o, 'deleted'), changed: new Set(cs.filter((c) => c.object === o && c.kind === 'changed').map((c) => c.id)).size }])), progress_integrity: shown, changes: cs }, COMPARE_LISTS), cs, ['object', 'kind', 'id', 'name', 'field', 'a', 'b'], undefined, integrity));
      } finally { release(); }
    }
    case 'list_reports': return { reports: listReports(s.db).map((e) => ({ id: e.id, name: e.name, group: e.group, kind: e.kind, description: e.description })) };
    case 'create_report': {
      const spec = parseSpec(a) ?? fail('bad_input', 'Give the report a "name" and "subject".', 'subject: activities, assignments, wbs, resources or relationships.');
      return change(s, ctx.caller, `Report ${spec.name}`, (d) => {
        const t = (d.tables._REPORT ??= { name: '_REPORT', fields: ['report_id', 'name', 'json'], rows: [] });
        const ex = t.rows.find((r) => r.name.toLowerCase() === spec.name.toLowerCase());
        if (ex) ex.json = JSON.stringify(spec); else t.rows.push({ report_id: String(t.rows.length + 1), name: spec.name, json: JSON.stringify(spec) });
        return { saved: spec.name, id: `custom:${ex?.report_id ?? t.rows.length}`, replaced: !!ex };
      });
    }
    case 'run_report': {
      checkPrint(a, s, false);
      const prefs = prefsOf(s);
      const ids = projectIds(s.db, a.project);
      let rname: string, report;
      if (a.definition) { const spec = parseSpec({ name: 'Ad hoc report', ...a.definition }) ?? fail('bad_input', 'definition needs a name and subject.', 'subject: activities, assignments, wbs, resources or relationships.'); report = runSpec(s.db, ids, spec, { prefs }); rname = spec.name; }
      // (item 26: a run without a report or a definition is refused in words; an empty name matched the first report by its substring)
      else if (a.report == null || String(a.report).trim() === '') fail('bad_input', 'report {action: run} needs "report" (an id or name from report {action: list}) or "definition".', 'Call report {action: list} for the ids and names.');
      else { try { const r = runReport(s.db, ids, String(a.report ?? ''), { prefs, weeks: countArg(a.weeks, 'weeks', { min: 1 }) }); report = r.report; rname = r.entry.name; } catch (e) { fail('bad_input', (e as Error).message, 'Use an id or name from report {action: list}.'); } }
      // a report that reads the project baseline says when a project in it has none in the file (its baseline columns are then empty, Late Activities fall to negative float)
      // (with several projects in the report it says whose rows: a project that has its baseline shows it; a project with no activity has no row to say it of)
      const withRows = new Set((s.db.tables.TASK?.rows ?? []).map((t) => t.proj_id));
      const inScope = (s.db.tables.PROJECT?.rows ?? []).filter((p) => ids.includes(p.proj_id) && !p._baseline_of && withRows.has(p.proj_id));
      const noBl = inScope.filter((p) => !assignedBaselineId(s.db, p));
      // a report that shows calculated dates or floats says when the saved ones are not what a calculation gives (first, as the analyses do); a list of
      // resources, costs or accounts shows none and says nothing of them
      const showsDates = report!.columns.some((c) => /\b(Start|Finish|Float|Driving|Longest Path|Planned Value|Schedule Variance|Schedule Performance Index|SPI)\b|^[A-Z][a-z]{2}-\d\d$/.test(c));
      const blNotes = [...(showsDates ? savedDatesNotes(s, a.project) : []), ...(noBl.length && (report!.baselineColumns?.length || report!.baselineRule) ? [reportWithoutBaseline(report!.baselineColumns ?? [], report!.baselineRule, noBaselineReason(s.db, noBl, false), noBl.length < inScope.length ? noBl.map((p) => p.proj_short_name) : [])] : [])];
      // and the activities a project's baseline does not hold (added since it was saved): their baseline columns are empty too
      for (const p of inScope) { const out = report!.notInBaseline?.[p.proj_id]; if (out?.length && report!.baselineColumns?.length) blNotes.push(reportNotInBaseline(report!.baselineColumns, p.proj_short_name, s.db.tables.PROJECT.rows.find((b) => b.proj_id === assignedBaselineId(s.db, p))?.proj_short_name ?? '', out)); }
      if (!a.path) { const max = countArg(a.max_rows, 'max_rows', { min: 1 }) ?? Infinity, off = countArg(a.offset, 'offset') ?? 0, n = report!.rows.length, next = off + max < n ? off + max : undefined; return { ...(blNotes.length ? { notes: blNotes } : {}), report: rname!, title: report!.title, subtitle: report!.subtitle, columns: report!.columns, total_rows: n, offset: off, rows: report!.rows.slice(off, off + max).map((r) => ({ cells: r.cells, ...(r.bold ? { group: true, level: r.level ?? 0 } : r.level ? { level: r.level } : {}) })), truncated: next != null, ...(next != null ? { next_offset: next } : {}) }; }
      const path = pathArg(a.path, 'path', 'write');
      const ext = (/\.(\w+)$/.exec(path)?.[1] ?? '').toLowerCase();
      if (ext === 'pdf') { const pages = reportPages(s.db, ids, report!, a.settings ?? {}, prefs, rname!), n = pages.length; const parts = await pagesToPdfParts(pages, report!.title, { release: true, font: (cs) => findUnicodeFont(cs, a.settings?.font_path ? pathArg(a.settings.font_path, 'font_path') : undefined) }); writeOutWith(path, (put) => { for (const b of parts) put(b); }); return { saved: path, pages: n, rows: report!.rows.length, ...(blNotes.length ? { notes: blNotes } : {}) }; }
      if (ext === 'html' || ext === 'htm') writeOut(path, reportHtml(report!, nowStamp()));
      else if (ext === 'csv' || ext === 'txt') writeOut(path, reportText(report!));
      else if (ext === 'xlsx') writeOut(path, await reportXlsx(report!));
      else fail('bad_input', 'path must end in .pdf, .html, .csv, .txt or .xlsx.', 'Choose one of those extensions.');
      return { saved: path, rows: report!.rows.length, ...(blNotes.length ? { notes: blNotes } : {}) };
    }
  }
  let lastTick = 0;
  const tick = async (done: number, total: number, message: string) => {
    if (ctx.job) ctx.job.progress = message;
    const now = Date.now();
    if (now - lastTick > 250) { lastTick = now; ctx.progress?.(done, total, message); }
    await checkpoint(ctx); // yields, and throws "cancelled" once the call or its job is cancelled
  };
  const helpers = { projectIds, allIds, dd, writeOut, writeOutWith, apply: <T,>(label: string, fn: (d: Db) => T) => change(s, ctx.caller, label, fn), applyAsync: <T,>(label: string, fn: (d: Db) => Promise<T>) => changeAsync(s, ctx.caller, label, fn), tick, keep: ctx.keep, job: () => ctx.job?.id, claim: ctx.claim };
  const analysed = await runAnalysis(name, a, s, helpers);
  if (analysed !== undefined) return analysed;
  const forensic = await runForensics(name, a, s, helpers);
  if (forensic !== undefined) return forensic;
  const fourd = await runFourD(name, a, s, helpers);
  if (fourd !== undefined) return fourd;
  const lobbed = await runLob(name, a, s, helpers);
  if (lobbed !== undefined) { regrow(s); return lobbed; }
  if (LOOKUPS.some((t) => t.name === name)) {
    const { handle: _h, caller: _c, async: _a, export: _x, export_name: _n, ...args } = a;
    const answer = runTool(name, args, s.db, makeCtx(s.db, { hoursPerDay: s.hpd }), [], s.hpd, true);
    if (name !== 'earned_value' || a.export == null || (answer as { error?: unknown }).error) return answer;
    // the export: every activity (the answer lists the 25 weakest of each kind), each with every figure
    type Ev = { projects: { project: string; data_date: string; totals: object; by_wbs: object[] }[]; worst_cost_performance: object[]; worst_schedule_performance: object[]; activities: object[] };
    const full = runTool(name, { ...args, [WHOLE]: true }, s.db, makeCtx(s.db, { hoursPerDay: s.hpd }), [], s.hpd, true) as Ev;
    const EV = ['bac', 'pv', 'ev', 'ac', 'sv', 'cv', 'spi', 'cpi', 'etc', 'eac', 'vac', 'schedule_pct', 'performance_pct'];
    return { ...(answer as object), exported: exportResult('earned_value', a.export, full, [
      { name: 'totals', columns: ['project', 'data_date', 'has_baseline', ...EV], rows: full.projects.map((p) => ({ project: p.project, data_date: p.data_date, has_baseline: (p as { has_baseline?: boolean }).has_baseline, ...p.totals })) },
      { name: 'by_wbs', columns: ['project', 'wbs', 'name', ...EV], rows: full.projects.flatMap((p) => p.by_wbs.map((w) => ({ project: p.project, ...w }))) },
      { name: 'activities', columns: ['project', 'id', 'name', 'wbs', ...EV], rows: full.activities },
      { name: 'worst_cost_performance', columns: ['id', 'name', 'cpi', 'cv'], rows: full.worst_cost_performance },
      { name: 'worst_schedule_performance', columns: ['id', 'name', 'spi', 'sv'], rows: full.worst_schedule_performance },
    ], writeOutWith, exportOf(a)) };
  }
  return fail('unknown_tool', `Unknown tool ${name}.`, 'tools/list shows the tools.');
}

/** One tool call: queued per project, run (or turned into a job), always answered with data or {error}. */
/** progress: when the request asked for progress (MCP progressToken), called as long work goes on. */
/** An agent's call (MCP tools/call): one of AGENT's tools, run by the implementation its arguments choose (agentTools.ts). */
export async function callTool(name: string, a: Record<string, any>, sessionCaller?: string, signal?: AbortSignal, progress?: Ctx['progress']): Promise<{ out: unknown; isError: boolean }> {
  // (the names only: the descriptions are not rebuilt for every call)
  if (!AGENT.tools.some((t) => t.name === name && inToolsets(agentSet(t.name)))) {
    // (a removed or renamed tool is simply gone: no "did you mean", owner 2026-11-14)
    return { out: { error: { code: 'unknown_tool', reason: `Unknown tool ${name}.`, next_step: 'tools/list shows the tools.', message: `Unknown tool ${name}.`, hint: 'tools/list shows the tools.' } }, isError: true };
  }
  const op = AGENT.routeOp(name, a, offered);
  if (op && 'refused' in op) return { out: { error: { code: 'bad_input', reason: op.refused, next_step: 'Send that operation alone.', message: op.refused, hint: 'Send that operation alone.' } }, isError: true };
  const r = op ?? AGENT.route(name, a);
  if (r && 'refused' in r) return { out: { error: { code: 'bad_input', reason: r.refused, next_step: 'Correct that argument and call again. Nothing was run.', message: r.refused, hint: 'Correct that argument.' } }, isError: true };
  // (item 64.1, rule A: an argument the call does not take refuses it, nothing run — it ran without it and a note said so)
  const known = Object.keys(((AGENT.tools.find((t) => t.name === name)?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties) ?? {});
  // (caller and async are every call's, as in the craft forks; owner_key is the key of the project's handle, sent with every call)
  const unknown = (r ? r.unused : Object.keys(a).filter((k) => !known.includes(k))).filter((k) => !['owner_key', 'caller', 'async'].includes(k));
  if (unknown.length) {
    const reason = (r?.unusedNotes ?? [`${r?.label ?? name} does not take ${unknown.join(', ')}; it takes ${known.join(', ')}.`]).join(' ');
    return { out: { error: { code: 'bad_input', reason: `${reason} Nothing was run.`, next_step: 'Send the call without it (or in the call that takes it).', message: `${reason} Nothing was run.`, hint: 'Send the call without it.' } }, isError: true };
  }
  if (!r) return callToolRun(name, a, sessionCaller, signal, progress);
  const args = { ...r.args, [SHOWN]: r.label };
  let res = await callToolRun(r.impl, args, sessionCaller, signal, progress, r.label);
  // the parts a call asked for beside the main answer (project_summary's projects / wbs / dictionaries, get_activity's trace), each under its key
  if (!res.isError && r.sections.length && res.out && typeof res.out === 'object' && !Array.isArray(res.out)) {
    const out: Record<string, unknown> = { ...(res.out as object) };
    for (const x of r.sections) {
      const part = await callToolRun(x.impl, { ...x.args, [SHOWN]: `${name} {${x.key}}` }, sessionCaller, signal);
      // a section that is refused refuses the call, as the lookup refused alone did: the agent corrects that argument and asks again
      if (part.isError) return { out: withKeyNamed(part.out, x.key), isError: true };
      out[x.key] = part.out;
    }
    res = { out, isError: false };
  }
  return res;
}
/** A section's refusal, its argument named: "trace: …" (the error's own words kept). */
function withKeyNamed(out: unknown, key: string): unknown {
  const e = (out as { error?: unknown } | null)?.error;
  if (typeof e === 'string') return { ...(out as object), error: `${key}: ${e}` };
  if (e && typeof e === 'object') { const x = e as Record<string, unknown>; return { ...(out as object), error: { ...x, ...(typeof x.reason === 'string' ? { reason: `${key}: ${x.reason}` } : {}), ...(typeof x.message === 'string' ? { message: `${key}: ${x.message}` } : {}) } }; }
  return out;
}
/** The engine's own implementations by their names: the desktop app's panels (main/analysis-export.ts) and this server's own calls. */
export async function callEngineTool(name: string, a: Record<string, any>, sessionCaller?: string, signal?: AbortSignal, progress?: Ctx['progress']): Promise<{ out: unknown; isError: boolean }> {
  const r = await callToolRun(name, a, sessionCaller, signal, progress);
  return withArgumentsNotUsed(name, a, r);
}
/** The name a call was made by, for its messages: the agent's tool (and selector) when it came through callTool. */
const SHOWN = Symbol('shown');
const shownAs = (a: Record<string | symbol, unknown>, name: string): string => (typeof a[SHOWN] === 'string' ? a[SHOWN] as string : name);
/** Every call passes here once (callTool): an argument the tool does not have was not used, and the answer says so (owner 2026-11-12: the agent
 *  that sent buckets, top, max_ids or histogram to a tool that no longer has them learns it from the answer, not from a silent difference). */
function withArgumentsNotUsed(name: string, a: Record<string, any>, r: { out: unknown; isError: boolean }): { out: unknown; isError: boolean } {
  const known = Object.keys(((ENGINE_TOOLS.find((t) => t.name === name)?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties) ?? {});
  if (!known.length || !r.out || typeof r.out !== 'object' || Array.isArray(r.out)) return r;
  // (owner_key is the key of the project's handle: callers that hold one send it with every call, and a tool that does not need it simply does not read it, so it is never reported)
  const unused = Object.keys(a).filter((k) => !known.includes(k) && k !== 'owner_key');
  if (!unused.length) return r;
  return { ...r, out: { ...(r.out as object), notes: [...(Array.isArray((r.out as { notes?: unknown }).notes) ? (r.out as { notes: string[] }).notes : []), ...unused.map((k) => argumentNotUsed(name, k, known))] } };
}
/** The result of a job (what job_status gives when it is done) says the same: an argument the tool does not have was not used. */
function jobResultWithArgumentsNotUsed(name: string, a: Record<string, any>, result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const r = withArgumentsNotUsed(name, a, { out: result, isError: false });
  return r.out;
}
/** The analyses that judge from the saved dates and float without calculating them. Their answer says when those dates are not what F9 gives, or are not there:
 *  the judgement is then of other dates than the schedule's own. One dry-run calculation per state of the project, kept until the project changes. */
// (owner 2026-11-13: every one of them says it, in the sentence that states the fact and does not order a recalculation)
// (owner 2026-11-14: a report and the project summary show saved finishes, float and critical activities too: they say it as the analyses do)
const READS_SAVED_DATES = new Set(['project_summary', 'critical_path', 'float_paths', 'dcma_14', 'check_schedule', 'decm', 'lint', 'baseline_variance', 'earned_value', 'progress_curves', 'resource_histogram']);
const savedDatesKept = new WeakMap<Session, { key: string; state: ReturnType<typeof storedDatesState> }>();
function savedDatesNotes(s: Session, project: unknown): string[] {
  const key = `${s.changedAt ?? 0}|${s.history.length}`;
  let k = savedDatesKept.get(s);
  if (!k || k.key !== key) savedDatesKept.set(s, (k = { key, state: storedDatesState(s.db) }));
  let ids: string[];
  try { ids = projectIds(s.db, project); } catch { return []; } // (a project the call could not name: the call's own refusal stands)
  const names = new Set((s.db.tables.PROJECT?.rows ?? []).filter((p) => ids.includes(p.proj_id)).map((p) => p.proj_short_name || p.proj_id));
  const mine = (l: { projIds: string[] }) => l.projIds.some((id) => ids.includes(id));
  const loops = k.state.loops.filter(mine).map((l) => loopStopsDates(l.projs, l.loops, !l.projs.filter((p) => names.has(p)).every((p) => k!.state.notStored.includes(p))));
  const dates = [...k.state.notStored.filter((n) => names.has(n)).map(datesNotStored), ...k.state.stale.filter((x) => names.has(x.proj)).map((x) => datesNotCurrent(x.proj, x.differ, x.open, true, x.keptBy))];
  // (the dates sentences send the agent to schedule, which calculates every project of the file: a loop in another project stops it, so that loop is said too)
  return [...loops, ...dates, ...(dates.length ? k.state.loops.filter((l) => !mine(l)).map((l) => loopStopsDates(l.projs, l.loops)) : [])];
}
async function callToolRun(name: string, a: Record<string, any>, sessionCaller?: string, signal?: AbortSignal, progress?: Ctx['progress'], shown?: string): Promise<{ out: unknown; isError: boolean }> {
  ensureCwd(); // (a folder the server was started in may be gone: workers and child processes read it when they start)
  // one abort for the call: the request's cancellation (notifications/cancelled) and cancel_job once it is a job
  const abort = new AbortController();
  if (signal?.aborted) abort.abort(); else signal?.addEventListener('abort', () => abort.abort(), { once: true });
  const ctx: Ctx = { caller: String(a.caller ?? sessionCaller ?? 'default'), signal: abort.signal, progress };
  // open_model without a handle: the file opens into a new model-only workspace (an empty project named after it), for
  // agents that read a model without a schedule (quantities, procurement)
  // (open_model discard_kept touches only the model cache: no workspace, no project; run answers it)
  const discardKept = name === 'open_model' && a.discard_kept === true;
  if (name === 'open_model' && !discardKept && (a.handle == null || a.handle === '') && typeof a.path === 'string') {
    const id = (basename(a.path).replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_LEN['PROJECT.proj_short_name']) || 'MODEL').toUpperCase(); // (as long as P6 holds a Project ID: item 26)
    const np = await callToolRun('new_project', { id, start: new Date().toISOString().slice(0, 10), ...(a.caller ? { caller: a.caller } : {}), [MODEL_ONLY]: true }, sessionCaller, signal);
    if (np.isError) return np;
    const ws = np.out as { handle: string; owner_key: string };
    const r = await callToolRun('open_model', { ...a, handle: ws.handle, owner_key: ws.owner_key }, sessionCaller, signal, progress);
    const discard = () => callToolRun('close', { handle: ws.handle, owner_key: ws.owner_key, discard: true }, sessionCaller);
    if (r.isError) { await discard(); return r; }
    const mine = { handle: ws.handle, owner_key: ws.owner_key, workspace: `model only: project ${id} holds no schedule; save it, or close it with discard: true, when done` };
    // a long open goes on as a job: its result carries the workspace, and a failure closes the workspace as above
    const job = (r.out as { job_id?: string; status?: string }).status === 'running' ? (r.out as { job_id: string }).job_id : null;
    if (job) followJob(job, (res) => (res && typeof res === 'object' ? { ...res, ...mine } : res), () => { void discard(); });
    return { out: { ...(r.out as object), ...mine }, isError: false };
  }
  const handle = NO_HANDLE.has(name) || discardKept ? undefined : String(a.handle ?? '');
  // A watch in this call (liveness.ts) whose work uses the processor without progress says so on the job's progress line, each window,
  // and takes it back once progress returns (no number decides anything: the job is never stopped while it works; the agent sees it).
  const busy: { job?: { progress?: string } } = {};
  let busyText: string | null = null, busyBase: string | undefined;
  const reportBusy = (line: string | null) => {
    const j = busy.job;
    if (!j) return;
    if (line) { if (busyText == null || j.progress !== busyText) busyBase = j.progress; busyText = `${busyBase ? `${busyBase} — ` : ''}${line}`; j.progress = busyText; }
    else if (busyText != null) { if (j.progress === busyText) j.progress = busyBase; busyText = null; }
  };
  // …and every window with no progress goes to the job, which may wake the agent once (runtime.ts noteSilence)
  const work = () => watchReport.run({ line: reportBusy, silence: (x) => { if (busy.job) noteSilence(busy.job as Parameters<typeof noteSilence>[0], x); } }, async () => {
    // a levelled Monte Carlo: its arguments checked, then its turn taken (the CPU count less one at once) before it holds its project or memory,
    // so a run that waits locks nothing and wrong input is refused at once (the blind review of item 29.7)
    let turn: (() => void) | null = null;
    if (isMainThread && name === 'monte_carlo' && a.level === true && handle != null && !(a as Record<symbol, unknown>)[HAS_TURN]) {
      checkMonteCarlo(handle, a);
      turn = await leveledTurn(ctx);
      a = { ...a, [HAS_TURN]: true };
    }
    let out: unknown;
    try { out = handle != null ? await exclusive(handle, () => withWorkingSet(name, a, handle, () => run(name, a, ctx))) : await run(name, a, ctx); }
    finally { turn?.(); }
    const plain = !!out && typeof out === 'object' && !Array.isArray(out);
    // (item 26, rule 3: the lists a result-file tool gave whole are cut to the first 25 with their total — not for the desktop's own screens,
    // which draw every row; noteCuts then names the result file that holds them)
    if (plain && !config.screens && LIST_KEYS[name]) out = cutListed(out, LIST_KEYS[name]);
    // (the 4D and LOB tools keep no result file of their own: their lists are cut the same way, the whole answer written once to a file)
    if (plain && !config.screens && (FOURD_NAMES.has(name) || LOB_NAMES.has(name))) out = listedAnswer(name, out, MODEL_LISTS);
    if (plain) out = noteCuts(out, name); // where the whole of each cut list is, when an export was written (export.ts)
    if (plain && handle && READS_SAVED_DATES.has(name) && !(out as { error?: unknown }).error && !(out as { job_id?: unknown }).job_id) {
      const s0 = sessions.get(handle), said = s0 ? savedDatesNotes(s0, a.project) : [];
      // (an analysis that names a loop in the scheduler's short words does not say it a second time beside the sentence)
      const own = Array.isArray((out as { notes?: unknown }).notes) ? (out as { notes: string[] }).notes : [];
      if (said.length) out = { ...(out as object), notes: [...said, ...(said.some((x) => / in (?:its|their) logic \(/.test(x)) ? own.filter((n) => !isShortLoopNote(n)) : own)] };
    }
    // the file's base currency, where an answer gives costs and where a file is opened or made (P6 keeps every cost in it); none named: said in the notes
    const hc = handle ?? (plain && typeof (out as { handle?: unknown }).handle === 'string' ? (out as { handle: string }).handle : undefined);
    if (plain && hc && namesCurrency(name, a) && !(out as { error?: unknown }).error && !(out as { job_id?: unknown }).job_id) {
      let db: Db | undefined;
      try { db = getSession(hc).db; } catch { db = undefined; }
      if (db) out = withCurrency(db, out as Record<string, unknown>);
    }
    // the notes of the answer as they are told: each sentence once, parts not assessed for one reason in one sentence (core/notes.ts tidyNotes); an answer with none carries no `notes`
    if (plain && out && typeof out === 'object' && !Array.isArray(out) && Array.isArray((out as { notes?: unknown }).notes)) { const t = tidyNotes((out as { notes: string[] }).notes); if (t.length) (out as { notes: string[] }).notes = t; else delete (out as { notes?: unknown }).notes; }
    // a tool that can change a project says whether that project now has unsaved changes
    const h = handle ?? (plain && typeof (out as { handle?: unknown }).handle === 'string' ? (out as { handle: string }).handle : undefined);
    if (plain && h && MUTATES.has(name) && !(name === 'lob_takt' && a.apply !== true) && !(name === 'link_by_rules' && a.dry_run === true)) { // lob_takt's check and link_by_rules' dry run (list_elements {rules}) read only (L-9; item 64)
      out = { ...(out as object), unsaved_changes: isDirty(h) }; scheduleCheckpoint(h); }
    const s = handle ? sessions.get(handle) : undefined;
    if (s?.notice && plain) { const n = s.notice; s.notice = undefined; return { ...(out as object), _notice: n }; }
    return out;
  });
  const asJob = a.async === true && name !== 'job_status';
  try {
    if (asJob) { const job = startJob(shown ?? name, handle, Promise.resolve().then(() => { ctx.job = job; busy.job = job; return work(); }).then((res) => jobResultWithArgumentsNotUsed(name, a, res)), abort, name); return { out: { job_id: job.id, status: 'running', notes: [stillWorking(job.id)] }, isError: false }; }
    const p = work();
    const timeout = Symbol('timeout');
    // (the timer is cleared once the call answers: left running, its promise held the race's result - the whole answer, a page of 500 rows - for the soft timeout, call after call)
    let soft: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([p, new Promise((res) => { soft = setTimeout(() => res(timeout), config.softTimeoutMs); soft.unref?.(); })]).finally(() => clearTimeout(soft));
    // (ctx.job too: the tool's progress goes to the job from now on, and a tool that names its job, render_4d's render_busy, finds it)
    if (r === timeout) { const job = startJob(shown ?? name, handle, p.then((res) => jobResultWithArgumentsNotUsed(name, a, res)), abort, name); ctx.job = job; busy.job = job; if (ctx.waiting) job.progress = ctx.waiting; return { out: { job_id: job.id, status: 'running', notes: [stillWorking(job.id)] }, isError: false }; }
    const o = r as { ok?: boolean; status?: string; error?: Record<string, unknown> } | null;
    // a refusal answered as data (ok: false), and a job that failed or was cancelled, are errors too
    const isError = !!(o && typeof o === 'object' && (o.ok === false || (name === 'job_status' && (o.status === 'failed' || o.status === 'cancelled') && !('result' in o))));
    if (isError && o!.error) return { out: { ...o, error: keptNote(contractError(o!.error), handle) }, isError };
    return { out: r, isError };
  } catch (e0) {
    const e = asRefusal(e0) as Error;
    if (e instanceof ToolError) return { out: { error: keptNote(contractError({ code: e.code, message: e.message, hint: e.hint, ...(e.retryAfter ? { retry_after: e.retryAfter } : {}), ...(e.data ?? {}) }), handle) }, isError: true };
    // AGREED LIMIT (owner, 2026-11-28): 4 lines — an internal error's detail carries the first 4 lines of the stack — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement.
    return { out: { error: contractError({ code: 'internal', message: `Not done: the server failed (${(e as Error).message}); the project was not changed by this call.`, hint: 'Report it with this message.', detail: String((e as Error).stack ?? e).split('\n').slice(0, 4).join(' | ') }) }, isError: true };
  }
}

/** The marker of new_project's model-only workspace (open_model with no handle): a symbol on the call's arguments, never a key a caller can send. */
const MODEL_ONLY = Symbol('model-only workspace');

/** A call's working set (workset.ts) reserved in the memory budget while it runs: refused up front, in words, when it
 *  cannot fit (idle projects are moved out first), instead of running the server out of heap halfway. */
async function withWorkingSet<T>(name: string, a: Record<string, any>, handle: string, fn: () => Promise<T>): Promise<T> {
  let s: Session | undefined;
  try { s = getSession(handle); } catch { return fn(); } // an unknown handle: the tool says so
  const need = workNeed(name, a, s, freeMemory);
  if (!need || need.bytes < 16 * 1048576) return fn();
  const release = reserveMemory(need.bytes, need.what, need.hint, handle);
  try { return await fn(); } finally { release(); }
}

/** The craft forks' error shape ({code, reason, next_step, retry_after_ms}) with the older fields (message, hint,
 *  retry_after in seconds) kept beside it for one release. */
/** A failed call on an open project says what is kept (WHIQ 4L-13): the call's own change is rolled back (one journal entry per
 *  call), every earlier call stands — so only this call is redone, never the steps before it. */
function keptNote(err: Record<string, unknown>, handle: unknown): Record<string, unknown> {
  if (typeof handle !== 'string' || !handle || err.code === 'unknown_handle' || err.code === 'unknown_job' || !sessions.has(handle)) return err;
  return { ...err, project_state: 'as after your last successful call: your earlier calls on this project are kept; only this one did not apply. Redo only this call (fixed), not the ones before it.' };
}
function contractError(e: Record<string, unknown>): Record<string, unknown> {
  const { code, message, hint, retry_after, ...rest } = e;
  return { code, reason: e.reason ?? message, next_step: e.next_step ?? hint, ...(retry_after ? { retry_after_ms: Number(retry_after) * 1000 } : {}), message, hint, ...(retry_after ? { retry_after } : {}), ...rest };
}

/** The text encoding an XER / MPX file was read in (as given, else as recognised; BOM as read); none for XML or a
 *  file of plain ASCII (any code page writes it the same, so a save chooses as for a new project). */
/** readEncoding for an XER read from its file: what the reader saw (a file of plain ASCII has none). */
const xerEncoding = (db: Db, meta: ParseMeta): TextEncodingName | undefined => {
  const enc = db.header?.encoding ?? meta.encoding;
  return enc === 'utf-8' && !meta.nonAscii ? undefined : (enc as TextEncodingName);
};
function readEncoding(bytes: Uint8Array, format: Format, db: Db, given?: string): TextEncodingName | undefined {
  if (format !== 'xer' && format !== 'mpx') return undefined;
  const enc = (format === 'xer' ? db.header?.encoding : undefined) ?? detectEncoding(bytes, (given as TextEncodingName | undefined) ?? 'auto').encoding;
  if (enc === 'utf-8') { let hi = false; for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) { hi = true; break; } if (!hi) return undefined; }
  return enc as TextEncodingName;
}

/** At exit: every project with unsaved changes (in memory or moved out) is saved as <name>.recovered-<stamp>.xer in the
 *  write root (else the storage root, else the project's own folder, else the working folder). Returns the files. */
export function saveUnsavedAtExit(reason: string): string[] {
  const saved: string[] = [];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const one = (handle: string, path: string | null, db: Db, readAs?: TextEncodingName) => {
    const first = (db.tables.PROJECT?.rows ?? []).find((p) => p.proj_id === allIds(db)[0])?.proj_short_name;
    // AGREED LIMIT (owner, 2026-11-28): 80 characters — a recovered file's name (<name>.recovered-<stamp>.xer) — why: item 26 rule 6, "Necessary limits - agreed" — necessary because a path has a length limit on Windows; 80 arbitrary by agreement.
    const name = ((path ? basename(path).replace(/\.[^.]+$/, '') : '') || first || handle).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 80) || 'project';
    const dir = writeBase() ?? (path ? dirname(path) : safeCwd());
    let file = join(dir, `${name}.recovered-${stamp}.xer`);
    for (let i = 2; existsSync(file) || saved.includes(file); i++) file = join(dir, `${name}.recovered-${stamp}-${i}.xer`);
    // (unsaved work is kept whatever the file names: a file with no base currency is written with none named — the clone reads it back as it was)
    try { writeOutWith(file, (put) => writeXerTo(db, { version: db.header?.version ?? NEW_XER_VERSION, encoding: 'auto', readAs, ...(!db.header?.raw && !baseCurrency(db) ? { currency: '' } : {}) }, put)); saved.push(file); process.stderr.write(`P6 Clone: unsaved changes of ${handle} saved to ${file} (${reason})\n`); }
    catch (e) { process.stderr.write(`P6 Clone: the unsaved changes of ${handle} could not be saved (${reason}): ${(e as Error).message}\n`); return; }
    // the 4D model / links (XER has no place for them) and the LOB plans' copy go beside it, as an explicit save writes them
    try { save4dSidecar(db, file, allIds(db), writeOut); const lob = lobSidecarText(db, allIds(db)); if (lob) writeOut(`${file}.lob.json`, lob); }
    catch (e) { process.stderr.write(`P6 Clone: the 4D links / LOB plans of ${handle} could not be saved beside ${file} (${reason}): ${(e as Error).message}\n`); }
  };
  for (const s of sessions.values()) if (s.dirty) one(s.handle, s.path, s.db, s.encoding);
  for (const e of unsavedEvicted()) one(e.handle, e.path, e.db, e.encoding);
  return saved;
}
let exiting = false;
/** Leave: save what is unsaved first (stdin closed, SIGTERM, SIGINT). */
export function shutdown(reason: string): void {
  if (exiting) return;
  exiting = true;
  // an analysis still trying changes on a project (crash_schedule mid-step) gives them back first, so the files below
  // hold the project as the user left it, never a trial state
  rollbackRunning();
  // every handle checkpointed, so the next start brings it back; unsaved work also saved as .recovered files
  try { if (config.checkpointMs) checkpointAll(); } catch { /* the .recovered files below still hold the work */ }
  try { saveUnsavedAtExit(reason); } finally { process.exit(0); }
}

/** An MCP tools/call result; oversized output is cut down to a preview instead of flooding the client, and the whole
 *  result is written to a JSON file (in the write root, else the storage root, else the system's temporary folder)
 *  whose path the answer gives, so none of it is out of reach. */
/** Every answer is compact JSON in the text part (no pretty-printing) beside structuredContent: the MCP spec asks for the serialized result in a text block, and a client that reads only text must not lose the rows. */
/** A result written whole to a JSON file in the write root (else the storage root, else the system's temporary folder): its path, or null when it cannot be written. */
function writeResultFile(tool: string, text: string, ext = 'json'): string | null {
  try {
    const dir = writeBase() ?? join(tmpdir(), 'p6clone-results');
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const base = tool.replace(/[^\w-]+/g, '_');
    let file = join(dir, `${base}-result-${stamp}.${ext}`);
    for (let i = 2; existsSync(file); i++) file = join(dir, `${base}-result-${stamp}-${i}.${ext}`);
    writeOutWith(file, (put) => { for (let at = 0; at < text.length; at += 1 << 22) put(text.slice(at, at + (1 << 22))); });
    return file;
  } catch { return null; /* the caller still answers */ }
}
/** What an edit changed, as the answer says it: each changed field with its old and new value (the first LISTED; all of them in a file when there are more), and, when the edit leaves the saved dates not current, the one shared sentence. */
function confirmChanges(s: Session): { changes?: FieldChange[]; changes_total?: number; changes_note?: string; stale: string[] } {
  const last = s.history[s.history.length - 1];
  if (!last) return { stale: [] };
  const { changes, datesAffected, datesCleared, offBaseline } = describeChanges(s.db, last.j, s.hpd);
  const state = datesAffected ? storedDatesState(s.db) : null;
  // (with the sentences about the saved dates: what else the edit left for the agent to know, here Activity IDs that no longer pair with a baseline)
  const stale = [...offBaselineNotes(offBaseline), ...(state ? [...state.loops.map((l) => loopStopsDates(l.projs, l.loops)), ...(datesCleared ? state.notStored.map(datesNotStored) : []), ...state.stale.map((x) => datesNotCurrent(x.proj, x.differ, x.open, false, x.keptBy))] : [])];
  if (!changes.length) return { stale };
  if (changes.length <= LISTED) return { changes, stale };
  // (the project column is there when the file has several projects: the same Activity ID can be in more than one)
  const withProject = changes.some((c) => c.project != null);
  const csv = [withProject ? 'id,project,field,old,new' : 'id,field,old,new', ...changes.map((c) => [c.id, ...(withProject ? [c.project ?? ''] : []), c.field, c.old ?? '', c.new ?? ''].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\r\n');
  const file = writeResultFile('edit_changes', csv, 'csv');
  return { changes: changes.slice(0, LISTED), changes_total: changes.length, changes_note: listCut(LISTED, changes.length, file ?? undefined), stale };
}
export function toolResult(out: unknown, isError: boolean, tool?: string) {
  let text = JSON.stringify(out);
  releaseIfGrown();
  let structured = out && typeof out === 'object' && !Array.isArray(out) ? out : { result: out };
  // a page of a reading tool larger than the rule: the rows that fit, and the next page right after them (a job's page too, in
  // the `result` job_status gives)
  const page = ((): Record<string, unknown> | null => {
    if (text.length <= config.maxResponseChars) return null;
    const room = config.maxResponseChars - Math.min(2048, Math.floor(config.maxResponseChars / 4));
    const top = fitPage(out, room);
    if (top || tool !== 'job_status' || !out || typeof out !== 'object' || !('result' in out)) return top;
    const o = out as Record<string, unknown>;
    const inner = fitPage(o.result, room - JSON.stringify({ ...o, result: null }).length);
    return inner ? { ...o, result: inner } : null;
  })();
  if (page) {
    structured = page;
    text = JSON.stringify(page);
  } else if (text.length > config.maxResponseChars) {
    // an answer fetched through job_status is the answer of the tool that ran: its file and its advice are that tool's
    const via = tool === 'job_status' && out && typeof out === 'object' && typeof (out as { tool?: unknown }).tool === 'string' ? (out as { tool: string }).tool : null;
    const forTool = via ?? tool;
    const saved = writeResultFile(forTool ?? 'result', text);
    // a hint naming only the arguments of this tool that make an answer smaller
    const known = Object.keys(((ENGINE_TOOLS.find((t) => t.name === forTool)?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties) ?? {});
    const asks = ['limit', 'offset', 'max_rows', 'project', 'period', 'from', 'to'].filter((k) => known.includes(k));
    const ask = asks.length && forTool ? `, or call ${forTool} again asking for less (its ${asks.join(', ')})` : '';
    // the platform's rule: cut by structure (every note, file name and count of the answer kept as they are, lists shortened with a
    // count of the rest), room left for the note that says so
    const cut = cutAnswer(out, text, config.maxResponseChars - Math.min(2048, Math.floor(config.maxResponseChars / 4)));
    const cutBody = cut.value && typeof cut.value === 'object' && !Array.isArray(cut.value) ? (cut.value as Record<string, unknown>) : { result: cut.value };
    // a page cut this way continues right after the rows it kept (a job's page too, in job_status's `result`)
    const inner = tool === 'job_status' && out && typeof out === 'object' && cutBody.result && typeof cutBody.result === 'object' && !Array.isArray(cutBody.result)
      ? pagedCut((out as Record<string, unknown>).result, cutBody.result as Record<string, unknown>) : null;
    const body = inner ? { ...cutBody, result: inner } : pagedCut(out, cutBody);
    structured = { ...body, result_truncated: truncationNote(text.length, cut, saved, ask), ...(saved ? { written: [...(Array.isArray(body.written) ? body.written : []), saved] } : {}) };
    text = JSON.stringify(structured);
  }
  return { content: [{ type: 'text', text }], structuredContent: structured, isError };
}

export const SERVER_INFO = { name: 'p6-clone', title: 'P6 Clone (headless Primavera P6)', version: VERSION };
export const INSTRUCTIONS = 'Open an XER with open_file (or new_project): keep the handle (for editing) and the owner_key (for save, close and undoing others\' work). Then query, edit, schedule, check, run reports, Monte Carlo; save writes the file. Several agents may share one handle: calls run one at a time, undo and redo act on your own changes (pass caller). Every error has a code and a hint: follow the hint (busy: retry after retry_after seconds; unknown_handle: open the file again). Long work can run with async: true and job_status.';
/** The arguments naming files a tool reads (the White Hat IQ platform stages them before the call; a tool not listed reads
 *  none). "updates[].path" and "settings.font_path" are inside an argument. */
const FILES: Record<string, { read: string[]; opens: boolean }> = {
  // (item 64, D: new_project opens a document without a file, as the craft forks' new says it: the platform reads this, not the tool's name)
  open_file: { read: ['path'], opens: true }, new_project: { read: [], opens: true }, compare: { read: ['path', 'model'], opens: false }, import_file: { read: ['path'], opens: false }, transfer_progress: { read: ['path'], opens: false }, import_excel: { read: ['path'], opens: false },
  export_pdf: { read: ['settings.font_path'], opens: false }, run_report: { read: ['settings.font_path'], opens: false },
  windows_analysis: { read: ['updates[].path'], opens: false },
  ...forensicFiles(),
  ...FOURD_FILES,
  ...LOB_FILES,
};
/** Tools annotated as changing the project (readOnlyHint false) that only do so with one of their options: the arguments that, when truthy, make
 *  the call change the project (the annotation is per tool and cannot say "only with this option"; the platform reads this). Checked against the
 *  handlers (analysis.ts): float_paths writes the Float Path columns with write; crash_schedule and optimize_schedule change durations (and write
 *  the WHIQ fields) only with apply; tia adds a project
 *  copy only with keep. Not listed, because the annotation already says it: the read-only analysis tools (check_schedule, dcma_14, lint,
 *  progress_curves, resource_histogram, evaluate_batch, windows_analysis, compare, evaluate, earned_value, monte_carlo: they change nothing in the
 *  project, whatever the arguments; evaluate has no keep) and schedule (F9 always changes the project). */
export const WRITES_WHEN: Record<string, string[]> = { float_paths: ['write'], crash_schedule: ['apply'], optimize_schedule: ['apply'], tia: ['keep'] };
/** P6CLONE_TOOLSETS (e.g. "core,analysis,4d,lob"): a host that wants fewer tools lists only some groups; default all. */
const toolsetOf = (name: string) => (FOURD_NAMES.has(name) ? '4d' : LOB_NAMES.has(name) ? 'lob' : ANALYSIS_NAMES.has(name) ? 'analysis' : 'core');
const ANALYSIS_NAMES = new Set([...ANALYSIS_TOOLS((x) => x).map((t) => t.name), ...forensicNames()]);
/** Tools that can run long on a project (the analysis tools; Monte Carlo, levelling, F9, progress updates, imports into the project and progress transfers, what-if evaluation; LOB plans;
 *  PDF, Excel and report files): they run in a worker thread on a copy of the project (compute.ts). Not here, and why: file opens and saves
 *  (they create or serialise the session's database), edit/undo/redo (finite, fast operations on the database itself), the lookups, and the 4D
 *  tools (they work on models held in this process; their heavy parts already run in worker processes). */
/** (item 68) What prints the schedule is taken as P6 takes it, or refused naming the field and what it takes: an unknown filter printed
 *  every activity, a paper or font size outside the lists printed the default, an unknown group or sort the default, and a setting it
 *  does not have did nothing — all without a word. `layout`: the call also takes filter, group_by and sort_by (a report does not). */
function checkPrint(a: Record<string, any>, s: Session, layout = true): void {
  const st = a.settings;
  if (st != null) {
    if (typeof st !== 'object' || Array.isArray(st)) fail('bad_input', '"settings" is an object of print settings, so nothing was printed.', PRINT_GUIDE);
    const names = 'paper, landscape, margins, font_pt, content, table_share, columns, show_links, show_baseline, show_legend, show_grid, range, from, to, header, footer, font_path';
    for (const [k, v] of Object.entries(st as Record<string, unknown>)) {
      const c = k.replace(/_([a-z])/g, (_, x: string) => x.toUpperCase());
      const bad = (what: string): never => fail('bad_input', `settings.${k} takes ${what}; it was sent as ${JSON.stringify(v)}, so nothing was printed.`, `Send settings.${k} as ${what}, or leave it out for P6's default.`);
      const part = (sub: string, ok: string[], each: (x: unknown) => boolean, what: string) => {
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          if (!ok.includes(pk)) fail('bad_input', `settings.${k}.${pk} is not part of ${sub}, so nothing was printed.`, `${sub} takes ${ok.join(', ')}.`);
          if (!each(pk === 'show' ? { show: pv } : pv)) fail('bad_input', `settings.${k}.${pk} takes ${pk === 'show' ? 'true or false' : what}; it was sent as ${JSON.stringify(pv)}, so nothing was printed.`, `Send settings.${k}.${pk} as ${pk === 'show' ? 'true or false' : what}.`);
        }
      };
      switch (c) {
        case 'paper': if (typeof v !== 'string' || !Object.keys(PAPERS).some((p) => p.toLowerCase() === v.toLowerCase())) bad(`one of ${Object.keys(PAPERS).join(', ')}`); break;
        case 'landscape': case 'showLinks': case 'showBaseline': case 'showLegend': case 'showGrid': if (typeof v !== 'boolean') bad('true or false'); break;
        case 'fontPt': if (typeof v !== 'number' || !(v >= 5 && v <= 14)) bad('a number from 5 to 14 (points)'); break;
        case 'tableShare': if (typeof v !== 'number' || !(v >= 10 && v <= 90)) bad('a number from 10 to 90 (the % of the width for the columns)'); break;
        case 'content': if (v !== 'both' && v !== 'table' && v !== 'gantt') bad('"both", "table" or "gantt"'); break;
        case 'range': if (v !== 'project' && v !== 'custom') bad('"project" or "custom" (with from and to)'); break;
        case 'from': case 'to': if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) bad('a date, YYYY-MM-DD'); break;
        case 'columns': if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) bad('a list of column ids (e.g. ["task_code", "task_name", "start", "finish"])'); break;
        case 'fontPath': if (typeof v !== 'string') bad('the path of a TrueType font (.ttf)'); break;
        case 'margins':
          if (typeof v !== 'object' || v === null || Array.isArray(v)) bad('{top, bottom, left, right} in mm');
          part('the margins', ['top', 'bottom', 'left', 'right'], (x) => typeof x === 'number' && x >= 0 && x <= 60, 'a number from 0 to 60 (mm)');
          break;
        case 'header': case 'footer':
          if (v === false) break;
          if (typeof v !== 'object' || v === null || Array.isArray(v)) bad('{show, left, center, right} (or false: none)');
          part(`the ${c}`, ['show', 'left', 'center', 'right'], (x) => (typeof x === 'object' && x !== null && 'show' in x ? typeof (x as { show: unknown }).show === 'boolean' : typeof x === 'string'), 'text (variables such as [Page] of [Pages])');
          break;
        default: fail('bad_input', `settings.${k} is not a print setting, so nothing was printed.`, `The print settings: ${names}.${layout && ['filter', 'group_by', 'sort_by', 'groupBy', 'sortBy'].includes(k) ? ` ${k} is an argument of its own, beside settings.` : ''}`);
      }
    }
  }
  if (!layout) return;
  if (a.filter != null && a.filter !== '') {
    const f = String(a.filter);
    const own = userFilters(s.db);
    if (!(f in PRINT_FILTERS) && !own.some((u) => `user:${u.id}` === f)) fail('bad_input', `filter "${f}" is not a filter, so nothing was printed.`, `The filters: ${Object.entries(PRINT_FILTERS).map(([id, [title]]) => `${id} (${title})`).join(', ')}${own.length ? `; the project's own: ${own.map((u) => `user:${u.id} (${u.name})`).join(', ')}` : ''}.`);
  }
  if (a.group_by != null && a.group_by !== 'wbs' && a.group_by !== 'none') fail('bad_input', `group_by takes "wbs" or "none"; it was sent as ${JSON.stringify(a.group_by)}, so nothing was printed.`, 'Send "wbs" (the WBS bands, P6\'s default) or "none".');
  if (a.sort_by != null && a.sort_by !== '') {
    const v = String(a.sort_by);
    const col = /^col:([^:]+)(:desc)?$/.exec(v);
    if (!['task_code', 'task_name', 'total_float', 'finish', 'start'].includes(v) && !(col && COLUMN_BY_ID.get(col[1]))) fail('bad_input', `sort_by "${v}" is not a sort, so nothing was printed.`, 'Send start (the default), finish, total_float, task_code, task_name, or a column as "col:<id>" ("col:<id>:desc" descending).');
  }
}

const OFFLOAD = new Set([...ANALYSIS_NAMES, 'monte_carlo', 'level_resources', 'schedule', 'update_progress', 'import_file', 'transfer_progress', 'evaluate', 'review', 'validate', 'export_pdf', 'export_excel', 'lob_create', 'lob_edit', 'lob_takt', 'lob_forecast', 'lob_import']);
const offloads = (name: string, a: Record<string, any>) => computeWorkers() !== 0 && (OFFLOAD.has(name) || (name === 'run_report' && !!a.path));
/** What the texts say of the owner key, as it holds on THIS server: it is required for save and close over HTTP (and over stdio only when started with
 *  --require-owner-key); undoing another caller's change needs it everywhere. Where it is not required, no caller is told of a need that does not exist. */
const forThisServer = (text: string): string => (config.requireOwnerKey ? text : text
  .replace('(needs owner_key)', '(owner_key is not required by this server; one that is given must be the project\u2019s)')
  .replace('(for save, close and undoing others\' changes)', '(for undoing others\' changes; this server does not require it for save or close)')
  .replace('(for save, close and undoing others\' work)', '(for undoing others\' work; this server does not require it for save or close)'));
export const instructions = (): string => forThisServer(INSTRUCTIONS + RESULT_FILES_DOC);
const inToolsets = (set: string) => { const sets = process.env.P6CLONE_TOOLSETS ? new Set(process.env.P6CLONE_TOOLSETS.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) : null; return !sets || sets.has(set); };
/** Removed for the agent (item 29.4, owner 2026-11-29), kept for the desktop app's panels: their guidance is in the platform's skills.
 *  (optimize_schedule, the HRM reasoner, is the agent's again: owner 2026-11-30, item 29.6.) */
const DESKTOP_ONLY = new Set(['tia', 'windows_analysis', 'crash_schedule', 'review']);
/** Implementations an agent's tool runs inside another (activity_table's filters, read_table's list of tables). */
const INSIDE = new Set(['find_activities', 'critical_path', 'list_tables']);
const AGENT = buildAgentTools(ENGINE_TOOLS as ToolDef[], (n) => !DESKTOP_ONLY.has(n) && !INSIDE.has(n));
const agentSet = (name: string) => SPECS.find((x) => x.name === name)?.set ?? toolsetOf(name);
/** The way to change an LOB plan, as this server offers it (review of item 64: a server without the lob toolset named an operation it
 *  calls unknown). */
const lobHint = (): string => (offered('lob_edit')
  ? 'Use the edit operation lob_edit ({op: "lob_edit", operations: […]}) for an LOB plan\u2019s durations, crews, locations and logic; progress, notes, resources and other codes edit as usual.'
  : 'This server does not offer the LOB operations (P6CLONE_TOOLSETS has no lob): change the plan where they are offered (Extensions > LOB in the app); progress, notes, resources and other codes edit as usual.');
/** An implementation this server offers (its toolset is on): edit's operations that run one follow it (item 64 C). */
const offered = (impl: string): boolean => inToolsets(toolsetOf(impl));
/** The engine's implementations with their definitions (the desktop app's panels and the engine's own tests; an agent is given toolsList). */
export const engineToolsList = () => ENGINE_TOOLS.filter((t) => inToolsets(toolsetOf(t.name))).map((t) => ({ ...t, description: forThisServer(t.description) })).map((t) => (FILES[t.name] || WRITES_WHEN[t.name] ? { ...t, _meta: { ...(FILES[t.name] ? { 'whiq/files': FILES[t.name] } : {}), ...(WRITES_WHEN[t.name] ? { 'whiq/writes_when': WRITES_WHEN[t.name] } : {}) } } : t));
/** The files an agent's tool reads (the platform stages them before the call) and the arguments that make it change the project: its parts'
 *  together (item 29.4: a merged tool reads what any of its implementations reads). */
const agentFiles = (name: string): { read: string[]; opens: boolean } | undefined => {
  const spec = SPECS.find((x) => x.name === name);
  const impls = spec ? [...spec.parts.map((p) => p.impl), ...(spec.sections ?? []).map((x) => x.impl)] : [name];
  const got = impls.map((n) => FILES[n]).filter(Boolean);
  return got.length ? { read: [...new Set(got.flatMap((f) => f.read))], opens: got.some((f) => f.opens) } : undefined;
};
const agentWritesWhen = (name: string): string[] | undefined => WRITES_WHEN[name];
export const toolsList = () => {
  return AGENT.tools.filter((t) => inToolsets(agentSet(t.name))).map((t) => ({ ...t, description: forThisServer(t.description + AGENT.opsLine(t.name, offered)) })).map((t) => { const f = agentFiles(t.name), w = agentWritesWhen(t.name); return f || w ? { ...t, _meta: { ...(f ? { 'whiq/files': f } : {}), ...(w ? { 'whiq/writes_when': w } : {}) } } : t; });
};

// ---------------------------------------------------------------- start
export function housekeeping(): void { setInterval(() => { try { sweepIdle(); sweepJobs(); } catch { /* keep serving */ } }, 60000).unref(); }

const isMain = isMainThread && (() => { try { return /server\.(ts|js|cjs)$|p6clone-mcp/.test(process.argv[1] ?? ''); } catch { return false; } })();
// a compute worker (compute.ts): the same server code, serving one tool call at a time on a copy of a project
if (!isMainThread && (workerData as { p6Compute?: boolean } | null)?.p6Compute) startComputeWorker(run, (f) => { writeNotice = f; return writeTag; });
answerReasoner(reasonerStatus);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  setRoot(opt('root') ?? process.env.P6CLONE_ROOT ?? null);
  setRoots(opt('automation-read-root'), opt('automation-write-root'));
  // AGREED LIMIT (owner, 2026-11-28): 2 s — a changed project is written to its recovery copy this long after its last change (P6CLONE_CHECKPOINT_MS sets another) — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement.
  config.checkpointMs = envNumber('P6CLONE_CHECKPOINT_MS', 2000);
  const adopted = adoptRecovery();
  if (adopted.length) process.stderr.write(`P6 Clone: ${adopted.length} project(s) from a server that is no longer running are back under their handles.\n`);
  housekeeping();
  // SIGHUP: a terminal closed (on Windows, the console window); SIGBREAK: Ctrl+Break on Windows
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] as const : [])] as const) process.on(sig, () => shutdown(sig));
  if (args.includes('--http')) {
    config.requireOwnerKey = !args.includes('--no-owner-key');
    // not awaited: http/stdio import this module, so it must finish evaluating first
    // AGREED LIMIT (owner, 2026-11-28): port 8765, host 127.0.0.1 — the HTTP mode's address when none is given — why: item 26 rule 4, "Defaults - agreed" — arbitrary by agreement (loopback is the safe default).
    const portGiven = opt('port') ?? process.env.P6CLONE_PORT, port = portGiven == null || portGiven === '' ? 8765 : Number(portGiven);
    if (!Number.isInteger(port) || port < 0 || port > 65535) { process.stderr.write(`P6 Clone: ${opt('port') != null ? '--port' : 'P6CLONE_PORT'} must be a whole number from 0 (any free port) to 65535 (got ${JSON.stringify(portGiven)}).\n`); process.exit(2); }
    void import('./http.ts').then(({ startHttp }) => startHttp({ port, host: opt('host') ?? '127.0.0.1', token: opt('token') ?? process.env.P6CLONE_TOKEN ?? null }));
  } else {
    config.requireOwnerKey = args.includes('--require-owner-key');
    void import('./stdio.ts').then(({ startStdio }) => startStdio());
  }
}
