// The shared wording of the notes the schedule tools put in their answers. A note exists only when something was left out, replaced by a default or repaired
// (including "not assessed" with its reason), a list was cut, the call was refused, P6's own schedule log says it, or an edit confirms what it changed.
// One plain sentence each, said once, and the SAME sentence in every tool: the families below are the only place that spells them. A tool that needs one calls the
// function here; it never words its own. (Answers carry them in one field, `notes`, a list of these sentences.)

/** "1 activity", "0 activities", "2 activities": the count and its noun, grammar right for 0, 1 and many. */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** P6's names for the constraint codes (the one place that spells them). */
export const CSTR_NAME: Record<string, string> = {
  CS_MSO: 'Start On', CS_MSOA: 'Start On or After', CS_MSOB: 'Start On or Before',
  CS_MEO: 'Finish On', CS_MEOA: 'Finish On or After', CS_MEOB: 'Finish On or Before',
  CS_MANDSTART: 'Mandatory Start', CS_MANDFIN: 'Mandatory Finish', CS_ALAP: 'As Late As Possible',
};
/** A constraint by its P6 name (an unknown code is given as it is). */
export const cstrName = (code: string): string => CSTR_NAME[code] ?? code;

/** Work minutes as days on a calendar with `hoursPerDay` hours in its day, at most two decimals ("-96", "0.5"). */
// AGREED LIMIT (owner, 2026-11-28): 8 hours a day — where no calendar or hours_per_day gives the day, it is 8 hours, P6's own default (the answers say the hours used) — why: item 26 rule 4, "Defaults - agreed" — necessary because a day must have hours.
export const minutesToDays = (minutes: number, hoursPerDay: number): number => Math.round((minutes / 60 / (hoursPerDay || 8)) * 100) / 100;
/** A number of days as text: "1 day", "-4 days", "0.5 days". */
export const daysText = (days: number): string => `${days} ${Math.abs(days) === 1 ? 'day' : 'days'}`;
/** Hours as days on a calendar with `hoursPerDay` hours in its day, as text. */
export const hoursAsDays = (hours: number, hoursPerDay: number): string => daysText(Math.round((hours / (hoursPerDay || 8)) * 100) / 100);

// AGREED LIMIT (owner, 2026-11-12): 25 — activities and fixes an analysis answer lists per check, and per ranked list of the Monte Carlo answer (criticality, sensitivity, milestones) — fixed, no agent argument — why: enough examples to see the pattern; a round number with no calculation behind it; harmless because the full lists are always written to the result file and named in the answer — arbitrary by agreement.
// AGREED LIMIT (owner, 2026-11-28, item 26 rule 3 "Lists inside Answers, Agreed"): the same 25, with the total and every item in a file, for EVERY list
// an answer of this server gives inside a result (findings, changes, notes, examples, unmatched rows, critical lists, curve points, names in a
// sentence); a READING tool (activity_table, read_table, find_activities and the other lookups, run_report) returns what is asked instead, and
// the answer-size rule (mcp/answerCap.ts) keeps a very long answer whole in a file — arbitrary by agreement.
export const LISTED = 25;
/** `n` items spread evenly over `list`, the first and the last always among them (a curve's points: its shape, not its first part). */
export const evenly = <T,>(list: T[], n: number): T[] => (list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]));
/** Where every name of a cut list goes: the MCP server sets this to its result-file writer (the same list, the same file); the CLI and the desktop set
 *  none, and the sentence gives the total without a file. */
let listWriter: ((what: string, names: string[]) => string | null) | null = null;
export const setListWriter = (w: typeof listWriter): void => { listWriter = w; };
/** Every item of a cut list in a file, by the writer set (null: none set, or it could not be written). */
export const listFile = (what: string, names: string[]): string | null => listWriter?.(what, names) ?? null;
/** Names in a sentence (a refusal, a reason) by the list rule: the first LISTED, then how many more, the total and the file that holds every one. Short lists are given whole. */
export const namesText = (names: string[], what = 'names', sep = ', '): string => {
  if (names.length <= LISTED) return names.join(sep);
  const file = listFile(what, names);
  return `${names.slice(0, LISTED).join(sep)} and ${names.length - LISTED} more (${names.length} in total${file ? `, all in ${file}` : ''})`;
};
// AGREED LIMIT (owner, 2026-11-28): 80 characters — a value or a line of the file quoted in a finding or a repair's reason; longer, its first 80 are
// quoted and its length said (the finding names the line, the way to the rest) — why: item 26 rule 3 (classified in item 76) — necessary because a
// finding is made for every damaged line or value, and quoting each whole would hold a damaged file twice in memory.
export const QUOTED = 80;
/** A value of the file in a sentence, in quotes: whole when it is short, else its first QUOTED characters and its length. */
export const quoted = (text: string): string => (text.length <= QUOTED ? `"${text}"` : `"${text.slice(0, QUOTED)}…" (the first ${QUOTED} of its ${text.length.toLocaleString('en-US')} characters)`);
/** The same rule for a value given as a field of its own (a change's old value), not in quotes. */
export const clipped = (text: string): string => (text.length <= QUOTED ? text : `${text.slice(0, QUOTED)}… (the first ${QUOTED} of its ${text.length.toLocaleString('en-US')} characters)`);
/** Whole sentences (problems of a refusal) by the same rule: the first LISTED, then how many more, the total and the file. */
export const sentencesText = (list: string[], what = 'problems'): string => {
  if (list.length <= LISTED) return list.join(' ');
  const file = listFile(what, list);
  return `${list.slice(0, LISTED).join(' ')} And ${list.length - LISTED} more (${list.length} in total${file ? `, all in ${file}` : ''}).`;
};

/** A condition of the DATA that stops a tool (a project with no activities, a schedule that cannot be calculated): the tool answers it as a plain refusal that names the cause and the next step, never as a fault of the server. */
export class DataError extends Error {
  code: string; hint: string;
  constructor(code: string, message: string, hint: string) { super(message); this.code = code; this.hint = hint; }
}


// ---- the families (one function each; tests/notes-rule.test.ts walks every tool's answer against them) ----

/** The first letter capital ("opens", "Opens"): a sentence starts a note. */
export const cap = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** A list of parts as words: "a", "a and b", "a, b and c". */
export const andList = (parts: string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

/** Missing baseline, as the reason of a part that is not assessed. `argument`: the tool takes a `baseline` argument. `notInFile`: one IS assigned, and the file was exported without it. */
export const baselineReason = (proj: string, argument: boolean, which = 'project', notInFile = false, saved: string[] = []): string => (notInFile
  ? `the ${baselineWord(which)} of ${proj} is not in this file (the file was exported without it); export the file with its baselines${argument ? ', or pass baseline to name one that is in it' : ''}`
  // ("project baseline", P6's name for it: a project can have a primary, secondary or tertiary baseline and no project baseline, and "no baseline" would be false of it)
  : saved.length ? `no ${baselineWord(which)} is assigned to ${proj}; ${savedText(saved)}: assign ${saved.length === 1 ? 'it' : 'one'} with edit assign_baseline${argument ? `, or pass ${saved.length === 1 ? 'it' : 'one'} as baseline` : ''}`
  : `no ${baselineWord(which)} is assigned to ${proj}; assign one with edit assign_baseline${argument ? ', or pass baseline' : ''}`);
/** The baselines saved in the file and not assigned, as a clause. */
const savedText = (saved: string[]): string => `${namesText(saved)} ${saved.length === 1 ? 'is' : 'are'} saved in the file`;
/** Missing baseline, a check left out. */
export const baselineLeftOut = (part: string, proj: string, argument: boolean, which = 'project'): string => notAssessed(part, baselineReason(proj, argument, which));
/** Missing baseline, the current budget and dates stood in. */
export const currentPlanUsed = (projs: string[], argument = false, notInFile = false, saved: string[] = []): string => (notInFile
  ? `The project baseline of ${projectsText(projs)} is not in this file (the file was exported without it): the current budget and dates were used; export the file with its baselines to measure against it.`
  : `No project baseline is assigned to ${projectsText(projs)}: the current budget and dates were used; ${saved.length ? `${savedText(saved)}: assign ${saved.length === 1 ? 'it' : 'one'}` : 'assign one'} with edit assign_baseline${argument ? ', or pass baseline' : ''}.`);
/** No project baseline is assigned and another assigned one stood in (the primary baseline, BL1): which one. */
export const baselineChosen = (proj: string, baseline: string, which: string): string => `No project baseline is assigned to ${proj}: ${baseline}, ${which}, was used.`;
/** A baseline by its argument value (`project`, `bl1`, a saved name) for the sentences above. */
export const baselineWord = (which: string): string => (which === 'project' ? 'project baseline' : /^bl\d$/i.test(which) ? `${which.toUpperCase()} baseline` : `baseline ${which}`);

/** No data date and no planned start: nothing can be calculated. The one state sentence for every tool: a refusal where the tool calculates (the two halves below), a note where it only reads. `arg`: the date argument the tool takes. */
export const noDateNoStartWrong = (ids: string[]): string => `${projectsText(ids)} ${ids.length === 1 ? 'has' : 'have'} no data date and no planned start: nothing can be calculated`;
export const noDateNoStartInstead = (arg = 'data_date'): string => `set one with edit set_project (planned start) or pass ${arg}`;
export const noDateNoStart = (ids: string[], arg = 'data_date'): string => `${noDateNoStartWrong(ids)}; ${noDateNoStartInstead(arg)}.`;
export const noDateNoStartRefusal = (ids: string[], arg = 'data_date'): { message: string; hint: string } => refusal(noDateNoStartWrong(ids), noDateNoStartInstead(arg));
/** No data date: the planned start stood in (null: there is none either: the state sentence). */
export const noDataDateUsed = (proj: string, plannedStart: string | null): string => (plannedStart == null ? noDateNoStart([proj]) : `${proj} has no data date: the planned start ${plannedStart} was used. Set one with schedule data_date.`);
/** No data date, said by a tool that only reports it (the schedule, not this tool, uses the planned start). */
export const noDataDateWouldUse = (proj: string, plannedStart: string | null): string => (plannedStart == null ? noDateNoStart([proj]) : `${proj} has no data date: schedule uses the planned start ${plannedStart}. Set one with schedule data_date.`);
/** A save wrote the planned start a schedule had assumed as the data date. */
export const dataDateWritten = (proj: string, date: string): string => `${proj} had no data date: ${date} (its planned start) was written as the data date.`;
/** The reason a part that needs a data date is not assessed. `proj`: the Project IDs, joined as projectsText does. */
export const noDataDateReason = (proj: string, arg: string | null = 'status_date'): string => `${proj} has no data date; ${arg ? `pass ${arg}` : 'set one with schedule data_date'}`;
/** No data date, in a tool that needs one and takes `status_date`: the part that is not assessed, with its reason. The one sentence for every such tool. */
export const noDataDateNotAssessed = (proj: string, part = 'checks that need a data date', arg: string | null = 'status_date'): string => notAssessed(part, noDataDateReason(proj, arg));
/** A report whose baseline columns have nothing to show, or whose rows were chosen without a baseline: what, and why (the shared baseline reason). */
export const reportWithoutBaseline = (columns: string[], rule: string | undefined, reason: string, only: string[] = []): string => {
  const cols = columns.length ? `${andList(columns)} ${columns.length === 1 ? 'is' : 'are'} empty` : '';
  const chosen = rule && only.length ? rule.replace('the activities listed are those', 'those listed are the ones') : rule ?? '';
  return `${only.length ? `for the activities of ${projectsText(only)}, ` : ''}${[cols, chosen].filter(Boolean).join(' and ')}: ${reason}.`.replace(/^./, (c) => c.toUpperCase());
};
/** A report's baseline columns, for the activities of a project that HAS its baseline and are not in it (added since it was saved): empty, and why. */
export const reportNotInBaseline = (columns: string[], proj: string, baseline: string, ids: string[]): string =>
  `${andList(columns)} ${columns.length === 1 ? 'is' : 'are'} empty for ${ids.length} ${ids.length === 1 ? 'activity' : 'activities'} of ${proj} that ${ids.length === 1 ? 'is' : 'are'} not in its baseline ${baseline}: ${namesText(ids)}.`;
/** CPLI has no remaining critical path length to divide by: the reason, read from the activities (`open` = activities with no actual finish;
 *  `finish` = the latest finish of the project's rows, actual or forecast). Never "the project is complete" unless every activity is: saved dates
 *  that were not calculated for this data date give the same zero. The length is working time of the project's default calendar, so that is said. */
export const noCriticalPathLeft = (proj: string, statusDate: string, finish: string, open: number): string => open
  ? `the latest finish of ${proj} (${finish}) is not after the status date (${statusDate}) in working time of the project’s default calendar, so there is no remaining critical path to measure; ${open} ${open === 1 ? 'activity is' : 'activities are'} not complete`
  : `every activity of ${proj} is complete, so there is no remaining critical path to measure`;
/** Projects with different data dates: which date was used. `dates` is "<Project ID> <date>" pairs. */
export const differentDataDates = (dates: { proj: string; date: string }[], used: string): string => `${projectsText(dates.map((d) => d.proj))} have different data dates (${namesText(dates.map((d) => d.date))}): ${used} was used; pass project to work on one.`;
/** Project IDs in a sentence: "A", "A and B", then the list rule (the first LISTED, how many more, the total). */
export const projectsText = (ids: string[]): string => (ids.length === 2 ? andList(ids) : namesText(ids));

/** evaluate {scenarios} with top left out, when more scenarios ran than it lists: the default, and the ways to the rest. */
export const scenariosListedFor = (top: number, total: number): string => `The activities whose dates moved are listed for the best ${top} of the ${total} scenarios (top, when not given); pass top to list them for more, or export for every scenario's.`;
/** optimize_schedule: remaining durations and lags that are not whole days, read rounded by the reasoner (its input is whole days). */
export const reasonerRounded = (durations: number, lags: number): string => `The reasoner plans in whole working days: ${andList([...(durations ? [`${plural(durations, 'remaining duration')}`] : []), ...(lags ? [plural(lags, 'lag')] : [])])} that ${durations + lags === 1 ? 'is' : 'are'} not whole days ${durations + lags === 1 ? 'was' : 'were'} read rounded (under half a day left: one day); the dates are measured with the real ones, a crashed activity's with its crashed whole days.`;
/** Risks whose probability percent in the file is outside 0-100 %: each read as the nearer end. `held`: "<Risk ID> <percent>" pairs. */
export const riskPercentHeld = (held: { id: string; pct: number }[]): string => `${held.length === 1 ? 'The probability' : 'The probabilities'} of ${namesText(held.map((h) => `${h.id} (${h.pct} %)`))} ${held.length === 1 ? 'is' : 'are'} outside 0-100 % and ${held.length === 1 ? 'was' : 'were'} read as the nearer end (0 or 100 %); correct ${held.length === 1 ? 'it' : 'them'} in the risk register.`;
/** An LOB import (Vico, Tactplan): the start used when the plan gives none, the hours a day a grid does not give, the years a Vico calendar's holidays are
 *  written for. The same sentences for the agent's lob_import and the desktop's import. */
export const lobImportNotes = (o: { start: string; ownStart: boolean; firstSegment?: string | null; vico: boolean; holidayYears?: [number, number] | null; tactplanHours?: number }): string[] => [
  ...(o.ownStart ? [] : [o.vico ? (o.firstSegment ? `The plan has no start date of its own: it starts at its first segment's start, ${o.start}.` : `The plan has no start date and no dated segment: it starts today, ${o.start}.`) : `The grid has no start date: the plan starts today, ${o.start}.`]),
  ...(o.tactplanHours != null ? [`A Tactplan grid gives no hours a day: each task works ${o.tactplanHours} hours a day (P6's default), so its durations in days are kept as the grid gives them.`] : []),
  ...(o.holidayYears ? [`The Vico calendar's holidays are written for ${o.holidayYears[0]} to ${o.holidayYears[1]}: a plan running past ${o.holidayYears[1]} has no holidays after it.`] : []),
];
/** A list cut: n of N shown, the file that holds all of them (none: said without a file). */
export const listCut = (shown: number, total: number | string, file?: string): string => `${shown} of ${total} shown${file ? `; all ${total} in ${file}` : ''}.`;
/** A part of an analysis that could not be computed, with its reason (a trailing full stop of the reason is dropped). */
export function notAssessed(part: string, reason: string): string { return `${cap(part)} not assessed: ${reason.replace(/\.$/, '')}.`; }
/** The notes of an answer as they are told: each sentence once, and the parts that are not assessed for the same reason in one sentence ("A, B and C not assessed: reason."). */
export function tidyNotes(list: string[]): string[] {
  // a project with no data date and no planned start has its state sentence: the "has no data date; pass status_date" reasons of the same project are not said again
  const stateIds = new Set(list.flatMap((n) => { const m = /^(.+?) (?:has|have) no data date and no planned start: nothing can be calculated; /.exec(n); return m ? [m[1]] : []; }));
  list = list.filter((n) => { const m = /^.+ not assessed: (.+) has no data date; pass status_date\.$/.exec(n); return !(m && stateIds.has(m[1])); });
  const seen = new Set<string>(), out: (string | { parts: string[]; reason: string })[] = [], by = new Map<string, { parts: string[]; reason: string }>();
  for (const n of list) {
    if (typeof n !== 'string' || !n || seen.has(n)) continue;
    seen.add(n);
    const m = /^(.+?) not assessed: (.+)\.$/.exec(n);
    if (!m || /^Not$/.test(m[1]) ) { out.push(n); continue; }
    let g = by.get(m[2]);
    if (!g) { g = { parts: [], reason: m[2] }; by.set(m[2], g); out.push(g); }
    g.parts.push(m[1]);
  }
  return out.map((x) => (typeof x === 'string' ? x : `${cap(andList(x.parts))} not assessed: ${x.reason}.`));
}
/** A call that is refused: what is wrong, and what to send instead (one sentence, said once). */
export const refused = (wrong: string, instead: string): string => `Refused: ${wrong}; ${instead}.`;
/** A refusal as the two halves of an error answer: what is wrong, and what to send instead (said once each). */
export const refusal = (wrong: string, instead: string): { message: string; hint: string } => ({ message: `Refused: ${wrong}.`, hint: `${cap(instead)}.` });
/** A refusal sentence ("Refused: wrong; instead." or a plain sentence) taken apart. */
export function splitRefusal(sentence: string): { wrong: string; instead: string } {
  const t = sentence.replace(/^Refused: /, '').replace(/\.$/, ''), i = t.indexOf('; ');
  return i < 0 ? { wrong: t, instead: '' } : { wrong: t.slice(0, i), instead: t.slice(i + 2) };
}
/** A refusal because the schedule cannot be calculated: `what` stopped, the reasons are the scheduler's own sentences ("Refused: wrong; instead." or a plain sentence), said once each: what is wrong in the message, what to do in the hint (none: no hint). */
export function scheduleRefusal(what: string, reasons: string[]): { message: string; hint: string | null } {
  const parts = reasons.map(splitRefusal);
  const instead = [...new Set(parts.map((p) => p.instead).filter(Boolean))].join('; ');
  return { message: `Refused: ${what}: ${parts.map((p) => p.wrong).join('; ')}.`, hint: instead ? `${cap(instead)}.` : null };
}
/** A repaired copy opened. */
export const openedRepaired = (file: string, repairs: number): string => `Opened a repaired copy: P6 would refuse ${file} as given; ${plural(repairs, 'repair')} made in memory, written only by save.`;
/** A finding's message without the advice it ends with ("; save with repair: true adds it", "; open_file lenient: true repairs it"): for a place that says what is wrong and leaves the next step to a note. */
export const withoutAdvice = (message: string): string => message.replace(/; (?:save with repair|open_file lenient|edit )[^;]*$/, '').replace(/([^.])$/, '$1.');
/** A fault the repair did not touch. */
export const notRepaired = (fault: string, how: string | null = 'save with repair: true fixes it'): string => `Not repaired: ${fault.replace(/\.$/, '')}${how ? `; ${how}` : ''}.`;
/** What a save to a format with no place for it did not write. `kinds` is "<kind> (<n>)". */
export const droppedOnSave = (format: string, kinds: string[], file?: string | null): string => `Not written to ${format}: ${kinds.join(', ')}; save as XER to keep ${kinds.length === 1 ? 'it' : 'them'}${file ? `; each field is listed in ${file}` : ''}.`;
/** A calendar the file does not define. */
export const defaultCalendarWeek = (name: string): string => `Calendar ${name} has no work week in the file: the default 5-day week (no holidays) is used.`;
/** The saved dates are not current (a tool that reads them). */
/** A project whose open activities carry no calculated dates at all (never scheduled). */
export const datesNotStored = (proj: string): string => `${proj} has no calculated dates for its open activities; run schedule first.`;
/** The saved dates of a project are not what a recalculation gives (edited since the last calculation, written by another tool, or levelled). The sentence states the fact and how to recalculate; it does not
 *  order a recalculation, which on a levelled programme throws the levelling away (owner 2026-11-13). `figures`: the answer judges from those dates (an analysis), so it says what its figures are of. */
export const datesNotCurrent = (proj: string, differ: number, open: number, figures = false, keptBy?: string): string => `The saved dates of ${proj} are not what a recalculation gives (${differ} of ${open} open ${open === 1 ? 'activity' : 'activities'} ${differ === 1 ? 'differs' : 'differ'})${figures ? ': these figures are of the saved dates' : ''}; ${keptBy ? `they are the dates ${keptBy} calculated, which a plain schedule keeps: schedule with data_date recalculates them` : 'run schedule to recalculate them'}.`;
/** A loop. */
export const loopNote = (ids: string[]): string => `${namesText(ids)} ${ids.length === 1 ? 'is' : 'are'} in a loop.`;
/** A loop stops the calculation of a project's dates: said by every analysis that judges from the saved dates (it still answers: owner 2026-11-13, as P6's reports open on a
 *  schedule F9 refuses). `figures`: the answer holds figures of those dates. */
export const loopStopsDates = (projs: string[], loops: string[][], figures = false): string =>
  `${projectsText(projs)} ${projs.length === 1 ? 'has' : 'have'} ${loops.length === 1 ? 'a loop' : `${loops.length} loops`} in ${projs.length === 1 ? 'its' : 'their'} logic (${loops.map((l) => namesText(l)).join('; ')}): schedule stops on ${loops.length === 1 ? 'it' : 'them'}${figures ? ', so these figures are of the saved dates' : ''}; change or delete one relationship of ${loops.length === 1 ? 'the loop' : 'each loop'}.`;
/** The scheduler's short loop sentence ("A and B are in a loop."): an answer that carries the sentence above does not repeat it. */
export const isShortLoopNote = (n: string): boolean => /^[^:]+ (?:is|are) in a loop\.$/.test(n);
/** Resources that are Material: a material is a quantity, not a crew, so its over-allocation is not judged. `ids` are Resource IDs. */
export const materialNote = (ids: string[]): string => `${plural(ids.length, 'resource')} ${ids.length === 1 ? 'is' : 'are'} Material: over-allocation is not assessed for a Material resource: ${namesText([...ids].sort())}.`;
/** Labor / Nonlabor resources with no Max Units/Time (0 or blank): their over-allocation is not judged. `ids` are Resource IDs. */
export const noLimitNote = (ids: string[]): string => `${plural(ids.length, 'resource')} ${ids.length === 1 ? 'has' : 'have'} no Max Units/Time, so ${ids.length === 1 ? 'its' : 'their'} over-allocation is not assessed: ${namesText([...ids].sort())}.`;
/** The two sentences above for a pair of lists, each only when it has a resource. */
export const notJudgedNotes = (x: { material: string[]; noLimit: string[] }): string[] => [...(x.material.length ? [materialNote(x.material)] : []), ...(x.noLimit.length ? [noLimitNote(x.noLimit)] : [])];
/** An actual date after the data date. */
export const actualAfterDataDate = (id: string, kind: 'start' | 'finish' | 'start and finish', dates: string, dataDate: string): string => `${id} has an actual ${kind} ${dates} after the data date ${dataDate}.`;
/** An activity that started before its predecessor finished. */
export const outOfSequence = (id: string, pred: string): string => `${id} started before its predecessor ${pred} finished.`;
/** No resource is assigned to any activity: as the reason of a part that is not assessed, and as the sentence of a tool that then has nothing to do (`verb`: chart, level). */
export const NO_RESOURCE_ASSIGNED = 'no resource is assigned to an activity';
export const noResourceAssigned = (verb: string): string => `${cap(NO_RESOURCE_ASSIGNED)}: nothing to ${verb}.`;
/** A duplicate row. `did` is what the tool did with it ("scheduled once", "counted once"). */
export const duplicateRow = (id: string, did: string): string => `Activity ${id} appears twice in the file; it was ${did} once; save with repair: true fixes it.`;
/** Whether a sentence is one of those (an answer that already names the repeated rows in full does not say them again). */
export const isDuplicateRowNote = (s: string): boolean => /^Activity .+ appears twice in the file; it was .+ once; save with repair: true fixes it\.$/.test(s);
/** A run that was cancelled. */
export const cancelledAfter = (done: number, total: number | null, steps: string, nothingChanged = true): string => `Cancelled after ${done}${total != null ? ` of ${total}` : ''} ${steps}: the result covers those only${nothingChanged ? '; nothing was changed' : ''}.`;
/** A job that is still running. */
export const stillWorking = (jobId: string): string => `Still working: call job_status with job_id ${jobId} for the result.`;
/** An answer too large to return whole: where all of it is. */
/** A tool given an argument it does not have. */
/** Activity IDs and baselines (P6 pairs an activity with its baseline activity by Activity ID). `baselines` are baseline names. */
export interface IdOffBaseline { id: string; project: string; baseline: string; baselineId: string; taken: boolean }
/** The sentence of an edit after which activities no longer have the Activity ID of their activity in a baseline (P6 pairs the two by Activity ID), with the
 *  call that gives the pair one ID again. One activity: named, with the ID the baseline has it under. Several: counted; the edit's `changes` hold the IDs. */
export function offBaselineNotes(off: IdOffBaseline[]): string[] {
  if (!off.length) return [];
  const bls = [...new Set(off.map((x) => x.baseline))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), one = bls.length === 1;
  const acts = [...new Set(off.map((x) => `${x.project}\u0000${x.id}`))];
  const why = 'P6 pairs an activity with its baseline by Activity ID';
  if (acts.length > 1) return [`${acts.length} activities no longer match ${one ? 'baseline' : 'baselines'} ${namesText(bls)} (${why}; changes lists the Activity IDs that changed); to keep the match, give each pair one Activity ID again (update_activity with new_id; for the baseline's activity add project: the baseline, in_baseline: true).`];
  const ids = [...new Set(off.map((x) => x.baselineId))];
  const knows = ids.length === 1 ? `which ${one ? 'has' : 'have'} it as ${ids[0]}` : `which have it as ${off.map((x) => `${x.baselineId} (${x.baseline})`).join(', ')}`;
  const taken = off.filter((x) => x.taken).map((x) => x.baseline);
  const how = taken.length
    ? `in ${namesText(taken)} ${off[0].id} is another activity's ID, so the two cannot be given one Activity ID there without renaming that one first`
    : `to keep the match, give it the same Activity ID there (update_activity id: "${ids.length === 1 ? ids[0] : 'its ID in the baseline'}", new_id: "${off[0].id}", project: ${one ? `"${bls[0]}"` : 'the baseline'}, in_baseline: true)`;
  return [`${off[0].id} no longer matches ${one ? 'baseline' : 'baselines'} ${namesText(bls)}, ${knows} (${why}); ${how}.`];
}
export const baselineWouldDuplicate = (baseline: string, ids: string[]): string => `Refused: in baseline ${baseline} ${ids.length === 1 ? 'the new Activity ID' : 'new Activity IDs'} ${namesText(ids)} ${ids.length === 1 ? 'is another activity\u2019s' : 'are other activities\u2019'}, so the baseline cannot be renumbered with the project. Choose another prefix or start, or pass skip_baselines_with_duplicates: true to renumber without that baseline (the renumbered activities then no longer match it).`;
/** A field an edit operation does not have (or did not read in the state it ran in): the operation ran without it. */
export const fieldNotUsed = (op: string, field: string): string => `${op} did not use "${field}": it is not a field of the operation, or this case had no use for it.`;
/** The agent's edit (item 64.1, rule A): the fields an operation did not read refuse the list, nothing changed. */
export const fieldsRefused = (op: string, fields: string[]): string => (fields.length === 1
  ? `${op} does not use "${fields[0]}": it is not a field of the operation, or this case has no use for it; send the operation without it.`
  : `${op} does not use ${fields.map((f) => `"${f}"`).join(', ')}: they are not fields of the operation, or this case has no use for them; send the operation without them.`);
export const argumentNotUsed = (tool: string, arg: string, has: string[]): string => `${tool} has no argument "${arg}"; the call ran without it. Its arguments are: ${has.join(', ')}.`;


/** After a leveling that moved something: where the leveled dates are, in P6's terms. */
export const leveledDatesNote = (preserve: boolean): string => (preserve
  ? 'The leveled dates are the activities\' Start and Finish (their Remaining Early dates), and the leveling\'s finish is the project\'s finish as leveled; Early Start, Early Finish, the late dates and Total Float are as they were before the leveling (Preserve scheduled early and late dates).'
  : 'Every date and float was recalculated with the leveling in it: the early dates are the leveled dates, and the late dates are brought forward where the resources do not allow them (Preserve scheduled early and late dates is off).');
/** A schedule calculation works the dates out again from the logic alone: said with every leveling that moved something. */
export const scheduleRemovesLeveling = 'schedule calculates the dates again without the resources\' limits, which removes this leveling; schedule with level_resources: true levels again after calculating.';

/** Codes held to `max` characters and kept unique with "-2", "-3"... (`caseless`: "AB" and "ab" clash, as P6's code values
 *  do): `code(full, label)` gives each its code once, and the lists
 *  tell a code that was longer and shortened from one that was not but was renamed because a shortened one had taken it (item 76,
 *  review: both were said as "shortened"). */
export function shortCodes(max: number, caseless = false) {
  const known = new Map<string, string>(), used = new Set<string>(), shortened: string[] = [], renamed: string[] = [];
  const key = (c: string) => (caseless ? c.toLowerCase() : c);
  const code = (full: string, label = full): string => {
    const k = known.get(full);
    if (k) return k;
    let c = full.slice(0, max);
    for (let n = 2; used.has(key(c)); n++) c = `${full.slice(0, max - String(n).length - 1)}-${n}`;
    used.add(key(c)); known.set(full, c);
    if (c !== full) (full.length > max ? shortened : renamed).push(`${label} → ${c}`);
    return c;
  };
  return { code, shortened, renamed };
}
/** The notes for `shortCodes`' lists: what was shortened past `max` and why (`why`, a clause), and what was renamed for a clash. */
export const codesShortened = (what: string, whats: string, max: number, why: string, s: { shortened: string[]; renamed: string[] }, tag: string): string[] => [
  ...(s.shortened.length ? [`${s.shortened.length === 1 ? `A ${what} was` : `${s.shortened.length} ${whats} were`} longer than ${max} characters and shortened, ${why}: ${namesText(s.shortened, `${tag}_shortened`)}.`] : []),
  ...(s.renamed.length ? [`${s.renamed.length === 1 ? `A ${what} was` : `${s.renamed.length} ${whats} were`} renamed, as a shortened one had taken ${s.renamed.length === 1 ? 'it' : 'theirs'}: ${namesText(s.renamed, `${tag}_renamed`)}.`] : []),
];
