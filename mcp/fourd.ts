// 4D tools of the MCP server: an IFC model attached to the project, element links (by hand and by rules), their
// gaps, the 4D key, and the packages for Navisworks, SYNCHRO and IFC4 4D tools (and back). Kept apart from server.ts.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { rows, type Db, type Row } from '../core/db.ts';
import { applyOps } from '../core/project/ops.ts';
import { writeP6XmlTo } from '../core/xml/p6xml.ts';
import { fenceListedModels, isNavisworks } from '../core/bim/nwd.ts';
import { UNUSED_HOURS, cachedModel, discardKeptChunks, fileHash, ifcOf, keptChunks, keptChunkSets, loadModel, loadNeeds, modelBytes, releaseModels, type KeptChunkSet, type LoadNeeds, type Model } from '../core/bim/model.ts';
import { checkRevitSize, isRevit, REVIT_MEMORY_PER_BYTE, RevitDiskFull, RevitTooLarge, rvtCached } from '../core/bim/rvt.ts';
import { isSynchro, spCached } from '../core/bim/synchroModel.ts';
import { attachModel, elementValue, export4dState, import4dState, linkByRules, linkElements, linkMaps, links, linkStatus, modelRow, rowLengthUnit, t4d, T4D, type Rule } from '../core/bim/link4d.ts';
import { items4d, README, searchSetsXml, timelinerCsv, type Imported4d } from '../core/bim/exchange4d.ts';
import { admit, budgetWords, raiseBudget, countArg, countMemory, effectiveBudget, fail, numArg, readCause, ToolError, freeMemory, pathArg, readFenced, reserveMemory, sessions, writeBase, type Session } from './runtime.ts';

// a server with a storage root reads an .nwf's models only beside it and inside the root (realpath checked by pathArg)
fenceListedModels(() => (readFenced() ? (p) => { try { pathArg(p); return true; } catch { return false; } } : null));
import type { AnalysisHelpers } from './analysis.ts';
import { ChunkNotKept, isLengthUnit, LENGTH_UNITS, unitKey, type LengthUnit, type QuantityKind } from '../core/bim/parse.ts';
import { nextId } from '../core/db.ts';
import { formatP6Date, parseP6Date } from '../core/dates.ts';
import { compareAt, criticalChanges, simulate, sourceTasks, viewerTimeline } from '../core/bim/sim4d.ts';
import { writeViewer, type ViewerOptions } from '../core/bim/render4d.ts';
import { ifc4dFile, linksCsvFile, tagIfcFile } from '../core/bim/exchange4dFile.ts';
import { compactHeap, plainElement } from '../core/bim/element.ts';
import { readManifest } from '../core/bim/tiles.ts';
import { relinkPlan } from '../core/bim/relink.ts';
import { applyImport as applyImport4d, planImport as planImport4d } from '../core/bim/import4d.ts';
import { readImport4dWatched } from '../core/bim/read4d.ts';
import { diffIndexes, type IfcDiff } from '../core/bim/diff.ts';
import { chromiumPath, ffmpegPath, inChromium, isGpuFailure, noteGpuFailure, planVideo, probeRenderer, RenderFailed, renderPngs, renderRun, webmToMp4, type Renderer, type VideoPlan } from '../core/bim/headless.ts';
import { aboutMinutes, planRender, QUALITY_SIZE, renderMinutes } from '../core/bim/renderplan.ts';
import { GLB_MAX_BYTES, GlbTooLarge, glbPieces, groupMeshes } from '../core/bim/tileGeom.ts';
import { cap, namesText, plural } from '../core/notes.ts';
import { BOB_MANIFEST, BOB_MAX_PIXELS, BOB_MIN_SIDE, bobPath, bobProblem, bobVersion, estimateBob4d, framesKept, readBobManifest, renderBob4d, type Bob4dInput } from '../core/bim/bob4d.ts';
import { toMin as viewerMin } from '../viewer4d/rules.ts';
import { fingerprintDiff, foldPath, hashOf, joinSegments, keptPicture, ManifestUnreadable, moveInto, Parts, PartsInUse, verifyVideo } from '../core/bim/renderParts.ts';
import { StuckError } from '../core/bim/liveness.ts';
import { activityCosts, earnedValue } from '../core/cost/rollup.ts';
import { mkdtempSync, writeFileSync as writeRaw } from 'node:fs';
import { tmpdir } from 'node:os';
import { childTail } from '../core/bim/jobWorker.ts';

/** Test hooks, set in process by tests (null in production): failAtFrame makes a render fail once, right after a chunk is kept, when that
 *  many frames are kept and more are still to make, with the code failCode (default test_failure; a graphics card's code makes the
 *  fall back to the processor run); joinDelayMs waits before the join (a moment to cancel or resume in); onJoined is told the joined
 *  file (and sees the folder) before it is checked and moved into place. */
export const testHooks: { failAtFrame: number | null; failCode: string | null; joinDelayMs: number | null; onJoined?: ((file: string) => void) | null } = { failAtFrame: null, failCode: null, joinDelayMs: null, onJoined: null };
/** The .parts folders a render in this process is working in (path folded -> the id of the job it runs as, read when asked: a render the
 *  soft timeout turns into a job is that job from then on). A
 *  cancelled job answers before it has stopped: a call that resumes at once must not write the same files. */
const rendering = new Map<string, (() => string | undefined) | undefined>();

const ro = { readOnlyHint: true, openWorldHint: false };
const edit = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const project = { type: 'string', description: 'Project ID (default: the file’s only project)' };

export const FOURD_TOOLS = (withHandle: (s: Record<string, unknown>) => Record<string, unknown>) => [
  { name: 'open_model', annotations: edit, description: 'Attach a model to the project (4D): an IFC, or a Revit .rvt / .rfa (read without Revit by rvt-rs and made into IFC4; the answer’s source says the Revit version, how it was read and what was approximated or skipped; element GlobalIds are those Revit’s own IFC export writes), or a Navisworks .nwd / .nwc / .nwf (ScheduleCraft’s own reader: each element with its Revit category, family, type, level, ElementId, parameters and the lengths, areas and volumes Revit computed, and the GlobalId Revit’s IFC export writes; an .nwf opens the files it lists from beside it; the geometry read as its triangles, placed, so derived volumes, the 3D view and the 4D video work: Revit elements’ mesh volumes match Revit’s to 1%; read as it is, with no IFC in between, by a reader in a process of its own whose peak memory the answer’s source gives as peak_memory_mb; an IFC4 of it is written, streamed, only for the save {format: 4d} targets that deliver one), or a SYNCHRO project .sp (5.1 to 6.5, read without SYNCHRO and made into IFC4: its 3D objects, each resource drawn in 3D with its own GUID as GlobalId so import_file {kind: 4d} of the same file links its tasks to them, and the parts of the 3D scene no resource draws, such as a context model; each in the resource group, or scene entity, above it as its storey, with a property set SYNCHRO: Resource, Group; placed by its own unit (a file whose unit setting no SYNCHRO file has shown has its numbers taken as metres, its source units assumed-m: say so on any size, or give length_unit); the answer’s source gives the version, the units, how many objects are resources and how many are scene only). Without a handle the file opens into a new model-only workspace (no schedule needed: list_elements, list_elements {guids} and quantities on it) and the answer gives its handle and owner_key. Parses it once (cached by content; geometry in separate processes, chunk by chunk, so a huge model cannot take the server down) and answers schema, element count, storeys, classes, units, geometry status, the display tiles (display: tiles, MB, triangles, instances) and warnings. One model per project; a new one replaces it and keeps the links whose elements are still there. geometry: false is faster and needs only the index: linking, rules, keys and every save {format: 4d} work in full on it; the 3D view, video and derived volumes mesh it when asked. A model that does not fit the memory budget is refused (memory_budget) with what it needs and the budget. Large models: pass async: true. A meshing that is cancelled or fails part-way keeps its finished chunks in ScheduleCraft’s model cache and the answer says how many (open_model again continues from them, as long as they are used within ' + UNUSED_HOURS + ' hours: ScheduleCraft removes what has not been used for more than ' + UNUSED_HOURS + ' hours); a finished chunk that cannot be kept there (a file another program holds, a full disk) stops the meshing as failed (chunk_not_kept, with the cause and what is kept); discard_kept: true with path only removes that model’s kept chunks (no handle needed, nothing is opened), for a model that will not be opened again. The answer’s length_unit says the unit the model’s lengths are read in and where it came from. A file that states no unit, or the wrong one, shows it in the sizes: a door 900 m high, a storey 3 mm tall. Then measure an element whose real size you know (a door, a column, a wall’s height: list_elements {guids} gives its bounding box in metres) and open the model again with length_unit, the unit that makes it right; it replaces what the file states (for an .nwf, that of every model it lists) for the geometry, the derived volumes, the length unit of its quantities, the 3D view and video, the IFC save {format: 4d} delivers and a SYNCHRO project’s paths, and is kept with the model (every tool reads it so); the answer says it was given by the caller and what the file states. A revision read by open_model {relink: true} or compare {model} takes its own length_unit: pass the same one when it comes from the same source (their answers say each revision’s unit).', inputSchema: { ...withHandle({ type: 'object', properties: { project, path: { type: 'string' }, geometry: { type: 'boolean' }, length_unit: { type: 'string', enum: Object.keys(LENGTH_UNITS), description: 'the unit the file’s lengths are in, measured from an element of known size, in place of what the file states (leave it out for the file’s own)' }, discard_kept: { type: 'boolean', description: 'true: only remove the chunks a stopped meshing of this model kept in the model cache; the model is not opened' } }, required: ['path'] }), required: ['path'] } },
  { name: 'list_elements', annotations: ro, description: 'Model elements with GlobalId, class, storey, name, type, material and the activities linked to each. Filters: storey, class (prefix, e.g. IfcWall), where [{property, op: = | != | contains | like (* and ?), value}] (property: name, type, material, class, storey, system, or "Pset.Prop"), linked: true | false | <Activity ID>. fields adds properties. Paged by limit (default: every element) and offset.', inputSchema: withHandle({ type: 'object', properties: { project, storey: { type: 'string' }, class: { type: 'string' }, where: { type: 'array', items: { type: 'object' } }, linked: {}, fields: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, offset: { type: 'number' } } }) },
  { name: 'element_info', annotations: ro, description: 'Every property, authored quantity, owner stamp and geometry fingerprint of the given elements (any number of GlobalIds), and their links.', inputSchema: withHandle({ type: 'object', properties: { project, guids: { type: 'array', items: { type: 'string' } } }, required: ['guids'] }) },
  { name: 'quantities', annotations: ro, description: 'Quantities from the model, grouped by class, storey, class+storey, material, activity or wbs: element count, derived volume (m³, from the geometry) and every authored quantity summed (IfcElementQuantity: NetVolume, NetArea, Length, ...). Grouped by activity it feeds productivity and duration checks against the BOQ. Per group also: figures (each total with its kind, unit, how many elements carry it and its source: base_quantity = an IfcElementQuantity, with its set; geometry = derived from the shape; property_set = a property typed as a measure), and for the asked kind (volume default; area, length, count, weight, time) how many elements are quantified and how many have no figure of that kind at all (unquantified).', inputSchema: withHandle({ type: 'object', properties: { project, group_by: { type: 'string' }, kind: { type: 'string', enum: ['volume', 'area', 'length', 'count', 'weight', 'time'] }, classes: { type: 'array', items: { type: 'string' } }, storeys: { type: 'array', items: { type: 'string' } } } }) },
  { name: 'link_elements', annotations: edit, description: 'Link model elements to activities: links [{activity, guids, role?: built (default) | removed | temporary, profile?}]. mode add (default), replace (the activity’s links of that role), remove (the named pairs; every link of the activity when guids is empty). An element may belong to several activities (formwork, concrete, finishes). Every ID is checked and unknown ones are listed. One undoable change.', inputSchema: withHandle({ type: 'object', properties: { project, links: { type: 'array', items: { type: 'object' } }, mode: { type: 'string' } }, required: ['links'] }) },
  { name: 'link_by_rules', annotations: edit, description: 'Link by rules (Navisworks Auto-Attach, SYNCHRO Auto-Matching). Rules: {type: property, property: <element property: name, type, material, class, storey, "Pset.Prop">, equals: activity_id | name | 4d_key | wbs | code:<code type> | udf:<UDF>}; {type: scope, activity, storey?, class?, name? (wildcards)}; {type: set_name, equals?: name} (selection sets imported with import_file {kind: 4d}, named after activities). Each may set role. dry_run: true answers what each rule would link, conflicts and what stays unlinked, without changing anything; run it first. Applied rules are kept with the project.', inputSchema: withHandle({ type: 'object', properties: { project, rules: { type: 'array', items: { type: 'object' } }, dry_run: { type: 'boolean' } }, required: ['rules'] }) },
  { name: 'link_status', annotations: ro, description: 'Gaps in the 4D links: elements no activity builds (by class and storey), task activities with no elements, elements on several activities, links to elements no longer in the model.', inputSchema: withHandle({ type: 'object', properties: { project } }) },
  { name: 'set_4d_keys', annotations: edit, description: 'Write a "4D Key" user-defined field on every activity, from activity_id (default), wbs, code:<code type> or udf:<UDF>. The key travels inside XER and P6 XML; Navisworks rules and SYNCHRO Auto-Matching use it. One undoable change.', inputSchema: withHandle({ type: 'object', properties: { project, from: { type: 'string' } } }) },
  { name: 'export_4d', annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, description: 'Write a ready-linked 4D package into the folder path. target navisworks: the IFC with a WHIQ_4D property set on every linked element (Task = 4D key), search-set XML (one set per activity), timeliner.csv (UniqueId = P6 task_id, User 1 = key) and a README with the click path. synchro: P6 XML with the 4D Key field, the tagged IFC, README. ifc4d: the model with the schedule inside, IFC4 (Bonsai): work schedule, tasks with planned/early/late/actual dates, logic, task-to-element links, and baselines (baselines: [names]) as BASELINE schedules. csv: the link table. planned: current (default) or a baseline name, for the planned dates (TimeLiner Planned vs Actual).', inputSchema: withHandle({ type: 'object', properties: { project, target: { type: 'string' }, path: { type: 'string', description: 'folder to write into' }, planned: { type: 'string' }, baselines: { type: 'array', items: { type: 'string' } }, key: { type: 'string', description: 'activity field used as the key (default 4d_key, else the Activity ID)' } }, required: ['target', 'path'] }) },
  { name: 'import_4d', annotations: edit, description: 'Read 4D work from another tool and link it to this project: an IFC 4D file (Bonsai/IFC4 task outputs, or SYNCHRO/IFC2X3 assignments; SYNCHRO-renamed elements "name_(#id)" are matched to the attached design model by that id), a Navisworks search-set XML (kept as selection sets, resolved against the model; link them with the edit operation link_by_rules, a rule of type set_name), a TimeLiner CSV (or its task grid copied to Excel, .xlsx), or the TimeLiner inside a Navisworks .nwf/.nwd (read without Navisworks: tasks with planned and actual dates and task type; their selection sets and explicit selections resolved to the elements of the model the file holds or lists, as the GlobalIds open_model gives that file; Demolish and Temporary tasks link as removed and temporary; search sets are named, their conditions not read), or a SYNCHRO project .sp (5.1 to 6.5, read without SYNCHRO: tasks with their IDs and dates, and the 3D objects assigned to them: when the attached model holds them (open_model of that .sp), linked to them; else matched to the attached design model by the "(#id)" in their names; its 3D paths (equipment moved during a task) come back in paths: who follows each during which task, and each keyframe’s share of the task, place (metres, the model’s frame, z up) and rotation (rotation_deg [x, y, z] in degrees: the turn about z, then about y, then about x, each about the object’s own axes as turned so far); the 4D view and video do not move objects along them). Tasks match activities by Activity ID, then by unique name; create_activities: true adds the TimeLiner, SYNCHRO and IFC 4D tasks that match none, with their planned dates as the duration and a start-on-or-after constraint, linked to the elements the file gives them (SYNCHRO task IDs and an IFC task\u2019s Identification are kept as Activity IDs). Attached sets link through selection sets of the same name; a task with none links the set named like it (TimeLiner’s attach-by-task-name rule). link: false only reports, with the file’s own task list (dates, actual dates, type, attached set and its element count): the review of another tool’s 4D schedule. One undoable change.', inputSchema: withHandle({ type: 'object', properties: { project, path: { type: 'string' }, link: { type: 'boolean' }, create_activities: { type: 'boolean' } }, required: ['path'] }) },
  { name: 'simulate_4d', annotations: ro, description: 'The 4D state of the model on dates: element counts by state (not started, in progress, complete, removed, temporary in place, unlinked), optionally by storey or class, and the activities under way in each step. date, or from/to/step (days). source: best (default: actuals up to the data date, then the forecast), planned, actual, late, or a saved baseline name. Dates come from the schedule itself (F9: calendars, actuals, data date). snapshots: [dates] renders PNG frames into path (needs the server’s SCHEDULECRAFT_CHROMIUM; without it, use render_4d kind viewer and look at it). Reads the project only.', inputSchema: withHandle({ type: 'object', properties: { project, date: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, step: { type: 'number' }, source: { type: 'string' }, by: { type: 'string', enum: ['storey', 'class'] }, snapshots: { type: 'array', items: { type: 'string' } }, path: { type: 'string' }, view: { type: 'string' } } }) },
  { name: 'compare_4d', annotations: ro, description: 'Progress against a baseline on a date, element by element (TimeLiner Early/Late appearance): ahead, on time, late, not started, complete. late_means start (default: started later than the baseline, as TimeLiner) or finish (finished later). by storey (default), class or wbs: counts and percentages per zone, the elements behind each late figure (the first 25, with _total and the file of all), planned value vs earned value per zone (each activity\u2019s PV/EV shared over its elements), and the activities that became or stopped being critical since the baseline.', inputSchema: withHandle({ type: 'object', properties: { project, date: { type: 'string' }, against: { type: 'string' }, late_means: { type: 'string', enum: ['start', 'finish'] }, by: { type: 'string', enum: ['storey', 'class', 'wbs'] } }, required: ['against'] }) },
  { name: 'set_element_status', annotations: edit, description: 'Element-level progress from site (walkdowns, reality capture): guids, status installed | in_progress | not_installed, date. It overrides the activity\u2019s progress for those elements in simulate_4d, simulate_4d {against} and the viewer (actual and best dates), and proposes each touched activity\u2019s % complete from its installed share; apply_percent: true writes it. One undoable change.', inputSchema: withHandle({ type: 'object', properties: { project, guids: { type: 'array', items: { type: 'string' } }, status: { type: 'string' }, date: { type: 'string' }, apply_percent: { type: 'boolean' } }, required: ['guids', 'status', 'date'] }) },
  { name: 'export_glb', annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, description: 'The geometry of model elements as one GLB (glTF 2.0: y up, metres, as the 4D viewer reads the model; at most 4 GB, glTF\u2019s own limit, and its memory counted against the server\u2019s budget first): one node per element, named by its GlobalId, where it stands in the model (the node\u2019s translation holds the model\u2019s place, the positions are relative to it). Choose the elements by guids (GlobalIds), or by list_elements\u2019 filters: storey, class (a prefix, e.g. IfcWall), where, linked (true, false or an Activity ID); nothing given: every element. Shapes only: no colours or materials. An element with no geometry in the model is left out and named. For a picture or a sketch of the real elements (SceneCraft loads it: load("f.glb", part="<GlobalId>") for one element, load("f.glb", parts=true) for all), a clash sketch, a status picture. path: the .glb to write.', inputSchema: withHandle({ type: 'object', properties: { project, path: { type: 'string' }, guids: { type: 'array', items: { type: 'string' } }, storey: { type: 'string' }, class: { type: 'string' }, where: { type: 'array', items: { type: 'object' } }, linked: {} }, required: ['path'] }) },
  { name: 'render_4d', annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, description: 'The 4D model for people, from the FULL geometry (display tiles; docs/4d-tiles-contract.md). kind viewer (default): an HTML viewer in the folder path (<title>-4D.html, the viewer script inside it, and the model\u2019s tiles beside it in model-<hash>/: manifest.json, tile-NNNNN.glb, elements.txt; the page and its model folder go together, whatever the model\u2019s size); a path ending in .html is the page’s own name (its model folder beside it); a model with no activity linked shows as it is (nothing scheduled: the viewer only — images and video need links); it plays the schedule, switches sources, and exposes WHIQ4D_EXPORT hooks for a client render. kind images / video: PNG frames or a video rendered in a headless Chromium (the server’s SCHEDULECRAFT_CHROMIUM; a tool argument never names a program). format mp4 (default: H.264 from the browser, or its WebM converted with the server’s SCHEDULECRAFT_FFMPEG; without ffmpeg the WebM is returned with a note) or webm. Progress per frame; cancel_job stops it; without one the answer gives the viewer page (with its model-<hash>/ tile folder beside it, every file in written) and a client_render request so it is rendered on a GPU (the client render, or the desktop app). A browser that cannot hold the model fails the render in words naming its size (render_failed); boxes: true draws each element as its bounding box, only when asked. quality (images, video): auto (default), draft (854x480, each element a simple box: quick on any machine), standard (full geometry, 1280x720) or high (1920x1080); auto is standard unless that would take longer than about 5 minutes (owner decision 2026-10-27) where it is drawn (this server’s graphics card when it has one, else its processor, much slower on a big model; with no Chromium here, the user’s own graphics card through the client render), then draft; pass quality to override. There is no time limit on a render: it runs while frames keep arriving or the browser keeps working, and is reported stuck only after it shows no life for several minutes. If the graphics card cannot finish (its memory, its driver, WebGL), the render is made again once with the processor, quality and estimate worked out again; any other failure (the machine’s memory, the disk, a stuck browser) is reported with its cause and the next step (a smaller quality first). The answer gives quality, estimated_minutes, renderer and, when the user should hear it, quality_note: ALWAYS tell the user what quality_note says, in plain words (a draft is a quick preview by choice, not how their model looks; standard gives the full detail and how long it takes), so a simplified video is never taken for the model’s real quality. drawn: what was actually drawn ({geometry: full or boxes, width, height}); quality is the picture size, so boxes: true at standard size is still boxes (the quality_note says so). layout single or side_by_side (left: baseline name, right: best; one camera, one date), compare: true colours the right side against left (ahead blue, on time green, late red). from, to, step (days per frame), fps (below 1 holds frames longer) or seconds_per_frame, file_name, width, height (any size the graphics card draws: a larger picture is refused, naming the most it holds), view (iso, top, front, side), growth (none, bottom_up, top_down, left_right, right_left: elements appear in that order within their activity), overlays (date, legend, activity_list, gantt_strip, s_curve). A render that fails or is cancelled part-way can be continued. A video is made in runs, one per encoder session: a run’s output is streamed to disk as the encoder makes it (a fragmented MP4, or an append-only WebM, cut where the encoder has its own key frames), so the page never holds the whole video; images are written one by one, each the moment it is made. Beside them is a render.json in <path>/<file_name>.parts/ (the arguments, a fingerprint of everything that changes the picture, the frames done, per run the bytes that are whole, the images’ paths relative to the write root). Everything up to the last whole chunk is kept (frames the encoder had not yet cut into a whole chunk are drawn again). The render_failed error, or the cancelled job’s partial answer, then carries frames_done, frames_total, kept_segments (video) or kept (images), reason and resume: to continue, call render_4d again with the same arguments and resume: \"<x>.parts/render.json\"; a call without resume starts over (it replaces the old parts of that name). The tool reads exactly the resume path given and never searches for one. Only the missing frames are made, and the runs are joined without encoding again into the one normal MP4 or WebM, checked frame by frame; the .parts folder is removed after. The encoder in use is the one this call draws with: the first run it encodes sets the decoder configuration every run must have (with nothing left to draw, the newest kept run’s). A run drawn by another encoder (the graphics card’s, then the processor’s; a Chromium updated since) cannot be joined to the others: it is marked stale, listed apart as stale_segments (kept_segments is exactly the work frames_done counts), drawn again in the same pass and dropped from render.json once runs in use cover it; the answer’s redrawn says which and why. The frames no run holds (in use or stale) are drawn first; a stale run that the encoder in use drew (the encoder flipped back) is then used again where no run in use holds any of its frames, so no frame is counted twice (the answer’s reused lists them). A render never retries: if a run drawn this call still differs from the reference, the join is refused as render_failed with reason decoder_config_differs and the kept report. When nothing was missing and the encoder had changed, that refusal is how it ends once; the next resume converges (the newest run is then the reference). Parts loaded for a resume are never replaced or removed by a refusal or a failure (only a fresh start without resume replaces them). A render in a .parts folder that another render_4d call in this server is still working in (a cancelled job answers before it has stopped) is refused as render_busy, naming that job when it is one. If anything that changes the picture differs from what was kept (the model, the schedule or its links, a source, an option) the call is refused with resume_mismatch saying what changed. With no Chromium here nothing is rendered and resume is not used: the kept parts stay for a run with Chromium. renderer: browser (the default: all of the above) or bob: images and video drawn on this server by Bob (the server\u2019s SCHEDULECRAFT_BOB; on the platform, the one SceneCraft ships): no browser, no graphics card, no open tab, so it runs unattended; the viewer\u2019s own states, colours, growth, comparison, camera and panes, drawn fast (shaded, not photo-like); quality sets only the picture size (auto is standard) and the full geometry is always drawn (boxes is refused); overlays date and legend only (both by default; activity_list, gantt_strip and s_curve are refused on bob); a picture (each pane) of at most 8192 x 4096 pixels in all and at least 8 each way, Bob\u2019s own limits, refused before drawing (two panes take one width each, a video\u2019s sides are even: the answer\u2019s notes say when the size drawn is not the one asked); the model is drawn from one GLB of the model\u2019s geometry (at most 4 GB, glTF\u2019s own limit) and its memory is counted against the server\u2019s budget first (memory_budget, in words); ffmpeg (SCHEDULECRAFT_FFMPEG) makes the video and puts on the overlays and panes. Its frames are kept in <path>/<file_name>.parts/ as they are drawn: a render that fails or is cancelled is continued with the same arguments and resume: "<x>.parts/render.json" (only the missing frames are drawn); a kept render continues only with the renderer that drew it. estimate: true renders nothing and answers, for each renderer, whether it can draw here, where, and its estimated_minutes (bob: one frame drawn and timed here).', inputSchema: withHandle({ type: 'object', properties: { project, kind: { type: 'string' }, resume: { type: 'string', description: 'images, video: the resume path of a failed render_4d (its render.json), to make only the frames still missing; same arguments as that call' }, path: { type: 'string' }, layout: { type: 'string', enum: ['single', 'side_by_side'] }, left: { type: 'string' }, right: { type: 'string' }, compare: { type: 'boolean' }, from: { type: 'string' }, to: { type: 'string' }, step: { type: 'number' }, fps: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' }, view: { type: 'string' }, growth: { type: 'string' }, overlays: { type: 'array', items: { type: 'string', enum: ['date', 'legend', 'activity_list', 'gantt_strip', 's_curve'] } }, format: { type: 'string', enum: ['mp4', 'webm'] }, seconds_per_frame: { type: 'number' }, file_name: { type: 'string' }, boxes: { type: 'boolean' }, quality: { type: 'string', enum: ['auto', 'draft', 'standard', 'high'] }, renderer: { type: 'string', enum: ['browser', 'bob'], description: 'images, video: who draws (default browser)' }, estimate: { type: 'boolean', description: 'images, video: answer what each renderer would take here, render nothing' } }, required: ['path'] }) },
  { name: 'relink_model', annotations: edit, description: 'Bring the 4D links over to a revised model (M4). Each linked element is found in the new model by its GlobalId; else, in the same IFC class, by name and storey (the nearest one when there are several), else by shape (its size within tolerance_m, default 0.05, and its position within ten times tolerance_m, at least 0.5 m). Answers what was kept, matched (and how), and lost (no counterpart: those links are dropped), plus the model diff summary (added, removed, modified, re-identified). dry_run: true only reports. One undoable change.', inputSchema: withHandle({ type: 'object', properties: { project, path: { type: 'string' }, length_unit: { type: 'string', enum: Object.keys(LENGTH_UNITS), description: 'the unit the new file’s lengths are in, when it states none or the wrong one (as open_model’s)' }, tolerance_m: { type: 'number' }, dry_run: { type: 'boolean' } }, required: ['path'] }) },
];
export const FOURD_FILES: Record<string, { read: string[]; opens: boolean }> = { open_model: { read: ['path'], opens: false }, import_4d: { read: ['path'], opens: false }, relink_model: { read: ['path'], opens: false } };
export const FOURD_NAMES = new Set(['export_glb', 'open_model', 'list_elements', 'element_info', 'quantities', 'link_elements', 'link_by_rules', 'link_status', 'set_4d_keys', 'export_4d', 'import_4d', 'simulate_4d', 'compare_4d', 'set_element_status', 'render_4d', 'relink_model']);

// models in memory count in the server's budget; when room is needed, those no project in memory uses are let go
countMemory(() => modelBytes(), () => releaseModels(new Set([...sessions.values()].flatMap((x) => rows(x.db, T4D.model).map((r) => r.hash)))));

const mbs = (b: number) => `${Math.round(b / 1048576).toLocaleString('en')} MB`;
/** Read a model with its memory reserved first: a model that does not fit is refused (naming the budget and what it
 *  needs), not run out of memory on. Meshing is cut into chunks sized to the memory left (loadNeeds), so a model is
 *  refused only when its index, or its index and the smallest chunk, do not fit. */
/** A model read; a reader ended as stuck is told with its structured facts (data.stuck: step, kind, silent_ms, windows, window_ms, cpu_ms,
 *  tried, alternatives). A read that stops (cancelled or failed) says what its meshing kept and how to continue or discard it (stopped):
 *  open_model, and every tool that meshes the attached model (render_4d and the others through modelOf / modelWithTiles). */
async function readModel(path: string, o: ReadOptions = {}): Promise<Model> {
  const seen: { hash?: string } = {};
  try { return await readModelNow(path, o, seen); } catch (e) {
    return stopped(e instanceof StuckError ? new ToolError('model_unreadable', e.message, e.stuck.alternatives, { data: { reason: 'stuck', stuck: e.stuck } }) : e, path, seen.hash, !!o.opening, o.lengthUnit);
  }
}
/** opening: the read is open_model's (its words, and any failure is model_unreadable). lengthUnit: the unit the caller says the file's
 *  lengths are in (open_model length_unit; the attached model's, from its row). */
type ReadOptions = { geometry?: boolean; tick?: AnalysisHelpers['tick']; opening?: boolean; lengthUnit?: LengthUnit };

/** length_unit as given: one of the units a caller can state, or none. */
const unitArg = (v: unknown): LengthUnit | undefined => (v == null || v === '' ? undefined : isLengthUnit(v) ? v
  : fail('bad_input', `length_unit "${String(v)}" is not a unit this reads.`, `Give one of ${Object.keys(LENGTH_UNITS).join(', ')} (the unit you measured the model\u2019s numbers in), or leave it out for the file\u2019s own.`));

/** Said with every answer that gives sizes while the model's lengths are taken as metres (its file states no unit the reader can read):
 *  the agent measures before it uses them, or says they are assumed. */
const UNIT_STEER = 'The model\u2019s lengths are taken as metres: its file states no unit the reader can read. Before you give any size, quantity or place from it, measure an element whose real size you know (a door, a column, a wall\u2019s height: list_elements {guids}\u2019s bbox, in metres); if it is wrong, open_model again with length_unit (mm, cm, m, in or ft) and say which element you measured. If nothing in it has a size you know, say that its sizes are taken as metres.';
const unitNote = (m: Model) => (m.index.lengthScaleSource === 'assumed-m' ? { unit_note: UNIT_STEER } : {});

/** The model's length unit in words: where it came from, and (a caller's) what the file states itself. */
function lengthUnitWords(m: Model): string {
  const ix = m.index, src = m.source as { format?: string; units?: string; files?: { units?: string; read: boolean }[] } | undefined;
  const own = src?.format === 'Navisworks' ? [...new Set((src.files ?? []).filter((f) => f.read).map((f) => f.units ?? 'no unit'))].join('; ')
    : src?.format === 'SYNCHRO' ? (src.units === 'assumed-m' ? 'no unit the reader knows' : src.units ?? 'no unit')
      : ix.lengthScaleSource === 'caller' ? (ix.statedLength === 'none' ? 'no unit' : ix.statedLength ?? 'no unit')
        : ix.lengthScaleSource === 'unit-assignment' ? ix.units?.length ?? `${ix.lengthScale} m` : 'no unit';
  if (ix.lengthScaleSource === 'caller') return `${ix.lengthUnit} (given by the caller; the file states ${own})`;
  if (ix.lengthScaleSource === 'assumed-m' || (src?.format === 'SYNCHRO' && src.units === 'assumed-m')) return `m (assumed: the file states ${own})`;
  return src?.format === 'Navisworks' ? `m (made from each file\u2019s: ${own})` : `${own} (the file\u2019s own)`;
}
/** seen.hash: the content hash of the IFC that is meshed (the model's own, or the IFC a Revit file was made into), set once known: a
 *  stopped read finds the chunks its meshing kept by it (keptChunks). */
async function readModelNow(path: string, o: ReadOptions, seen: { hash?: string }): Promise<Model> {
  if (!existsSync(path)) return fail('model_unreadable', `No file at ${path}.`, 'Give the path of a model file (.ifc, .rvt, .nwd, .nwc, .nwf or .sp) inside the storage root.');
  // a Revit file is made into an IFC4 first, with memory of its own; its meshing is then sized from that IFC, not from
  // the source file. A Navisworks file is read as it is: its need comes from its sections (loadNeeds). A SYNCHRO project
  // is made into an IFC4 too, by the 4D reader's process, sized from its geometry tables (synchroNeed)
  let ifc = path;
  if (isSynchro(path)) {
    if (await spCached(path)) ifc = await ifcOf(path);
    else {
      const conv = fits(path, loadNeeds(path, { geometry: false }), false, () => loadNeeds(path, { geometry: false }));
      const release = reserveMemory(conv.total);
      try { ifc = await ifcOf(path); } finally { release(); }
    }
  }
  if (isRevit(path)) {
    // a file converted before is read from the cache, whatever limit applies to a new conversion now
    if (await rvtCached(path)) ifc = await ifcOf(path);
    else {
      try { checkRevitSize(path); } catch (e) { if (e instanceof RevitTooLarge) tooLarge(e); throw e; }
      const conv = fits(path, loadNeeds(path, { geometry: false }), false, () => loadNeeds(path, { geometry: false }));
      const release = reserveMemory(conv.total);
      try { ifc = await ifcOf(path); } catch (e) {
        // the reader ran out of memory under the size limit, or the disk could not take the IFC: told as what they are
        if (e instanceof RevitTooLarge) tooLarge(e);
        if (e instanceof RevitDiskFull) fail('model_unreadable', e.message, `Free disk space where the model cache is (${e.dir}; SCHEDULECRAFT_MODEL_CACHE moves it), then open the model again; nothing was cached. An IFC export of the model needs no conversion.`, { data: { reason: 'disk_full' } });
        throw e;
      } finally { release(); }
    }
  }
  // the IFC's own content (a caller's unit makes it another model in the cache: unitKey)
  const raw = isNavisworks(path) ? undefined : await fileHash(ifc), hash = raw && unitKey(raw, o.lengthUnit);
  seen.hash = hash;
  const at = (chunkBytes?: number) => () => loadNeeds(ifc, { geometry: o.geometry, free: freeMemory(), hash, ...(chunkBytes ? { chunkBytes } : {}) });
  const first = at()();
  // chunks kept from an earlier meshing of this model by this engine are taken in only when it is cut the same way: it is meshed in chunks
  // of their size when that fits the memory free now (the same judgement as any open); else from scratch, and the geometry note says why
  const kept = first.chunkBytes && hash ? keptToUse(hash) : null;
  let need: LoadNeeds | null = null, meshNote: string | undefined;
  if (kept && kept.chunkBytes !== first.chunkBytes) {
    const r = room(at(kept.chunkBytes)(), at(kept.chunkBytes));
    if (r.need.total <= r.budget && r.need.total <= r.free) need = r.need;
    else meshNote = `the ${kept.kept} chunk${kept.kept === 1 ? '' : 's'} kept from an earlier meshing ${kept.kept === 1 ? 'was' : 'were'} not used: meshing in chunks of their size (${chunkMb(kept.chunkBytes)} of the IFC) needs about ${mbs(r.need.total)} of memory and ${mbs(Math.max(0, Math.min(r.free, r.budget)))} of the memory budget is free now, so the model was meshed from scratch`;
  }
  need ??= fits(path, first, o.geometry, at());
  const release = reserveMemory(need.total);
  try { return await loadModel(path, { geometry: o.geometry, ...(need.chunkBytes ? { chunkBytes: need.chunkBytes } : {}), ...(ifc === path ? { hash: raw } : {}), ...(o.lengthUnit ? { lengthUnit: o.lengthUnit } : {}), ...(meshNote ? { meshNote } : {}), ...(o.tick ? { onProgress: (d, t, n) => o.tick!(d, t, n) } : {}) }); } finally { release(); }
}

/** A Revit file too big for its reader (past the size limit, or one that ran the reader out of memory under it): refused
 *  with its own code. What to do first: look for an export of the same model already in the project; ask the user only
 *  when there is none. */
const tooLarge = (e: RevitTooLarge): never => fail('model_too_large', e.message,
  'FIRST look in the project\u2019s bucket or folder (where this file is) for an NWC, NWD or IFC export of this same model: the same file name first (Tower.rvt: Tower.nwc, Tower.nwd, Tower.ifc), then other files only if they are plainly the same model (name, size, date, the project title). If there is one, open_model it: any of them opens at any size here, with the same element GlobalIds, so links already made carry over. Only if none is the same model, ask the user (pass this error\u2019s explain_to_user as the explanation) for an NWC or IFC export of this model made in Revit (File > Export). When you tell the user, assume they are not technical: explain why in plain words (explain_to_user, in this error, says it), not only that it failed.',
  { data: { size_mb: Math.round(e.bytes / 1048576), max_mb: Math.round(e.max / 1048576), alternatives: ['nwc', 'nwd', 'ifc'], ...(e.ranOut ? { reader_out_of_memory: true, cause: e.ranOut } : {}),
    explain_to_user: `This Revit file is ${Math.round(e.bytes / 1048576)} MB. The part of the app that reads Revit files works inside a fixed amount of working memory (4 GB), and reading a Revit file takes about ${REVIT_MEMORY_PER_BYTE} times its size, so ${e.ranOut ? 'this file did not fit' : `files above about ${Math.round(e.max / 1048576)} MB do not fit`}. This is a limit of reading the Revit format directly, not a problem with your model. If you export the same model from Revit as an NWC (Navisworks) or IFC file (File > Export), the app can open it at any size, and every element keeps its ID, so nothing already linked to the schedule is lost.` } });

/** What to do about a model that could not be read, by its kind */
const unreadableHint = (path: string) => {
  const tool = !existsSync(path) ? null : isRevit(path) ? 'Revit' : isNavisworks(path) ? 'Navisworks' : isSynchro(path) ? 'SYNCHRO' : null;
  return tool ? `The ${tool} file is read without ${tool}, and the message says what stopped it; saving it again from a current version usually helps, and an IFC exported from it always opens.`
    : 'Give the path of a model file (.ifc, .rvt, .nwd, .nwc, .nwf or .sp) inside the storage root.';
};

/** A chunk size in words (SCHEDULECRAFT_GEOM_CHUNK_MB may be a fraction). */
const chunkMb = (b: number) => { const x = b / 1048576; return `${x >= 10 ? Math.round(x) : Math.round(x * 10) / 10} MB`; };

/** The kept chunks the next meshing of this model can take in: those of its full key (this engine and the model's products, model.ts
 *  keptChunkSets), the set with the most chunks; null when there is none. */
function keptToUse(hash: string): KeptChunkSet | null {
  const sets = keptChunkSets(hash);
  return sets.length ? sets.reduce((a, b) => (b.kept > a.kept ? b : a)) : null;
}

/** What a stopped meshing of a model kept (keptChunks: its finished chunks, in ScheduleCraft's model cache) and what to do with it, in words:
 *  `kept` names the count, `next` how to continue (open_model's words, or those of another tool that meshes the model) or discard;
 *  null when nothing is kept. */
function keptMeshing(hash: string | undefined, path: string, opening: boolean, unit?: LengthUnit): { kept: string; next: string; data: Record<string, unknown> } | null {
  const sets = hash ? keptChunks(hash) : null;
  if (!sets) return null;
  const n = sets.reduce((x, k) => x + k.kept, 0), withUnit = unit ? ` and length_unit "${unit}"` : '';
  return {
    kept: `${sets.map((k) => `${k.kept}${k.of != null ? ` of ${k.of}` : ''} chunk${(k.of ?? k.kept) === 1 ? '' : 's'}${sets.length > 1 ? ` (cut at ${chunkMb(k.chunkBytes)})` : ''}`).join(' and ')} of the model’s meshing ${n === 1 ? 'is' : 'are'} kept in ScheduleCraft’s model cache (not in the project)`,
    next: `${opening ? `Calling open_model again with the same path${withUnit}, with geometry,` : `Calling this tool again (or open_model with the model’s path${withUnit})`} continues from them: only the missing chunks are meshed (${sets.length === 1 ? `in chunks of their size, ${chunkMb(sets[0].chunkBytes)} of the IFC,` : 'those of the set with the most chunks, in chunks of its size,'} when that fits the memory free then, else it is meshed from scratch and the model’s geometry note says why; chunks kept by another version of ScheduleCraft are not used). If you will not open this model again, discard them: open_model with path "${path}"${unit ? `, length_unit "${unit}"` : ''} and discard_kept: true.`,
    data: { kept_chunks: n, ...(sets.length === 1 && sets[0].of != null ? { chunks_total: sets[0].of } : {}), discard_with: { tool: 'open_model', path, ...(unit ? { length_unit: unit } : {}), discard_kept: true } },
  };
}

/** A model read that stopped: a cancel told as a cancel, a finished chunk that could not be kept as chunk_not_kept, a failure with its cause (its own code; else, open_model or with chunks kept,
 *  model_unreadable; another tool's failure with nothing kept goes on as it is), each with what its meshing kept (keptMeshing) or, a
 *  cancel, that nothing was kept. */
function stopped(e: unknown, path: string, hash: string | undefined, opening: boolean, unit?: LengthUnit): never {
  const k = keptMeshing(hash, path, opening, unit);
  const code = (e as { code?: string } | null)?.code ?? '';
  const who = opening ? 'open_model' : 'The call';
  if (code === 'cancelled') {
    if (!k) return fail('cancelled', `${who} was cancelled; nothing of the model’s meshing was kept (no chunk of it had finished).`, `Nothing to discard; call ${opening ? 'open_model' : 'it'} again when needed.`, { data: { kept_chunks: 0 } });
    return fail('cancelled', `${who} was cancelled while the model was meshed: ${k.kept}.`, k.next, { data: k.data });
  }
  // a finished chunk that could not be kept stops the meshing as failed (owner rule: a failed keep-write stops the run): not a model that cannot be read
  if (e instanceof ChunkNotKept) {
    const cause = e.cause.message;
    return fail('chunk_not_kept', `${who} stopped as failed: chunk ${e.chunk} of ${e.of} of the model’s meshing was finished but could not be kept in ScheduleCraft’s model cache (${cause}), and a chunk that cannot be kept stops the meshing. ${k ? `${k.kept}.` : 'No chunk of it is kept.'}`,
      k ? `Fix the cause (the file another program holds, or the disk where the model cache is). ${k.next}` : `Fix the cause (the file another program holds, or the disk where the model cache is), then call ${opening ? 'open_model' : 'it'} again.`,
      { data: { cause, chunk: e.chunk, chunks_total: e.of, ...(k ? k.data : { kept_chunks: 0 }) } });
  }
  if (e instanceof ToolError && ['memory_budget', 'model_too_large', 'model_unreadable'].includes(code)) {
    if (!k) throw e;
    throw new ToolError(e.code, e.message, `${e.hint ? `${e.hint} ` : ''}${k.kept}: ${k.next}`, { ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}), data: { ...e.data, ...k.data } });
  }
  if (!opening && !k) throw e;
  const cause = (e as Error).message;
  return fail('model_unreadable', `Cannot read the model: ${cause}`, k ? `Fix the cause. ${k.kept}: ${k.next}` : unreadableHint(path), k ? { data: { cause, ...k.data } } : undefined);
}

/** open_model discard_kept: the chunks a stopped meshing of the model at `path` kept, removed from the model cache; the model is not
 *  opened and no project is touched. They are found by the content of the IFC that is meshed: the file's own, or (a Revit file) the
 *  IFC it was made into; a Navisworks file is read by its own reader, which keeps none. */
export async function discardKeptMeshing(pathIn: unknown, unitIn?: unknown): Promise<unknown> {
  const path = pathArg(pathIn), unit = unitArg(unitIn);
  if (!existsSync(path)) fail('model_unreadable', `No file at ${path}.`, 'Kept chunks are found by the model file’s content: give the path of the model whose open was stopped. Chunks of a model whose file is gone are removed by the model cache’s own pruning.');
  const ifc = isNavisworks(path) ? null : isRevit(path) ? (await rvtCached(path) ? await ifcOf(path) : null) : isSynchro(path) ? (await spCached(path) ? await ifcOf(path) : null) : path;
  const { sets, removed } = ifc ? discardKeptChunks(unitKey(await fileHash(ifc), unit)) : { sets: null as KeptChunkSet[] | null, removed: false };
  const n = sets ? sets.reduce((x, k) => x + k.kept, 0) : 0;
  return { model: basename(path), discarded_chunks: n, opened: false,
    note: n ? `Removed the ${n} chunk${n === 1 ? '' : 's'} of the model’s meshing kept in ScheduleCraft’s model cache; a later open_model of it meshes it from scratch. The model was not opened and no project was changed.`
      : `Nothing of this model’s meshing was kept${removed ? ' (an unfinished chunk folder was removed)' : ''}; nothing else was touched. The model was not opened.` };
}

/** The need with room made for it: idle projects moved out first when it is within the budget but more than is free (as for any file). */
function room(first: LoadNeeds, again: () => LoadNeeds): { need: LoadNeeds; budget: number; free: number } {
  const budget = effectiveBudget();
  let free = freeMemory(), need = first;
  if (need.total <= budget && need.total > free) { try { admit(need.total); } catch { /* told by the caller, in words */ } free = freeMemory(); need = again(); }
  return { need, budget, free };
}
/** The answer of a render_4d call without resume whose earlier parts could not all be removed (their render.json already gone). On
 *  Windows the error path is the .parts folder (or a folder inside it), not the file that was held: then the files still left in it (they are
 *  the ones that could not be removed) are in data.locked_files, the first of them named in the message and the next step with how many more. */
export function partsNotRemovedAnswer(name: string, partsDir: string, e: PartsInUse) {
  const left = e.files.length > 0;
  // the first file left, and how many more there are (data.locked_files lists every one: the message is never cut by a count, it says it is short)
  const more = e.files.length - 1, first = `"${e.files[0]}"`;
  const list = more > 0 ? `${first} and ${more} more (data.locked_files lists them all)` : first;
  const message = left
    ? `The earlier parts of "${name}" at "${partsDir}" could not all be removed right now: the folder could not be removed (${e.cause.message}) and ${e.files.length === 1 ? 'a file is' : `${e.files.length} files are`} still in it, locked by another program: ${list}. Their render.json was removed, so that earlier render can no longer be continued; nothing of this render was made yet.`
    : `The earlier parts of "${name}" at "${partsDir}" could not all be removed right now: a file in them is locked by another program ("${e.path}": ${e.cause.message}). Their render.json was removed, so that earlier render can no longer be continued; nothing of this render was made yet.`;
  const hint = `Close the program holding ${left ? (more > 0 ? `${first} and the ${more} other file${more === 1 ? '' : 's'} (data.locked_files lists them)` : first) : `"${e.path}"`} (or wait for it to let go), then call render_4d again.`;
  return { message, hint, data: { parts: partsDir, locked: e.path, ...(left ? { locked_files: e.files } : {}) } };
}
/** The need, when it fits the memory free (idle projects moved out first, as for any file); else refused in words. */
export function fits(path: string, first: LoadNeeds, geometry: boolean | undefined, again: () => LoadNeeds): LoadNeeds {
  // idle projects moved out make room first (as for any file); only what still does not fit is refused
  const { need, budget, free } = room(first, again);
  if (need.total > budget || need.total > free) {
    const size = existsSync(path) ? statSync(path).size : 0;
    const parts = [need.index ? `${mbs(need.index)} for the index` : '', need.mesh ? (need.chunkBytes ? `${mbs(need.mesh)} for meshing it in chunks of ${mbs(need.chunkBytes)} of the IFC` : `${mbs(need.mesh)} for reading it (the Navisworks reader's own process)`) : ''].filter(Boolean).join(' and ');
    const indexOnly = geometry !== false && need.index && need.index <= Math.min(budget, free);
    fail('memory_budget', `Opening this ${mbs(size)} model needs about ${mbs(need.total)} of memory (${parts}; measured, docs/4d-tiles-contract.md "Memory"); the memory ${budgetWords(budget)} has ${mbs(Math.max(0, free))} free now.`,
      need.total > budget ? (indexOnly ? 'The index fits without geometry: open_model with geometry: false links and exports in full (no 3D view, video or derived volumes); or ' + raiseBudget(budget) + '.' : (isRevit(path) ? 'Export an IFC from Revit (File > Export > IFC); an IFC opens at any size here. Administrators: the Revit file needs more than the whole memory budget; ' + raiseBudget(budget) + ' to read it directly.' : 'The model is larger than the whole memory budget: ' + raiseBudget(budget) + ', or split the model.')) : 'Retry when the running calls have finished; idle projects are moved out automatically.',
      { retryAfter: need.total > budget ? undefined : 10, data: { needed_mb: Math.round(need.total / 1048576), index_mb: Math.round(need.index / 1048576), mesh_mb: Math.round(need.mesh / 1048576), chunk_mb: Math.round(need.chunkBytes / 1048576), budget_mb: Math.round(budget / 1048576), free_mb: Math.round(Math.max(0, free) / 1048576) } });
  }
  return need;
}

export { renderMinutes, RENDER_SOFTWARE_TRIANGLES_PER_S, RENDER_GPU_TRIANGLES_PER_S, AUTO_DRAFT_MINUTES } from '../core/bim/renderplan.ts';

/** Where a render the browser could not hold would fit: a crashed page ran out of the machine's memory, the rest out of the GPU's */
const roomFor = (code: string) => (code === 'browser_out_of_memory' ? 'render it where more memory is free for the browser beside the server' : code === 'disk_full' ? 'free disk space on the server' : 'render it where there is more GPU memory');

/** No 3D model to draw: say why, never draw an empty building. */
const noGeometry = (m: Model): never => m.index.geometryStatus === 'skipped'
  ? fail('no_geometry', 'The model was opened without geometry.', 'open_model again without geometry: false.')
  : fail('no_geometry', `The model has no 3D geometry: ${m.index.geometryNote ?? 'its geometry did not build'}`, 'Everything without 3D still works (simulate_4d, simulate_4d {against}, quantities, links, save {format: 4d}); for pictures, fix or split the model and open it again.');

/** Who drew a render of the Bob route, in the shape the browser route gives its renderer. */
const bobRenderer = () => ({ kind: 'bob', name: `${bobVersion()} on this server (fast drawing)` });
/** list_elements' filters (storey, class prefix, where, linked) as one test of an element; export_glb chooses by the same. */
function elementFilter(db: Db, projId: string, a: Record<string, any>): (e: Model['index']['elements'][number]) => boolean {
  const { byGuid } = linkMaps(db, projId);
  const code = new Map(rows(db, 'TASK').filter((t) => t.proj_id === projId).map((t) => [t.task_id, t.task_code]));
  const where = (Array.isArray(a.where) ? a.where : []) as { property: string; op?: string; value: unknown }[];
  const like = (p: string) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  const test = (e: Model['index']['elements'][number]) => where.every((w) => { const v = elementValue(e, String(w.property)) ?? ''; const x = String(w.value ?? ''); switch (w.op ?? '=') { case '=': return v.toLowerCase() === x.toLowerCase(); case '!=': return v.toLowerCase() !== x.toLowerCase(); case 'contains': return v.toLowerCase().includes(x.toLowerCase()); case 'like': return like(x).test(v); default: return fail('bad_input', `Unknown op "${w.op}".`, 'Use =, !=, contains or like.'); } });
  return (e) => (!a.storey || e.storey.toLowerCase() === String(a.storey).toLowerCase()) && (!a.class || e.ifcClass.toLowerCase().startsWith(String(a.class).toLowerCase())) && test(e) && (a.linked == null || (a.linked === true ? byGuid.has(e.guid) : a.linked === false ? !byGuid.has(e.guid) : (byGuid.get(e.guid) ?? []).some((l) => code.get(l.task_id) === a.linked)));
}
/** The display manifest of a model's tiles; when it is gone (the clean removed the tiles after 24 hours without use), the answer says so and what to do, never a TypeError. */
const manifestOf = (tiles: string) => readManifest(tiles) ?? fail('model_missing', `The model’s display tiles are no longer in the cache (ScheduleCraft removes a cached model that has not been used for ${UNUSED_HOURS} hours).`, 'Open the model again with open_model {path}; it is read and meshed afresh.');

/** The model attached to the project: from memory or the disk cache, else reopened from its file — the index only
 *  (linking, rules, keys and every export need nothing else), unless geometry is asked for (derived volumes,
 *  fingerprints, shape matching): then an index cached without geometry is meshed now. */
async function modelOf(db: Db, projId: string, required = true, o: { geometry?: boolean } = {}): Promise<Model | null> {
  const r = modelRow(db, projId);
  if (!r) return required ? fail('no_model', 'No model is attached to this project.', 'Attach one with open_model {path}.') : null;
  const lengthUnit = rowLengthUnit(r); // (the unit it was opened with: read again with it)
  let m = cachedModel(r.hash) ?? (existsSync(r.path) ? await readModel(r.path, { geometry: !!o.geometry, lengthUnit }) : null);
  if (m && o.geometry && m.index.geometryStatus === 'skipped' && existsSync(r.path)) m = await readModel(r.path, { lengthUnit });
  if (!m && required) return fail('model_missing', `The attached model ${r.path} is not cached and the file is gone.`, 'Attach it again with open_model {path}.');
  return m;
}
/** The attached model with its display tiles: meshed now when it was opened without geometry (or its tiles left the
 *  cache); a model whose geometry did not build is refused in words (no_geometry), never drawn empty. */
async function modelWithTiles(db: Db, projId: string, tick?: AnalysisHelpers['tick']): Promise<Model> {
  const m = (await modelOf(db, projId))!;
  if (m.tiles) return m;
  const r = modelRow(db, projId)!;
  // a model whose meshing failed is tried again once a run of the server (loadModel), then refused in words
  if (m.index.geometryStatus === 'unavailable' && !existsSync(r.path)) return noGeometry(m);
  if (!existsSync(r.path)) return fail('model_missing', `The model ${r.path} has no display tiles in the cache and its file is gone.`, 'Attach it again with open_model {path}.');
  const g = await readModel(r.path, { geometry: true, tick, lengthUnit: rowLengthUnit(r) });
  return g.tiles ? g : noGeometry(g);
}

/**
 * compare {model}: the model attached to the project (the EARLIER revision, a) against another revision of it in a file (the LATER, b),
 * read for this call only as relink_model reads it. Elements are matched by GlobalId, then re-identified by class, name, storey and shape;
 * geometry is compared within the tolerance, so an exporter's noise is not a change.
 */
export async function compareModel(a: Record<string, any>, s: Session, h: Pick<AnalysisHelpers, 'projectIds' | 'allIds' | 'tick'>): Promise<{ a: string; b: string; diff: IfcDiff; units: { a: string; b: string } }> {
  const ids = a.project != null && a.project !== '' ? h.projectIds(s.db, a.project) : h.allIds(s.db);
  if (ids.length !== 1) fail('bad_input', `The file holds ${ids.length} projects; say which with project.`, 'Pass project (a Project ID).');
  const projId = ids[0];
  const tol = numArg(a.tolerance_m, 'tolerance_m', { min: 0 });
  if (tol != null && !(tol > 0)) fail('bad_input', 'tolerance_m must be a length in metres above 0.', 'Leave it out for 0.005 (5 mm).');
  const old = (await modelOf(s.db, projId, true, { geometry: true }))!;
  const path = pathArg(a.model, 'model');
  let m: Model;
  const lengthUnit = unitArg(a.length_unit);
  try { m = await readModel(path, { lengthUnit }); } catch (e) { if (['memory_budget', 'model_too_large', 'model_unreadable'].includes((e as { code?: string }).code ?? '')) throw e; return fail('model_unreadable', `Cannot read the model: ${(e as Error).message}`, unreadableHint(path)); }
  await h.tick(1, 2, 'model parsed');
  return { a: basename(modelRow(s.db, projId)!.path), b: basename(path), diff: diffIndexes(old.index, m.index, tol != null ? { tol } : {}), units: { a: lengthUnitWords(old), b: lengthUnitWords(m) } };
}

export async function runFourD(name: string, a: Record<string, any>, s: Session, h: AnalysisHelpers): Promise<unknown> {
  if (!FOURD_NAMES.has(name)) return undefined;
  const ids = a.project != null && a.project !== '' ? h.projectIds(s.db, a.project) : h.allIds(s.db);
  if (ids.length !== 1) fail('bad_input', `The file holds ${ids.length} projects; say which with project.`, 'Pass project (a Project ID).');
  const projId = ids[0];
  switch (name) {
    case 'open_model': {
      const path = pathArg(a.path);
      let m: Model;
      const lengthUnit = unitArg(a.length_unit);
      m = await readModel(path, { geometry: a.geometry !== false, tick: h.tick, opening: true, lengthUnit });
      await h.tick(1, 1, 'model parsed');
      const ix = m.index;
      const kept = h.apply(`Attach model ${basename(path)}`, (d) => {
        attachModel(d, projId, ix, m.hash);
        // links to elements the new model no longer has are dropped, the rest kept
        const T = t4d(d, T4D.link);
        const before = T.rows.length;
        T.rows = T.rows.filter((r) => r.proj_id !== projId || m.byGuid.has(r.guid));
        return { dropped_links: before - T.rows.length };
      });
      // (a SYNCHRO file's assumed unit is not said when the caller gave the unit)
      return { model: basename(path), ...(m.source ? { source: lengthUnit ? { ...m.source, unit_note: undefined } : m.source } : {}), schema: ix.schema, elements: ix.elements.length, storeys: ix.storeys, classes: ix.classCounts, length_unit: lengthUnitWords(m), ...unitNote(m), geometry: ix.geometryStatus, meshed_elements: ix.meshedElements ?? 0, geometry_failures: ix.geometryFailures, ...(ix.geometryNote ? { geometry_note: ix.geometryNote } : {}), ...(ix.geometryStuck ? { geometry_stuck: ix.geometryStuck } : {}), ...((() => { const k = ix.geometryStatus === 'ok' ? null : keptMeshing(m.hash, path, true, lengthUnit); return k ? { ...k.data, kept_note: `${k.kept}. ${k.next}` } : {}; })()), ...((() => { let n = 0; for (const e of ix.elements) if (e.geom && e.derivedVolumeM3 == null) n++; return n ? { meshed_without_volume: n, volume_note: 'open meshes (a surface, a fitting open at its ends) and stand-in bounding boxes enclose no volume to measure, so they give no derived volume; their authored quantities stand' } : {}; })()), quantified_elements: ix.quantifiedElements, ...(m.tiles ? { display: (() => { const t = manifestOf(m.tiles!); return { tiles: t.tiles.length, mb: Math.round(t.bytes / 1048576), triangles: t.triangles, instances: t.instances }; })() } : {}), header: ix.header, ...kept };
    }
    case 'list_elements': {
      const m = (await modelOf(s.db, projId))!;
      const { byGuid } = linkMaps(s.db, projId);
      const code = new Map(rows(s.db, 'TASK').filter((t) => t.proj_id === projId).map((t) => [t.task_id, t.task_code]));
      const hit = m.index.elements.filter(elementFilter(s.db, projId, a));
      const limit = countArg(a.limit, 'limit', { min: 1 }) ?? Infinity, offset = countArg(a.offset, 'offset') ?? 0; // every element unless a limit is asked (item 26)
      return { total: hit.length, offset, elements: hit.slice(offset, offset + limit).map((e) => ({ guid: e.guid, class: e.ifcClass, storey: e.storey, name: e.name, ...(e.typeName ? { type: e.typeName } : {}), ...(e.material ? { material: e.material } : {}), activities: (byGuid.get(e.guid) ?? []).map((l) => `${code.get(l.task_id)}${l.role !== 'built' ? ` (${l.role})` : ''}`), ...(Array.isArray(a.fields) ? { fields: Object.fromEntries(a.fields.map((f: string) => [f, elementValue(e, f) ?? null])) } : {}) })) };
    }
    case 'element_info': {
      const m = (await modelOf(s.db, projId, true, { geometry: true }))!;
      const guids = (Array.isArray(a.guids) ? a.guids : []).map(String);
      const { byGuid } = linkMaps(s.db, projId);
      const code = new Map(rows(s.db, 'TASK').map((t) => [t.task_id, t.task_code]));
      return { ...unitNote(m), elements: guids.map((g) => { const e = m.byGuid.get(g); return e ? { ...plainElement(e), activities: (byGuid.get(g) ?? []).map((l) => ({ activity: code.get(l.task_id), role: l.role })) } : { guid: g, error: 'not in the model' }; }) };
    }
    case 'quantities': {
      const m = (await modelOf(s.db, projId, true, { geometry: true }))!;
      const by = String(a.group_by ?? 'class');
      const { byGuid } = linkMaps(s.db, projId);
      const tasks = new Map(rows(s.db, 'TASK').filter((t) => t.proj_id === projId).map((t) => [t.task_id, t]));
      const wbs = new Map(rows(s.db, 'PROJWBS').map((w) => [w.wbs_id, w.wbs_short_name]));
      const keyOf = (e: Model['index']['elements'][number]): string[] => {
        switch (by) {
          case 'class': return [e.ifcClass]; case 'storey': return [e.storey || '(none)']; case 'class+storey': return [`${e.ifcClass} | ${e.storey || '(none)'}`]; case 'material': return [e.material || '(none)'];
          case 'activity': { const ls = byGuid.get(e.guid) ?? []; return ls.length ? ls.map((l) => tasks.get(l.task_id)?.task_code ?? '?') : ['(unlinked)']; }
          case 'wbs': { const ls = byGuid.get(e.guid) ?? []; return ls.length ? [...new Set(ls.map((l) => wbs.get(tasks.get(l.task_id)?.wbs_id ?? '') ?? '?'))] : ['(unlinked)']; }
          default: return fail('bad_input', `Unknown group_by "${by}".`, 'Use class, storey, class+storey, material, activity or wbs.');
        }
      };
      const cls = (a.classes as string[] | undefined)?.map((c) => c.toLowerCase()), sts = (a.storeys as string[] | undefined)?.map((c) => c.toLowerCase());
      const kind = String(a.kind ?? 'volume') as QuantityKind;
      if (!['volume', 'area', 'length', 'count', 'weight', 'time'].includes(kind)) fail('bad_input', `Unknown kind "${a.kind}".`, 'Use volume, area, length, count, weight or time.');
      const units: Record<string, string> = { length: 'm', area: 'm²', volume: 'm³', count: 'no.', weight: 'kg', time: 's', ...m.index.units };
      type One = { name: string; kind: QuantityKind; source: 'base_quantity' | 'geometry' | 'property_set'; unit: string; value: number; set?: string };
      type Fig = One & { sets: Set<string>; elements: number };
      /** An element's figures: its derived volume, its authored quantities, its properties typed as measures. */
      const figuresOf = (e: Model['index']['elements'][number]): One[] => [
        ...(e.derivedVolumeM3 ? [{ name: 'derived volume', kind: 'volume' as const, source: 'geometry' as const, unit: 'm³', value: e.derivedVolumeM3 }] : []),
        ...Object.entries(e.authored).map(([q, v]) => { const i = e.quantityInfo?.[q]; const k = i?.kind ?? 'volume'; return { name: q, kind: k, source: 'base_quantity' as const, set: i?.set, unit: i?.unit ?? units[k], value: v }; }),
        ...Object.entries(e.measures ?? {}).filter(([p]) => typeof e.props[p] === 'number').map(([p, mm]) => ({ name: p, kind: mm.kind, source: 'property_set' as const, unit: mm.unit ?? units[mm.kind], value: e.props[p] as number })),
      ];
      const groups = new Map<string, { count: number; volume_m3: number; authored: Record<string, number>; unquantified: number; figures: Map<string, Fig> }>();
      for (const e of m.index.elements) {
        if (cls && !cls.some((c) => e.ifcClass.toLowerCase().startsWith(c))) continue;
        if (sts && !sts.includes(e.storey.toLowerCase())) continue;
        const figs = figuresOf(e), has = figs.some((f) => f.kind === kind && f.value > 0);
        for (const k of keyOf(e)) {
          const g = groups.get(k) ?? groups.set(k, { count: 0, volume_m3: 0, authored: {}, unquantified: 0, figures: new Map() }).get(k)!;
          g.count++; g.volume_m3 += e.derivedVolumeM3 ?? 0; if (!has) g.unquantified++;
          for (const [q, v] of Object.entries(e.authored)) g.authored[q] = (g.authored[q] ?? 0) + v;
          for (const f of figs) {
            const fk = `${f.source}|${f.name}|${f.unit}`, x = g.figures.get(fk) ?? g.figures.set(fk, { ...f, sets: new Set(), value: 0, elements: 0 }).get(fk)!;
            x.value += f.value; x.elements++; if (f.set) x.sets.add(f.set);
          }
        }
      }
      const r2 = (v: number) => Math.round(v * 1000) / 1000;
      const SRC = { geometry: 0, base_quantity: 1, property_set: 2 };
      // derived volumes come from the geometry: without it they are absent (null), said so, never a silent zero
      const noGeom = m.index.geometryStatus !== 'ok';
      return {
        group_by: by, geometry: m.index.geometryStatus, kind, units, ...unitNote(m),
        ...(noGeom ? { derived_volume: `unavailable: ${m.index.geometryStatus === 'skipped' ? 'the model was opened with geometry: false (open_model again with geometry for volumes from the shapes)' : `the model's geometry did not build (${m.index.geometryNote ?? 'no reason given'})`}; volume_m3 is null and the authored quantities stand alone` } : {}),
        groups: [...groups].sort((x, y) => y[1].count - x[1].count).map(([k, g]) => ({
          group: k, count: g.count, volume_m3: noGeom ? null : r2(g.volume_m3), authored: Object.fromEntries(Object.entries(g.authored).map(([q, v]) => [q, r2(v)])),
          quantified: g.count - g.unquantified, unquantified: g.unquantified,
          figures: [...g.figures.values()].sort((x, y) => (x.kind === kind ? 0 : 1) - (y.kind === kind ? 0 : 1) || SRC[x.source] - SRC[y.source] || x.name.localeCompare(y.name))
            .map((f) => ({ name: f.name, kind: f.kind, value: r2(f.value), unit: f.unit, source: f.source, ...(f.sets.size ? { set: [...f.sets].join(', ') } : {}), elements: f.elements })),
        })),
      };
    }
    case 'link_elements': {
      const m = await modelOf(s.db, projId, false);
      const mode = String(a.mode ?? 'add');
      if (!['add', 'replace', 'remove'].includes(mode)) fail('bad_input', `Unknown mode "${mode}".`, 'Use add, replace or remove.');
      if (!Array.isArray(a.links) || !a.links.length) fail('bad_input', 'links must list {activity, guids}.', 'e.g. [{"activity": "A1000", "guids": ["2O2Fr$t4X7Zf8NOew3FLOH"]}]');
      try { return h.apply('Link elements', (d) => linkElements(d, projId, a.links, mode as 'add', m?.index ?? null)); } catch (e) { return fail('bad_input', (e as Error).message, 'Roles: built, removed, temporary.'); }
    }
    case 'link_by_rules': {
      const m = (await modelOf(s.db, projId))!;
      if (!Array.isArray(a.rules) || !a.rules.length) fail('bad_input', 'rules must list at least one rule.', 'e.g. [{"type": "property", "property": "Pset_X.TaskCode", "equals": "activity_id"}]');
      if (a.dry_run === true) return linkByRules(s.db, projId, m.index, a.rules as Rule[], true);
      return h.apply('Link by rules', (d) => linkByRules(d, projId, m.index, a.rules as Rule[], false));
    }
    case 'link_status': return linkStatus(s.db, projId, (await modelOf(s.db, projId, false))?.index ?? null);
    case 'set_4d_keys': {
      const from = String(a.from ?? 'activity_id');
      const { activityValue } = await import('../core/bim/link4d.ts');
      const tasks = rows(s.db, 'TASK').filter((t) => t.proj_id === projId && t.task_type !== 'TT_WBS');
      const code = rows(s.db, 'PROJECT').find((p) => p.proj_id === projId)!.proj_short_name;
      const values = tasks.map((t) => [t.task_code, activityValue(s.db, t, from)] as const);
      const missing = values.filter(([, v]) => !v).length;
      if (missing === values.length) fail('bad_input', `No activity has a value for "${from}".`, 'Use activity_id, wbs, code:<code type> or udf:<UDF>.');
      const exists = rows(s.db, 'UDFTYPE').some((u) => u.table_name === 'TASK' && u.udf_type_label === '4D Key');
      const ops = [...(exists ? [] : [{ op: 'add_udf', name: '4D Key', subject: 'activity', data_type: 'text' }]), ...values.filter(([, v]) => v).map(([id, v]) => ({ op: 'set_udf', udf: '4D Key', value: v, activity: id, project: code }))];
      h.apply('Set 4D keys', (d) => { const r = applyOps(d, ops, { hoursPerDay: s.hpd }); if (!r.ok) fail('bad_input', r.error!.message, ''); });
      return { from, set: values.length - missing, without_value: missing };
    }
    case 'export_4d': {
      const target = String(a.target ?? '');
      if (!['navisworks', 'synchro', 'ifc4d', 'csv'].includes(target)) fail('bad_input', `Unknown target "${a.target}".`, 'Use navisworks, synchro, ifc4d or csv.');
      const dir = pathArg(a.path, 'path', 'write');
      mkdirSync(dir, { recursive: true }); // inside the write root (pathArg checked it)
      const m = await modelOf(s.db, projId, target !== 'csv');
      const row = modelRow(s.db, projId);
      const key = a.key ?? (rows(s.db, 'UDFTYPE').some((u) => u.table_name === 'TASK' && u.udf_type_label === '4D Key') ? '4d_key' : 'activity_id');
      let items;
      try { items = items4d(s.db, projId, m?.index ?? null, { planned: a.planned, key }); } catch (e) { return fail('bad_input', (e as Error).message, 'planned: current, or the name of a saved baseline.'); }
      if (!items.length && target !== 'csv') fail('no_links', 'No activity has linked elements.', 'Link elements first: edit {operations: [{op: "link_elements", links: […]}]} or [{op: "link_by_rules", rules: […]}].');
      const code = rows(s.db, 'PROJECT').find((p) => p.proj_id === projId)!.proj_short_name;
      const stem = basename(row?.path ?? code).replace(/\.(ifc|rvt|rfa|nwd|nwc|nwf|sp)$/i, '');
      const written: string[] = [];
      const put = (file: string, data: string) => { const p = join(dir, file); h.writeOut(p, data); written.push(p); };
      // the model's IFC is streamed into the package (a model of any size: never one string); a Revit or Navisworks
      // model's is the IFC4 it was made into, whose GlobalIds the links hold
      const ifcPath = async () => { if (!row || !existsSync(row.path)) return fail('model_missing', `The model file ${row?.path ?? ''} is gone.`, 'Attach it again with open_model.'); return ifcOf(row.path, unit); };
      // a unit the caller gave the model (open_model length_unit) is stated in the copy, so the other program draws it at that size (a
      // Navisworks model's IFC is made in metres by it)
      const unit = rowLengthUnit(row), stated = row && !isNavisworks(row.path) ? unit : undefined;
      if (target === 'csv') { const f = join(dir, `${code}-4d-links.csv`); linksCsvFile(s.db, projId, m?.index ?? null, f); written.push(f); return { target, written, activities: items.length }; }
      if (target === 'navisworks' || target === 'synchro') {
        const ifcOut = join(dir, `${stem}-4D.ifc`);
        const tagged = await tagIfcFile(await ifcPath(), ifcOut, items, stated);
        written.push(ifcOut);
        if (target === 'navisworks') { put(`${code}-4D-sets.xml`, searchSetsXml(items, code)); put('timeliner.csv', timelinerCsv(items)); }
        else { const p = join(dir, `${code}.xml`); h.writeOutWith(p, (w) => writeP6XmlTo(s.db, { projIds: [projId], version: '19.12' }, w)); written.push(p); } // as it is made (a big schedule)
        put('README.txt', README[target]);
        return { target, written, activities: items.length, elements_tagged: tagged.elements, key, planned: a.planned ?? 'current' };
      }
      try { const ifcOut = join(dir, `${stem}-4D-IFC4.ifc`); const r = await ifc4dFile(s.db, projId, await ifcPath(), ifcOut, items, Array.isArray(a.baselines) ? a.baselines : [], stated); written.push(ifcOut); put('README.txt', README.ifc4d); return { target, written, tasks: r.tasks, element_links: r.links }; }
      catch (e) { return fail('bad_input', (e as Error).message, 'Use the navisworks or synchro target for IFC2X3 models.'); }
    }
    case 'simulate_4d': {
      const m = (await modelOf(s.db, projId))!;
      const source = String(a.source ?? 'best');
      try { sourceTasks(s.db, projId, source); } catch (e) { return fail('bad_input', (e as Error).message, 'source: best, planned, actual, late, or a saved baseline name.'); }
      if (a.by != null && a.by !== 'storey' && a.by !== 'class') fail('bad_input', 'by must be storey or class.', 'Leave it out for totals.');
      const at = (v: unknown, what: string) => h.dd(v) ?? fail('bad_input', `${what} is not a date.`, 'YYYY-MM-DD');
      // AGREED LIMIT (owner, 2026-11-28): 7 days — simulate_4d's and render_4d's step when none is given (the answer gives the step) — why: item 26 rule 4,
      // "Defaults - agreed" (the viewer's own step, viewer4d/viewer.ts) — arbitrary by agreement.
      const step = countArg(a.step, 'step', { min: 1 }) ?? 7;
      let dates: number[], stepsNote: string | undefined;
      if (a.date) dates = [at(a.date, 'date')!];
      else {
        const tl = viewerTimeline(s.db, projId, m.index, [source]);
        const from = a.from ? at(a.from, 'from')! : parseP6Date(tl.start ?? '') ?? fail('no_links', 'No linked activity has dates.', 'Link elements and schedule (F9) first.');
        const to = a.to ? at(a.to, 'to')! : parseP6Date(tl.finish ?? '') ?? from;
        // AGREED LIMIT (owner, 2026-11-28, item 26 rule 5): 400 — the steps one simulation computes — why: a bound on one call's work; said when
        // reached, with how to get the rest — arbitrary by agreement.
        dates = []; for (let d = from; d <= to && dates.length < 400; d += step * 1440) dates.push(d);
        if (dates.at(-1)! < to && dates.length < 400) dates.push(to);
        if (dates.at(-1)! < to) stepsNote = `The simulation stops after 400 steps (${step}-day steps from ${formatP6Date(from).slice(0, 10)} to ${formatP6Date(dates.at(-1)!).slice(0, 10)}); the rest, to ${formatP6Date(to).slice(0, 10)}, is not computed: call again with a larger step, or with from after ${formatP6Date(dates.at(-1)!).slice(0, 10)}.`;
      }
      const r = simulate(s.db, projId, m.index, { source, dates, by: a.by, stepDays: step });
      let snapshots: string[] | undefined, note: string | undefined;
      if (Array.isArray(a.snapshots) && a.snapshots.length) {
        const chrome = chromiumPath();
        if (!chrome) note = 'No Chromium to render snapshots (the server’s SCHEDULECRAFT_CHROMIUM is not set): render_4d kind viewer gives a page to look at.';
        else if (m.index.geometryStatus === 'unavailable') note = `The model has no 3D geometry, so there are no snapshots: ${m.index.geometryNote ?? 'its geometry did not build'}.`;
        else {
          const g = await modelWithTiles(s.db, projId, h.tick);
          const dir = pathArg(a.path ?? fail('bad_input', 'path (a folder) is needed for snapshots.', 'Pass path.'), 'path', 'write');
          mkdirSync(dir, { recursive: true });
          const page = writeViewer({ dir: mkdtempSync(join(tmpdir(), 'p6c4d-')), model: { tiles: g.tiles!, hash: g.hash, index: g.index }, timeline: viewerTimeline(s.db, projId, g.index, [source]), options: { left: source, interactive: false, view: a.view ?? 'iso', overlays: ['date', 'legend', 'activity_list'] }, title: 'snapshot', file: 'snapshot.html' })[0];
          let pngs: Buffer[];
          const man = readManifest(g.tiles!);
          try { pngs = await inChromium(chrome, page, (ev, alive) => renderPngs(ev, a.snapshots.map(String), (d, t, n) => h.tick(d, t, `snapshot ${n}`), alive), { frameMs: man ? renderMinutes('software', man.triangles, 1, 0) * 60_000 : 0, what: `the model: ${man?.tiles.length ?? '?'} tiles`, tried: () => 'the processor (software rendering: snapshots do not use the graphics card)' }); } catch (e) { if (e instanceof RenderFailed) return fail('render_failed', e.message, e.code ? `The browser could not hold the model (${e.code}): ${roomFor(e.code)}.` : 'Check the server’s SCHEDULECRAFT_CHROMIUM (a Chromium or Chrome executable).', e.code ? { data: { reason: e.code, ...(e.stuck ? { stuck: e.stuck } : {}) } } : undefined); throw e; } finally { rmSync(dirname(page), { recursive: true, force: true }); }
          snapshots = pngs.map((png, i) => { const p = join(dir, `snapshot-${String(a.snapshots[i]).slice(0, 10)}.png`); h.writeOut(p, png); return p; });
        }
      }
      return { ...r, step_days: step, ...(stepsNote ? { steps_note: stepsNote } : {}), ...(snapshots ? { snapshots } : {}), ...(note ? { note } : {}) };
    }
    case 'compare_4d': {
      const m = (await modelOf(s.db, projId))!;
      const proj = rows(s.db, 'PROJECT').find((p) => p.proj_id === projId)!;
      const date = a.date ? h.dd(a.date) ?? fail('bad_input', 'date is not a date.', 'YYYY-MM-DD') : parseP6Date(proj.last_recalc_date) ?? Math.floor(Date.now() / 60000);
      const by = (a.by ?? 'storey') as 'storey' | 'class' | 'wbs';
      if (!['storey', 'class', 'wbs'].includes(by)) fail('bad_input', 'by must be storey, class or wbs.', '');
      let r;
      try { r = compareAt(s.db, projId, m.index, { at: date, against: String(a.against), lateMeans: a.late_means === 'finish' ? 'finish' : 'start', by }); } catch (e) { return fail('bad_input', (e as Error).message, 'against: a saved baseline name (or planned).'); }
      const totals = { ahead: 0, on_time: 0, late: 0, not_started: 0, complete: 0 } as Record<string, number>;
      for (const v of r.result.values()) totals[v]++;
      const n = r.result.size || 1;
      // PV and EV by zone: each activity's figures shared over its elements
      const costs = activityCosts(s.db, [projId]);
      const { byTask } = linkMaps(s.db, projId);
      const zoneOf = new Map<string, string>();
      const wbs = new Map(rows(s.db, 'PROJWBS').map((w) => [w.wbs_id, w.wbs_short_name]));
      const tasks = new Map(rows(s.db, 'TASK').filter((t) => t.proj_id === projId).map((t) => [t.task_id, t]));
      for (const e of m.index.elements) zoneOf.set(e.guid, by === 'class' ? e.ifcClass : by === 'storey' ? e.storey || '(none)' : '');
      const money: Record<string, { pv: number; ev: number }> = {};
      for (const [taskId, ls] of byTask) {
        const c = costs.get(taskId); if (!c) continue;
        const ev = earnedValue(c);
        for (const l of ls) { const z = by === 'wbs' ? wbs.get(tasks.get(taskId)?.wbs_id ?? '') ?? '(none)' : zoneOf.get(l.guid) ?? '(none)'; const zz = money[z] ?? (money[z] = { pv: 0, ev: 0 }); zz.pv += ev.pv / ls.length; zz.ev += ev.ev / ls.length; }
      }
      const r2 = (v: number) => Math.round(v * 100) / 100;
      return {
        date: formatP6Date(date), against: String(a.against), late_means: a.late_means === 'finish' ? 'finish' : 'start', by, totals, percent: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Math.round((v / n) * 1000) / 10])),
        zones: Object.entries(r.zones).map(([zone, c]) => ({ zone, ...c, ...(money[zone] ? { pv: r2(money[zone].pv), ev: r2(money[zone].ev), spi: money[zone].pv ? r2(money[zone].ev / money[zone].pv) : null } : {}) })),
        late_elements: [...r.result].filter(([, v]) => v === 'late').map(([g]) => g), ahead_elements: [...r.result].filter(([, v]) => v === 'ahead').map(([g]) => g),
        critical_path: criticalChanges(s.db, projId, String(a.against)),
      };
    }
    case 'set_element_status': {
      const status = String(a.status ?? '');
      if (!['installed', 'in_progress', 'not_installed'].includes(status)) fail('bad_input', `Unknown status "${a.status}".`, 'Use installed, in_progress or not_installed.');
      const date = h.dd(a.date) ?? fail('bad_input', 'date is not a date.', 'YYYY-MM-DD');
      const m = await modelOf(s.db, projId, false);
      const guids = (Array.isArray(a.guids) ? a.guids : []).map(String);
      const unknown = m ? guids.filter((g) => !m.byGuid.has(g)) : [];
      const ok = guids.filter((g) => !unknown.includes(g));
      const { byGuid, byTask } = linkMaps(s.db, projId);
      return h.apply('Element status', (d) => {
        const T = t4d(d, T4D.status);
        for (const g of ok) T.rows.push({ status_id: String(nextId(d, T4D.status)), proj_id: projId, guid: g, status, date: formatP6Date(date!) });
        // each touched activity: the share of its built elements now installed
        const latest = new Map<string, string>();
        for (const r of rows(d, T4D.status).filter((x) => x.proj_id === projId).sort((x, y) => x.date.localeCompare(y.date))) latest.set(r.guid, r.status);
        const touched = new Set(ok.flatMap((g) => (byGuid.get(g) ?? []).filter((l) => l.role === 'built').map((l) => l.task_id)));
        const code = new Map(rows(d, 'TASK').map((t) => [t.task_id, t]));
        const proposals = [...touched].map((taskId) => { const els = (byTask.get(taskId) ?? []).filter((l) => l.role === 'built'); const inst = els.filter((l) => latest.get(l.guid) === 'installed').length; return { activity: code.get(taskId)!.task_code, installed: inst, elements: els.length, proposed_percent: Math.round((inst / Math.max(1, els.length)) * 1000) / 10, current_percent: Number(code.get(taskId)!.phys_complete_pct || 0) }; });
        if (a.apply_percent === true) {
          // installed elements mean the work began: an activity not yet started gets the earliest status date as its actual start
          const pcode = rows(d, 'PROJECT').find((x) => x.proj_id === projId)!.proj_short_name;
          const first = new Map<string, string>();
          for (const r of rows(d, T4D.status).filter((x) => x.proj_id === projId && x.status !== 'not_installed')) for (const l of byGuid.get(r.guid) ?? []) if (l.role === 'built' && (!first.has(l.task_id) || r.date < first.get(l.task_id)!)) first.set(l.task_id, r.date);
          const ops = proposals.flatMap((p) => { const t = rows(d, 'TASK').find((x) => x.proj_id === projId && x.task_code === p.activity)!; return [...(!t.act_start_date && p.proposed_percent > 0 ? [{ op: 'update_activity', id: p.activity, project: pcode, actual_start: first.get(t.task_id) }] : []), ...(t.act_start_date || p.proposed_percent > 0 ? [{ op: 'update_activity', id: p.activity, project: pcode, percent_complete: p.proposed_percent }] : [])]; });
          const r = applyOps(d, ops, { hoursPerDay: s.hpd });
          if (!r.ok) fail('bad_input', r.error!.message, '');
        }
        return { recorded: ok.length, ...(unknown.length ? { unknown_guids: unknown } : {}), activities: proposals, applied_percent: a.apply_percent === true };
      });
    }
    case 'render_4d': {
      const kind = String(a.kind ?? 'viewer');
      if (!['viewer', 'images', 'video'].includes(kind)) fail('bad_input', `Unknown kind "${kind}".`, 'Use viewer, images or video.');
      // who draws images and video (owner decision D2, 2027-01-02): the browser route (a Chromium here, else the user's own browser or
      // the desktop app: the client render) or Bob on this server (core/bim/bob4d.ts: no browser, unattended)
      const route = String(a.renderer ?? 'browser'); // (browser or bob: the schema's enum is checked before the call)
      const estimate = a.estimate === true;
      if (kind === 'viewer' && (route === 'bob' || estimate)) fail('bad_input', `${route === 'bob' ? 'renderer "bob"' : 'estimate'} is for kind images and video: the viewer is a page, drawn by the browser that opens it.`, 'Leave it out for the viewer, or ask for kind "images" or "video".');
      const OVERLAYS = ['date', 'legend', 'activity_list', 'gantt_strip', 's_curve'];
      if (a.overlays != null && (!Array.isArray(a.overlays) || a.overlays.some((x: unknown) => !OVERLAYS.includes(String(x))))) fail('bad_input', `overlays is a list of ${OVERLAYS.join(', ')}${Array.isArray(a.overlays) ? ` (not ${a.overlays.filter((x: unknown) => !OVERLAYS.includes(String(x))).map((x: unknown) => JSON.stringify(x)).join(', ')})` : ''}.`, 'e.g. {"overlays": ["date", "legend"]}; [] for none.');
      const browserOnly = route === 'bob' && Array.isArray(a.overlays) ? a.overlays.map(String).filter((x: string) => !['date', 'legend'].includes(x)) : [];
      if (browserOnly.length) fail('bad_input', `renderer "bob" draws the date and legend overlays only; ${browserOnly.join(', ')} ${browserOnly.length === 1 ? 'is' : 'are'} drawn by the browser route.`, `Leave ${browserOnly.length === 1 ? 'it' : 'them'} out, or render with renderer "browser" (the default).`);
      if (route === 'bob' && a.boxes === true) fail('bad_input', 'boxes is for the browser route: Bob draws the full geometry, fast.', 'Leave boxes out, or render with renderer "browser".');
      // a date that cannot be read, and a view the viewer has not, are refused (never read as no date, or as iso)
      for (const k of ['from', 'to'] as const) if (a[k] != null && a[k] !== '' && parseP6Date(String(a[k])) == null) fail('bad_input', `${k} ${JSON.stringify(a[k])} is not a date.`, `Send ${k} as a date such as "2026-03-02", or leave it out for the schedule's own ${k === 'from' ? 'start' : 'finish'}.`);
      if (a.view != null && !['iso', 'top', 'front', 'side'].includes(String(a.view))) fail('bad_input', `Unknown view ${JSON.stringify(a.view)}.`, 'Use iso (the default), top, front or side.');
      // the full geometry, as display tiles (meshed now if the model was opened without geometry)
      const m = await modelWithTiles(s.db, projId, h.tick);
      const layout = a.layout === 'side_by_side' ? 'side_by_side' : 'single';
      const left = String(a.left ?? (layout === 'side_by_side' ? '' : 'best')) || fail('bad_input', 'side_by_side needs left (a saved baseline name, or planned).', 'e.g. {"layout": "side_by_side", "left": "BL-2026-03"}');
      const right = String(a.right ?? 'best');
      const sources = [...new Set([left, right, 'best', 'planned'])];
      let timeline;
      try { timeline = viewerTimeline(s.db, projId, m.index, sources); } catch (e) { return fail('bad_input', (e as Error).message, 'left/right: best, planned, actual, late, or a saved baseline name.'); }
      // the viewer of a model with nothing linked is the model as it is (a model-only workspace, the platform's preview); a picture of
      // the schedule needs links
      const unlinked = !timeline.activities.length;
      if (unlinked && kind !== 'viewer') fail('no_links', 'No activity has linked elements.', 'Link elements first: edit {operations: [{op: "link_elements", links: […]}]} or [{op: "link_by_rules", rules: […]}].');
      const growth = String(a.growth ?? 'none');
      if (!['none', 'bottom_up', 'top_down', 'left_right', 'right_left'].includes(growth)) fail('bad_input', `Unknown growth "${growth}".`, 'Use none, bottom_up, top_down, left_right or right_left.');
      const options: ViewerOptions = { layout, left, right, compare: a.compare === true, step: countArg(a.step, 'step', { min: 1 }) ?? 7, growth, overlays: Array.isArray(a.overlays) ? a.overlays.map(String) : unlinked ? [] : route === 'bob' ? ['date', 'legend'] : ['date', 'legend', 'activity_list', ...(kind === 'video' ? ['gantt_strip'] : [])], ...(unlinked ? { modelOnly: true } : {}), view: a.view ?? 'iso', interactive: kind === 'viewer', title: rows(s.db, 'PROJECT').find((p) => p.proj_id === projId)!.proj_short_name };
      // path: a folder, or (the viewer) the page's own .html name, what it needs written beside it
      const asked4d = pathArg(a.path, 'path', 'write'), pageFile = kind === 'viewer' && /\.html?$/i.test(asked4d) ? basename(asked4d) : null;
      const dir = pageFile ? dirname(asked4d) : asked4d;
      mkdirSync(dir, { recursive: true }); // inside the write root (pathArg checked it)
      const title = `${options.title} 4D`;
      const model = { tiles: m.tiles!, hash: m.hash, index: m.index };
      const manifest = manifestOf(m.tiles!);
      // images and video: standard (the full geometry, 1280x720), high (1920x1080) or draft (854x480, each element drawn
      // as its bounding box: quick on any machine); auto (the default) is standard unless that would take longer than
      // AUTO_DRAFT_MINUTES (5, owner decision 2026-10-27) on the machine that draws, then draft. The answer says which,
      // and why. The machine that draws: this server's graphics card or processor (probeRenderer), or, with no Chromium
      // here, the user's own graphics card (the client render), which is estimated as a graphics card
      const asked = String(a.quality ?? 'auto');
      if (!['auto', 'draft', 'standard', 'high'].includes(asked)) fail('bad_input', `Unknown quality "${asked}".`, 'Use auto, draft, standard or high.');
      const chrome = kind === 'viewer' || (route === 'bob' && !estimate) ? null : chromiumPath();
      const renderer = chrome ? await probeRenderer(chrome, manifest.bytes) : null;
      // a timeline with no dates spans 30 days, as the viewer plays it (viewer4d/viewer.ts, its AGREED LIMIT): said in the answer's notes
      let spanDefault = false;
      const span = (() => { const f = parseP6Date(a.from ? String(a.from) : timeline.start ?? ''), t = parseP6Date(a.to ? String(a.to) : timeline.finish ?? ''); if (f != null && t != null && t >= f) return t - f; spanDefault = true; return 30 * 1440; })();
      const spanNotes = () => (spanDefault ? { notes: ['The timeline has no start and finish to span (no dated activity, or from and to not given): the render covers 30 days, as the viewer plays it; pass from and to for another span.'] } : {});
      // AGREED LIMIT (owner, 2026-11-28, item 26 rule 5): 500 pictures, 100,000 video frames — the most one render makes — why: a bound on one
      // call's work and files; said when reached (frames_note), with how to get the rest — arbitrary by agreement.
      const FRAME_CAP = kind === 'images' ? 500 : 100_000, wanted = Math.floor(span / (options.step! * 1440)) + 1, frames = Math.min(FRAME_CAP, wanted);
      const framesNote = wanted > FRAME_CAP ? `This render stops at ${FRAME_CAP} ${kind === 'images' ? 'pictures' : 'frames'} of the ${wanted} its dates and step would give (the first ${FRAME_CAP} steps of ${options.step} days): render again with a larger step, or a narrower from / to, for the rest.` : undefined;
      const planFor = (drawing: 'gpu' | 'software', fellBack?: { reason: string; firstMinutes: number }, pin?: { quality: string; boxes: boolean; width: number; height: number }) => planRender({ kind: drawing, client: !chrome, ...(renderer?.kind === 'gpu' ? { gpuName: renderer.name } : {}), ...(fellBack ? { fellBack } : {}), asked: (pin ? pin.quality : asked) as 'auto' | 'draft' | 'standard' | 'high', boxes: pin ? pin.boxes : a.boxes === true, triangles: manifest.triangles, tileBytes: manifest.bytes, elements: m.index.elements.length, frames, sides: layout === 'side_by_side' ? 2 : 1, width: pin ? pin.width : countArg(a.width, 'width', { min: 1 }), height: pin ? pin.height : countArg(a.height, 'height', { min: 1 }) });
      // a resume adopts the picture the kept render was drawn with for what the caller left to auto (quality, size, boxes): auto is
      // never decided again, so a load or a remembered card failure that would now pick another plan cannot refuse the resume.
      // What the caller gave is used as given (and a difference is a resume_mismatch)
      const kept = kind !== 'viewer' && a.resume != null ? keptPicture(pathArg(a.resume, 'resume', 'write')) : null;
      const adopt = kept ? { quality: asked !== 'auto' ? asked : kept.quality, boxes: a.boxes === true || (a.boxes == null && kept.boxes), width: countArg(a.width, 'width', { min: 1 }) ?? kept.width, height: countArg(a.height, 'height', { min: 1 }) ?? kept.height } : undefined;
      let plan = planFor(chrome ? renderer?.kind ?? 'software' : 'gpu', undefined, adopt);
      if (adopt && asked === 'auto' && plan.quality === kept!.quality) plan = { ...plan, note: `${plan.note ? `${plan.note} ` : ''}Continuing a kept render: quality ${kept!.quality} (${kept!.width}x${kept!.height}${kept!.boxes ? ', boxes' : ''}) is the one it was drawn with, not decided again.`.trim() };
      const linked = timeline.elements.linked;
      const display = () => { const t = manifestOf(m.tiles!); return { tiles: t.tiles.length, mb: Math.round(t.bytes / 1048576), triangles: t.triangles, instances: t.instances, ...(plan.boxes ? { boxes: true } : {}) }; };
      if (kind === 'viewer') { const written = writeViewer({ dir, model, timeline, options, title, boxes: plan.boxes, file: pageFile ?? `${options.title}-4D.html` }); return { kind, written, activities: timeline.activities.length, linked_elements: linked, display: display(), ...(unlinked ? { note: 'No activity has linked elements: the page shows the model as it is, with nothing scheduled. For the 4D, link elements first (edit {operations: [{op: "link_elements", …}]} or [{op: "link_by_rules", …}]).' } : {}), hooks: 'WHIQ4D_EXPORT (started, status, ready, max, setStep, frame) and P6C4D_API (ready, status, setDate, setSource, highlight, encode, png)' }; }
      let fellBack: Renderer | null = null, gpuWhy = '';
      // what the answer says of the render: the quality, what to tell the user, the estimate and who drew (all of them
      // follow a fall back to the processor)
      const how = () => ({ quality: plan.quality, drawn: plan.drawn, ...(plan.note ? { quality_note: plan.note } : {}), estimated_minutes: Math.round(plan.minutes * 10) / 10, ...(fellBack ? { renderer: fellBack } : renderer ? { renderer } : {}) });
      // fps below 1 holds each frame longer (0.25 = 4 s a frame)
      // AGREED LIMIT (owner, 2026-11-28): 4 frames a second when none is given; 1/60 to 60 (a frame held a minute at most, 60 a second at most) — render_4d's
      // frame rate, refused outside it in words — why: item 26 rule 4, "Defaults - agreed", and the range the platform's client render refuses the same way
      // before any frame (item 84.2 E14) — arbitrary by agreement.
      const fps = a.seconds_per_frame != null ? 1 / numArg(a.seconds_per_frame, 'seconds_per_frame', { min: 1 / 60, max: 60 })! : numArg(a.fps, 'fps', { min: 1 / 60, max: 60 }) ?? 4;
      const format = a.format === 'webm' ? 'webm' : 'mp4';
      const name = a.file_name ? basename(String(a.file_name)).replace(/\.(mp4|webm)$/i, '') : `${options.title}-4D`;
      // ── the Bob route, and the estimate of both routes ─────────────────────────────────────────────────────────────────────────
      if (route === 'bob' || estimate) {
        // the picture: quality is its size only (Bob draws the full geometry at every quality); auto is standard
        const q = asked === 'auto' ? 'standard' : (asked as 'draft' | 'standard' | 'high');
        const askedW = countArg(a.width, 'width', { min: 1 }) ?? QUALITY_SIZE[q][0], askedH = countArg(a.height, 'height', { min: 1 }) ?? QUALITY_SIZE[q][1];
        const P = layout === 'side_by_side' ? 2 : 1;
        // two panes of one width, and a video's sides even (as the viewer makes them): the answer says when the size drawn is not the one asked
        let bw = P * Math.floor(askedW / P), bh = askedH;
        if (kind === 'video') { bw &= ~1; bh &= ~1; }
        const sizeNote = bw !== askedW || bh !== askedH ? `${askedW} x ${askedH} is drawn ${bw} x ${bh}: ${[P > 1 && askedW % 2 ? 'two panes of one width' : '', kind === 'video' && (askedW % 2 || askedH % 2) ? 'a video\u2019s sides are even' : ''].filter(Boolean).join('; ')}.` : undefined;
        const paneW = bw / P;
        // Bob's own limits on one picture (each pane): at most 8192 x 4096 pixels in all, and at least 8 each way (it would raise a smaller side without a word)
        const bobTooBig = paneW * bh > BOB_MAX_PIXELS ? `Bob draws a picture of at most 8192 x 4096 pixels in all; ${paneW} x ${bh}${P > 1 ? ' (each of the two panes)' : ''} is more.`
          : paneW < BOB_MIN_SIDE || bh < BOB_MIN_SIDE ? `Bob draws a picture at least ${BOB_MIN_SIDE} pixels each way; ${paneW} x ${bh}${P > 1 ? ' (each of the two panes)' : ''} is less.` : null;
        if (bobTooBig && route === 'bob') fail('bad_input', bobTooBig, paneW < BOB_MIN_SIDE || bh < BOB_MIN_SIDE ? 'Ask for a larger width and height.' : 'Ask for a smaller width and height.');
        // the frames' dates, as the browser route makes them: images from..to a step apart (at most 500); video the viewer's sweep
        // (frame i is the date a + i * step, the last held at the finish)
        let dates: number[];
        if (kind === 'images') {
          dates = [];
          const f0 = parseP6Date(a.from ? String(a.from) : timeline.start ?? ''), t0 = parseP6Date(a.to ? String(a.to) : timeline.finish ?? '');
          const from = f0 ?? 0, to = t0 ?? from + 30 * 1440; // (no dates: 30 days from 0, as the viewer plays it and the images of the browser route)
          for (let d = from; d <= to && dates.length < FRAME_CAP; d += options.step! * 1440) dates.push(d);
        } else {
          const s0 = viewerMin(timeline.start) ?? 0, s1 = viewerMin(timeline.finish) ?? s0 + 30 * 1440;
          const from = viewerMin(a.from ? String(a.from) : null) ?? s0, to = viewerMin(a.to ? String(a.to) : null) ?? s1, step = options.step! * 1440;
          const n = Math.min(FRAME_CAP, Math.floor((to - from) / step + 1e-6) + 1);
          dates = Array.from({ length: Math.max(0, n) }, (_, k) => Math.min(from + k * step, to));
        }
        if (!dates.length) fail('bad_input', `There are no frames from ${a.from ?? timeline.start} to ${a.to ?? timeline.finish}: to is before from.`, 'Give a from before to.');
        const label = (src: string) => timeline.sources.find((x) => x.name === src)?.label ?? src;
        const panes = layout === 'side_by_side' ? [{ source: left, compare: false, label: label(left) }, { source: right, compare: options.compare === true, label: options.compare ? `${label(right)} against ${label(left)}` : label(right) }]
          : [{ source: left, compare: options.compare === true, label: options.compare ? `best against ${label(left)}` : label(left) }];
        const partsDir = join(dir, `${name}.parts`);
        // the memory each step takes is counted against the server's budget first: past it, the step is refused in words
        const reserve = (bytes: number, what: string) => reserveMemory(bytes, cap(what), 'Render a narrower span (from / to), a larger step or one pane; or render with renderer "browser" (it reads the model tile by tile).');
        const bobIn = (tick: Bob4dInput['tick']): Bob4dInput => ({ tilesDir: m.tiles!, manifest, timeline, panes, against: left, growth: growth as Bob4dInput['growth'], view: options.view ?? 'iso', overlays: options.overlays ?? [], title: options.title, dates, width: bw, height: bh, kind: kind as 'images' | 'video', fps, format, parts: partsDir, ffmpeg: ffmpegPath(), tick, reserve });
        // what this server lacks for a Bob render of this shape (Bob, ffmpeg, a font)
        const lacks = bobProblem(kind as 'images' | 'video', panes.length, options.overlays?.length ?? 0);
        if (estimate) {
          // each route: whether it can draw here, and what it would take (Bob: measured here, the set-up and two pictures drawn and timed)
          let bob: Record<string, unknown>;
          if (lacks) bob = { available: false, why: lacks.message };
          else if (bobTooBig) bob = { available: false, why: bobTooBig };
          else {
            try { const e = await estimateBob4d(bobIn(h.tick)); bob = { available: true, where: 'this server, Bob (fast drawing, unattended: no browser)', estimated_minutes: e.estimated_minutes, seconds_per_frame: e.seconds_per_frame, size: [bw, bh], ...(sizeNote ? { size_note: sizeNote } : {}), overlays: 'date and legend only' }; }
            catch (e) { if (!(e instanceof RenderFailed || e instanceof GlbTooLarge || (e instanceof ToolError && e.code === 'memory_budget'))) throw e; bob = { available: false, why: e.message }; }
          }
          const browser = { available: true, where: chrome ? (renderer?.kind === 'gpu' ? `this server\u2019s graphics card (${renderer.name})` : 'this server\u2019s processor (software rendering in Chromium)') : 'the user\u2019s own graphics card: the client render, in the user\u2019s open browser tab or the desktop app', quality: plan.quality, size: [plan.width, plan.height], estimated_minutes: Math.round(plan.minutes * 10) / 10, ...(plan.note ? { quality_note: plan.note } : {}) };
          return { kind, rendered: false, frames: dates.length, ...(framesNote ? { frames_note: framesNote } : {}), ...spanNotes(), routes: { browser, bob } };
        }
        // what this server lacks for it, said before anything is written
        if (lacks) fail(lacks.code!, lacks.message, lacks.code === 'font_unavailable' ? 'Reinstall ScheduleCraft with its fonts/ folder, or render with renderer "browser" (the default).' : `Render with renderer "browser" (the default)${lacks.code === 'ffmpeg_unavailable' && kind === 'images' ? ', or ask for one pane with overlays: [] (Bob\u2019s own pictures need no ffmpeg)' : ''}.`);
        // one render at a time in a .parts folder (as the browser route)
        const claim = foldPath(partsDir);
        if (rendering.has(claim)) { const was = rendering.get(claim)?.(); fail('render_busy', `Another render_4d call in this server is still working in ${partsDir}${was ? ` (job ${was})` : ''}: a cancelled job answers before it has stopped.`, `Wait for it to end${was ? ` (job_status ${was})` : ''}, then call again: with resume if it kept frames, else as it was.`, { data: { parts: partsDir, ...(was ? { job_id: was } : {}) } }); }
        rendering.set(claim, h.job);
        try {
          const { handle: _h, owner_key: _k, caller: _c, async: _a, resume: _r, ...args } = a;
          const fingerprint = JSON.parse(JSON.stringify({ renderer: 'bob', bob: bobVersion(), kind, name, format, model: m.hash, timeline: hashOf(timeline), layout, left, right, compare: options.compare, step: options.step, growth, overlays: options.overlays, view: options.view, from: a.from ?? null, to: a.to ?? null, fps, width: bw, height: bh })) as Record<string, unknown>;
          const manifestPath = join(partsDir, BOB_MANIFEST);
          const keepWords = `to continue, call render_4d again with the same arguments and resume: "${manifestPath}"; a call without resume starts over (it replaces the old parts of that name)`;
          const report = () => { const done = framesKept(partsDir, panes.length, dates.length).reduce((n, x) => n + x, 0); return { frames_done: done, frames_total: dates.length, parts: partsDir, resume: manifestPath }; };
          let resumed = 0, fresh = false;
          if (a.resume != null) {
            const file = pathArg(a.resume, 'resume', 'write');
            let kept: ReturnType<typeof readBobManifest>;
            try { kept = readBobManifest(file); } catch (e) { return fail('resume_not_readable_now', `The kept render at "${String(a.resume)}" could not be read now (${(e as Error).message}). Nothing was removed.`, 'Call render_4d again with the same arguments and the same resume (do not start over: that would replace the kept frames).', { data: { resume: String(a.resume) } }); }
            if (!kept) return fail('resume_unreadable', `There is nothing to continue at "${String(a.resume)}" (no render.json of a render there; a render that finished removes its parts).`, 'Render afresh: call render_4d again without resume.');
            if (kept === 'browser') return fail('resume_mismatch', `The kept render at "${String(a.resume)}" was drawn by the browser route, not by Bob. Nothing was removed.`, 'Continue it with renderer "browser" and the same arguments and resume, or render afresh with Bob (without resume).');
            const changed = [...(kept.m.kind !== kind ? [`kind was ${kept.m.kind}, now ${kind}`] : []), ...(foldPath(kept.path) !== foldPath(manifestPath) ? [`path or file_name changed (the kept render is in ${dirname(kept.path)})`] : []), ...fingerprintDiff(kept.m.fingerprint, fingerprint)];
            if (changed.length) return fail('resume_mismatch', `The kept render is not this one: ${changed.join('; ')}.`, `Render afresh, or give the arguments the failed call had (to continue it with resume: "${kept.path}"). Nothing was removed.`, { data: { changed, resume: kept.path } });
            resumed = report().frames_done;
          } else {
            // a call without resume replaces the earlier parts of this name (either route's)
            try { rmSync(partsDir, { recursive: true, force: true }); } catch (e) { return fail('parts_not_replaceable_now', `The earlier parts of "${name}" at "${partsDir}" cannot be replaced right now (${(e as Error).message}). Nothing was lost.`, 'Close the program holding a file in them (or wait for it to let go), then call render_4d again.', { data: { parts: partsDir } }); }
            mkdirSync(partsDir, { recursive: true });
            fresh = true;
            h.writeOut(manifestPath, JSON.stringify({ format: 'p6c-4d-bob-render', version: 1, kind, arguments: args, fingerprint, frames_total: dates.length, panes: panes.length }, null, 1));
          }
          const ext = format === 'webm' ? 'webm' : 'mp4';
          const video = join(dir, `${name}.${ext}`), joined = join(partsDir, `joined.${ext}.schedulecraft-tmp`);
          const fileOf = (n: number) => join(dir, `${name}-${String(n).padStart(4, '0')}-${formatP6Date(dates[n]).slice(0, 10)}.png`);
          // test only (testHooks): the render fails once when this many frames are drawn and more are still to draw
          let failedOnce = false;
          const tick: Bob4dInput['tick'] = async (d, t, w) => { const at = testHooks.failAtFrame; if (!failedOnce && at != null && at > 0 && d >= at && d < t && / pictures drawn$/.test(w)) { failedOnce = true; throw new RenderFailed(`Test: the render was made to fail after ${d} frames (testHooks.failAtFrame).`, testHooks.failCode ?? 'test_failure'); } return h.tick(d, t, w); };
          let r;
          try { r = await renderBob4d(bobIn(tick), kind === 'video' ? { video: joined } : { image: fileOf }); }
          catch (e) {
            const k = report();
            // parts this call made that hold no frame go (a kept render loaded for a resume is never removed)
            if (!k.frames_done && fresh) rmSync(partsDir, { recursive: true, force: true });
            if (!k.frames_done && e instanceof GlbTooLarge) return fail('model_too_large', `${e.message}: Bob draws the model from one GLB.`, 'Render with renderer "browser" (it draws the model from its tiles).', { data: { renderer: bobRenderer(), bytes: e.bytes } });
            if (!k.frames_done) { if (e instanceof ToolError || (e as { code?: string } | null)?.code === 'cancelled') throw e; return fail('render_failed', `The render drawn by Bob stopped: ${(e as Error).message}`, (e as RenderFailed).code === 'disk_full' ? 'Free disk space on the server, then render again.' : 'Fix the cause, or render with renderer "browser" (the default).', { data: { renderer: bobRenderer(), ...((e as RenderFailed).code ? { reason: (e as RenderFailed).code } : {}), ...((e as RenderFailed).stuck ? { stuck: (e as RenderFailed).stuck } : {}), cause: (e as Error).message } }); }
            if ((e as { code?: string } | null)?.code === 'cancelled') {
              return { kind, rendered: false, partial: true, stopped: 'cancelled', renderer: bobRenderer(), ...k, note: `Cancelled with ${k.frames_done} of ${k.frames_total} frames kept: ${keepWords} (only the missing frames are drawn).` };
            }
            if (e instanceof ToolError) throw e;
            const next = (e as RenderFailed).code === 'disk_full' ? 'Free disk space on the server (the frames are kept in the parts folder until the render is done)' : 'Fix the cause';
            return fail('render_failed', `The render drawn by Bob stopped: ${(e as Error).message}`, `${next}; ${k.frames_done} of ${k.frames_total} frames are kept: ${keepWords} (only the missing frames are drawn).`, { data: { renderer: bobRenderer(), ...((e as RenderFailed).code ? { reason: (e as RenderFailed).code } : {}), ...((e as RenderFailed).stuck ? { stuck: (e as RenderFailed).stuck } : {}), cause: (e as Error).message, ...k } });
          }
          if (kind === 'video') moveInto(joined, video);
          let note: string | undefined;
          try { rmSync(partsDir, { recursive: true, force: true }); } catch (e) { note = `The render is finished, but its parts folder could not be removed: ${partsDir} (${(e as Error).message}). It can be deleted by hand.`; }
          const notes = [...((spanNotes() as { notes?: string[] }).notes ?? []), ...(sizeNote ? [sizeNote] : []), ...r.notes];
          return { kind, rendered: true, renderer: bobRenderer(), quality: q, drawn: { geometry: 'full', width: bw, height: bh }, written: kind === 'video' ? [video] : r.written, frames: dates.length, ...(kind === 'video' ? { mime: `video/${ext}`, fps } : {}), size: [bw, bh], overlays: options.overlays, ...(resumed ? { resumed_frames: resumed } : {}), ...(framesNote ? { frames_note: framesNote } : {}), ...(notes.length ? { notes } : {}), display: display(), ...(note ? { note } : {}) };
        } finally { rendering.delete(claim); }
      }
      // the render page: the viewer script inside it, its tiles in model-<hash>/ beside it (docs/4d-tiles-contract.md)
      // with a Chromium here the page is only the render's means: written apart, gone after; without one it is what the
      // client route renders, so it goes to the outputs (the platform serves it from there)
      const pageDir = chrome ? mkdtempSync(join(tmpdir(), 'p6c4d-render-')) : dir;
      const writePage = () => writeViewer({ dir: pageDir, model, timeline, options, title, boxes: plan.boxes, file: `${options.title}-4D-render.html` });
      // a render Bob kept is continued by Bob only (checked before anything is written: the render page, the no-Chromium answer that would keep it for a Chromium)
      if (a.resume != null) { let kept: ReturnType<typeof readBobManifest> = null; try { kept = readBobManifest(pathArg(a.resume, 'resume', 'write')); } catch { /* unreadable now: the browser route's own read says so */ } if (kept && kept !== 'browser') fail('resume_mismatch', `The kept render at "${String(a.resume)}" was drawn by Bob, not by the browser route. Nothing was removed.`, 'Continue it with renderer "bob" and the same arguments and resume, or render afresh with the browser (without resume).'); }
      let pageFiles = writePage();
      let page = pageFiles[0];
      let parts = null as Parts | null, resumed = 0, claimed: string | null = null, fresh = false;
      // (only parts this call made are removed when it ends with nothing kept: a folder loaded for a resume is never removed by a refusal or a failure)
      const dropEmpty = () => { if (parts && fresh && !parts.kept) parts.discard(); };
      // what every answer with kept work says about continuing (the tool reads exactly this path, never searches for one)
      const keepWords = (resume: string) => `to continue, call render_4d again with the same arguments and resume: "${resume}"; a call without resume starts over (it replaces the old parts of that name)`;
      // a render the browser could not finish: the cause, and the next step. Smaller quality first is the general retry
      const failed = (e: unknown) => {
        // a cancelled render keeps what it made: a partial answer (the job ends 'cancelled' with this result), as a failure's data says
        if ((e as { code?: string } | null)?.code === 'cancelled' && parts) {
          if (!parts.kept) dropEmpty();
          else { const k = parts.report(); return { kind, rendered: false, partial: true, stopped: 'cancelled', ...k, note: `Cancelled with ${k.frames_done} of ${k.frames_total} frames kept: ${keepWords(k.resume!)} (only the missing frames are made).` }; }
        }
        // a tool error that is already worded (a refused resume, a failed join) goes on as it is, and carries what is kept (and how to
        // continue) when it does not say it already; with nothing kept, the parts made for it are removed
        if (e instanceof ToolError) {
          const k = parts && parts.kept ? parts.report() : null;
          if (!k) { dropEmpty(); throw e; }
          if (e.data?.frames_done != null) throw e;
          throw new ToolError(e.code, e.message, `${e.hint ? `${e.hint} ` : ''}${k.frames_done} of ${k.frames_total} frames are kept: ${keepWords(k.resume!)}.`, { ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}), data: { ...e.data, ...k } });
        }
        if (!(e instanceof RenderFailed)) {
          if (!parts || !parts.kept) { dropEmpty(); throw e; }
          const k = parts.report();
          return fail('render_failed', `The render stopped: ${(e as Error).message}`, `${k.frames_done} of ${k.frames_total} frames are kept: fix the cause, then ${keepWords(k.resume!)} (only the missing frames are made).`, { data: { cause: (e as Error).message, ...k } });
        }
        const smaller = plan.boxes ? '' : 'Try a smaller quality first (quality: "draft", each element a simple box at 854x480)';
        const lead = fellBack ? `The graphics card could not finish the render (${gpuWhy}), and the render with the processor then failed too: ` : '';
        const next = e.code === 'render_stuck' ? `${smaller ? `${smaller}; ` : ''}if the server's graphics card hangs, an administrator can set SCHEDULECRAFT_RENDER_GPU=off (the processor draws); or render on a machine with a working graphics card.`
          : e.code === 'disk_full' ? 'Free disk space on the server (the browser profile and the render page are in its temp folder), then retry.'
          : e.code ? `${smaller ? `${smaller}; if that fails too, ` : ''}the browser could not hold the model (${e.code}): ${roomFor(e.code)}${plan.boxes ? '' : ', or ask for boxes: true (each element drawn as its bounding box)'}.`
          : `${smaller ? `${smaller}; if that fails too, c` : 'C'}heck the server’s SCHEDULECRAFT_CHROMIUM (a Chromium or Chrome executable), or render on a GPU with the client_render route.`;
        // what was made before it stopped is kept: the answer says how far it got and how to continue
        const kept = parts && parts.kept ? parts.report() : null;
        if (parts && !kept) dropEmpty();
        const withBob = bobPath() ? ' Or draw it on this server with Bob: renderer "bob" (no browser; estimate: true says what it would take).' : '';
        const cont = kept ? ` ${kept.frames_done} of ${kept.frames_total} frames are kept (${kind === 'video' ? 'whole chunks of the video' : 'images'} written): ${keepWords(kept.resume!)} (only the missing frames are made).` : '';
        return fail('render_failed', `${lead}${e.message}`, next + withBob + cont, e.code || kept ? { data: { ...(e.code ? { reason: e.code } : {}), ...(e.stuck ? { stuck: e.stuck } : {}), ...(fellBack ? { graphics_card_failed: gpuWhy } : {}), cause: e.message, ...(kept ?? {}) } } : undefined);
      };
      try {
      if (!chrome) return { kind, rendered: false, ...how(), viewer: page, written: pageFiles, display: display(), client_render: { artifact: page, hooks: 'WHIQ4D_EXPORT', step: options.step, width: plan.width, height: plan.height, ...(pageFiles.length > 1 ? { model_folder: dirname(pageFiles[1]), files: pageFiles.slice(1), contract: 'docs/4d-tiles-contract.md (p6c-4d-tiles v1)' } : {}) }, note: `No Chromium here (the server’s SCHEDULECRAFT_CHROMIUM is not set), so nothing was rendered: the viewer page is written with the model’s files in a folder beside it (served with it); render it on a GPU with the WHIQ4D_EXPORT hooks (the client render) or the desktop app (Extensions > 4D > Video), or call P6C4D_API.encode() in a browser that opens the page served with its folder.${bobPath() ? ' This server has Bob: renderer "bob" draws it here instead, unattended (estimate: true says what each would take).' : ''}${a.resume != null ? ` resume was given, but there is no Chromium here to continue a render with: nothing was read or changed, and the parts at "${String(a.resume)}" stay for a run with Chromium.` : ''}` };
      // continuing a render: the parts folder <path>/<name>.parts/ holds what a failed one made (core/bim/renderParts.ts)
      const diskFull = (e: unknown): never => { if ((e as NodeJS.ErrnoException).code === 'ENOSPC') throw new RenderFailed('Writing the render’s files failed: the disk is full.', 'disk_full'); throw e; };
      // the parts go after a finished render; a folder that cannot be removed (a locked file) never turns the finished render into an error: the answer says so
      const tidy = (p: Parts): string | undefined => { try { p.discard(); } catch (e) { return `The render is finished, but its parts folder could not be removed: ${p.dir} (${(e as Error).message}). It can be deleted by hand.`; } };
      const keep = <T>(f: () => T): T => { try { return f(); } catch (e) { return diskFull(e); } };
      const put = (p: string, d: string | Uint8Array) => keep(() => h.writeOut(p, d));
      const partsDir = join(dir, `${name}.parts`);
      // the images' paths in render.json are relative to the write root (the output folder when the server has none), so a folder copied
      // to another place (an engine restart) is still the same render
      const base = writeBase() ?? dir;
      // one render at a time in a .parts folder: a cancelled job answers before it has stopped, and a call that resumes (or starts) at once
      // would write the same files
      const claim = foldPath(partsDir);
      if (rendering.has(claim)) { const was = rendering.get(claim)?.(); fail('render_busy', `Another render_4d call in this server is still working in ${partsDir}${was ? ` (job ${was})` : ''}: a cancelled job answers before it has stopped.`, `Wait for it to end${was ? ` (job_status ${was})` : ''}, then call again: with resume if it kept frames, else as it was.`, { data: { parts: partsDir, ...(was ? { job_id: was } : {}) } }); }
      rendering.set(claim, h.job); // (the getter: a render that becomes a job after the soft timeout is named by the job it is then)
      claimed = claim;
      const vp9 = format === 'webm' || process.env.SCHEDULECRAFT_RECORD_WEBM === '1';
      const { handle: _h, owner_key: _k, caller: _c, async: _a, resume: _r, ...args } = a;
      const timelineHash = hashOf(timeline);
      // everything that changes a pixel or the cut into frames (not who draws it, nor how the video is cut into runs)
      const fingerprint = (): Record<string, unknown> => JSON.parse(JSON.stringify({ kind, name, format, codec: vp9 ? 'vp9' : 'avc', model: m.hash, timeline: timelineHash, layout, left: options.left, right: options.right, compare: options.compare, step: options.step, growth, overlays: options.overlays, view: options.view, from: a.from ?? null, to: a.to ?? null, fps, width: plan.width, height: plan.height, boxes: plan.boxes, quality: plan.quality }));
      if (a.resume != null) {
        const file = pathArg(a.resume, 'resume', 'write');
        // reads only: nothing is removed, cut or written until the resume is accepted (below). A render.json that is there but cannot be
        // read now (a lock, a scan) is never "nothing there": starting afresh would replace the kept frames
        const kept0 = await Parts.load(file, put, base).catch((e) => { if (e instanceof ManifestUnreadable) fail('resume_not_readable_now', `The kept render at "${String(a.resume)}" could not be read now (${e.cause.message}). Nothing was removed.`, 'Call render_4d again with the same arguments and the same resume (do not start over: that would replace the kept frames).', { data: { resume: String(a.resume) } }); throw e; });
        if (!kept0) return fail('resume_unreadable', `There is nothing to continue at "${String(a.resume)}" (no render.json of a render there; a render that finished removes its parts).`, 'Render afresh: call render_4d again without resume.');
        const mismatch = (changed: string[]) => fail('resume_mismatch', `The kept render is not this one: ${changed.join('; ')}.`, `Render afresh, or give the arguments the failed call had: ${keepWords(kept0.manifestPath)}. Nothing was removed.`, { data: { changed, resume: kept0.manifestPath, ...kept0.report() } });
        if (kept0.m.kind !== kind) mismatch([`kind was ${kept0.m.kind}, now ${kind}`]);
        if (foldPath(kept0.manifestPath) !== foldPath(join(partsDir, 'render.json'))) mismatch([`path or file_name changed (the kept render is in ${kept0.dir})`]);
        const changed = fingerprintDiff(kept0.m.fingerprint, fingerprint());
        if (changed.length) mismatch(changed);
        parts = kept0; resumed = kept0.framesDone;
      }
      if (m.index.elements.length > 200_000) compactHeap(); // the timeline's garbage goes before the browser takes its memory
      await h.tick(0, 1, `loading the model (${display().mb} MB in ${display().tiles} tiles) in Chromium`);
      const onLoad = (d: number, t: number) => h.tick(d, Math.max(1, t), `loading tile ${d} of ${t} in Chromium`);
      // the graphics card when the probe found one. A render it could not finish because of the card (its memory, its
      // driver, WebGL: isGpuFailure) goes again with the processor drawing, once, with quality and estimate worked out
      // again for the processor (it is slower: auto may now choose a draft), and the answer says so. Any other failure
      // (the machine's memory, the disk, a stuck browser) would not be mended by it and is reported (failed)
      const onRenderer = async <T>(run: (gpu: boolean) => Promise<T>): Promise<T> => {
        if (renderer?.kind !== 'gpu') return run(false);
        try { return await run(true); } catch (e) {
          if (!isGpuFailure(e)) throw e;
          noteGpuFailure(chrome, e, manifest.bytes); // the next renders in this process go straight to the processor
          gpuWhy = childTail(e.message);
          const was = plan;
          // frames already kept keep their picture (size, boxes): the processor draws the rest the same way, only slower, and the
          // estimate and the note say so. With none kept, quality and size are worked out again for the processor.
          // (parts loaded for a resume keep their picture too, whatever they hold: they are never replaced by another picture)
          const keptNow = parts && (parts.kept || !fresh);
          plan = planFor('software', { reason: gpuWhy, firstMinutes: was.minutes }, keptNow ? { quality: was.quality, boxes: was.boxes, width: was.width, height: was.height } : undefined);
          if (keptNow && parts!.framesDone) plan = { ...plan, note: `${plan.note ?? ''} The ${parts!.framesDone} frames already made keep their picture (${was.width}x${was.height}${was.boxes ? ', boxes' : ''}), so the rest is drawn the same way.`.trim() };
          fellBack = { kind: 'software', name: `SwiftShader, after the graphics card could not finish: ${gpuWhy}` };
          if (plan.boxes !== was.boxes) { pageFiles = writePage(); page = pageFiles[0]; } // a draft is boxes: the page is made again
          await h.tick(0, 1, `the graphics card could not finish the render: drawing it with the processor (${aboutMinutes(plan.minutes)})`);
          return run(false);
        }
      };
      const what = () => `the model: ${display().tiles} tiles, ${display().mb} MB, ${display().triangles.toLocaleString('en-US')} triangles`;
      // inChromium has no fixed time limit: it watches the render's ticks (tiles, frames) and the browser's own processor time (liveness.ts): a render is ended only when it shows neither
      const triedBefore = () => (fellBack ? `the graphics card (it could not finish: ${gpuWhy}), then the processor (software rendering)` : renderer?.kind === 'gpu' ? 'the graphics card' : 'the processor (software rendering)');
      const chromeOpts = (gpu: boolean) => ({ width: plan.width, height: plan.height, onLoad, what: what(), gpu, frameMs: (plan.minutes * 60_000) / Math.max(1, frames), tried: triedBefore, ...(plan.boxes ? {} : { next: 'ask for quality "draft" or boxes: true (each element drawn as its bounding box, much faster); render on a machine with a working graphics card (the client_render route); split the model (by discipline or level) or export it as NWC or IFC in smaller parts' }) });
      // test only (testHooks): the render fails once (per call) when this many frames are kept and more are still to make
      let failed1 = false;
      const testFail = (p: Parts) => { const at = testHooks.failAtFrame; if (!failed1 && at != null && at > 0 && p.framesDone >= at && p.missing().length) { failed1 = true; throw new RenderFailed(`Test: the render was made to fail after ${p.framesDone} frames (testHooks.failAtFrame).`, testHooks.failCode ?? 'test_failure'); } };
      // the parts for the plan as it is now: those kept are used when it is the same render, else (a fall back to the processor
      // drew another size, or boxes) they are not the same pictures and the render starts again
      const begin = (framesTotal: number, extra: { mime?: string; fps?: number } = {}): Parts => {
        const fp = fingerprint();
        if (parts) {
          const changed = [...fingerprintDiff(parts.m.fingerprint, fp), ...(parts.m.frames_total !== framesTotal ? [`frames_total was ${parts.m.frames_total}, now ${framesTotal}`] : []), ...(extra.mime && parts.m.mime && parts.m.mime !== extra.mime ? [`the browser now encodes ${extra.mime}, the kept runs are ${parts.m.mime}`] : [])];
          if (changed.length && !fresh) fail('resume_mismatch', `The kept render is not this one: ${changed.join('; ')}.`, `Render afresh, or give the arguments the failed call had: ${keepWords(parts.manifestPath)}. Nothing was removed.`, { data: { changed, resume: parts.manifestPath, ...parts.report() } });
          // (frames already made are never thrown away here: a fall back keeps their picture, see onRenderer; so a plan that still differs refuses)
          if (changed.length && parts.kept) fail('resume_mismatch', `The frames kept (${parts.framesDone}) were drawn for another picture than this one: ${changed.join('; ')}.`, `Nothing was removed. Render afresh, or give the arguments the kept frames were drawn with: ${keepWords(parts.manifestPath)}.`, { data: { changed, ...parts.report() } });
          if (changed.length) { parts = null; resumed = 0; }
        }
        // every check has passed: only now is a chunk that was being written when a process died cut off, and the manifest written as read
        if (parts) parts.settle();
        else {
          // a call without resume replaces the earlier parts of this name; a file in them that another program holds (a lock) is answered in words
          try { parts = Parts.create(partsDir, { kind: kind as 'images' | 'video', arguments: args, fingerprint: fp, frames_total: framesTotal, ...extra }, put, base); }
          catch (e) {
            if (!(e instanceof PartsInUse)) throw e;
            if (e.whole) fail('parts_not_replaceable_now', `The earlier parts of "${name}" at "${partsDir}" cannot be replaced right now: a file in them is locked by another program ("${e.path}": ${e.cause.message}). Nothing was lost or removed.`, `Close the program holding "${e.path}" (or wait for it to let go), then call render_4d again; or, ${keepWords(e.path)}.`, { data: { parts: partsDir, locked: e.path } });
            const left = partsNotRemovedAnswer(name, partsDir, e);
            return fail('parts_not_replaceable_now', left.message, left.hint, { data: left.data });
          }
          fresh = true;
        }
        return parts;
      };
      if (kind === 'images') {
        // (a timeline with no dates spans 30 days from 0, as the viewer plays it: spanNotes says so)
        const from = parseP6Date(a.from ? String(a.from) : timeline.start ?? '') ?? 0, to = parseP6Date(a.to ? String(a.to) : timeline.finish ?? '') ?? from + 30 * 1440;
        const dates: string[] = []; for (let d = from; d <= to && dates.length < FRAME_CAP; d += options.step! * 1440) dates.push(formatP6Date(d));
        const fileOf = (i: number) => join(dir, `${name}-${String(i).padStart(4, '0')}-${dates[i].slice(0, 10)}.png`);
        // (a kept frame counts only under the name this render gives it, in this folder: the manifest's paths are relative to the write root)
        if (parts) { const bad = parts.m.images.filter((i) => foldPath(i.file) !== foldPath(parts!.relOf(fileOf(i.index)))); if (bad.length) { parts.dropImages(bad, 'is not at the place this render writes it'); resumed = parts.framesDone; } } // (compared as paths: a case-only difference on Windows is the same place)
        const run = (gpu: boolean) => {
          const p = begin(dates.length);
          // each frame is written to its final place the moment it is made, then the manifest says so
          return inChromium(chrome, page, (ev, alive) => renderPngs(ev, dates, h.tick, alive, { skip: new Set(p.m.images.map((i) => i.index)), each: (i, png) => { put(fileOf(i), png); keep(() => p.addImage(i, fileOf(i))); testFail(p); } }), chromeOpts(gpu));
        };
        if (!parts || parts.missing().length) await onRenderer(run);
        parts!.settle();
        const left = tidy(parts!);
        return { kind, rendered: true, ...how(), ...(left ? { note: left } : {}), ...(framesNote ? { frames_note: framesNote } : {}), ...spanNotes(), display: display(), written: dates.map((_, i) => fileOf(i)), ...(resumed ? { resumed_frames: resumed } : {}), ...(parts!.redrawn.length ? { redrawn: parts!.redrawn, redrawn_note: 'Kept parts that did not check out were drawn again.' } : {}) };
      }
      // the video, in runs: the page encodes a run of frames (P6C4D_API.encode with first and count) as a stream, and each whole chunk of it
      // (cut where the encoder has a key frame) is appended to the run's file as it arrives, with render.json saying how much is whole;
      // then the runs are joined without encoding again. The encoder in use is the one this call draws with: the first run it encodes
      // sets the decoder configuration every run must have (with nothing to draw, the newest kept run's). Runs that differ are marked
      // stale (listed, not counted) and drawn again in the same pass; a stale run leaves render.json only when runs in use cover its frames.
      // The frames no run holds (in use or stale) are drawn first: a stale run the encoder in use drew (it flipped back) is then used
      // again where no run in use holds its frames (reconcile), so only what no usable run holds is drawn.
      const req = { from: a.from, to: a.to, step: options.step, fps, width: plan.width, height: plan.height, ...(vp9 ? { codec: 'vp9' } : {}) };
      let fixedRef: string | null = null;
      if (parts && !parts.missing().length && parts.m.segments.length) { fixedRef = parts.newestConfig(); parts.reconcile(fixedRef); } // (in memory: nothing is written before the resume is accepted)
      const makeRuns = (gpu: boolean) => inChromium(chrome, page, async (ev, alive) => {
        const vp: VideoPlan = await planVideo(ev, req);
        const p = begin(vp.frames, { mime: vp.mime, fps });
        let ref = fixedRef; fixedRef = null; // (a fall back to the processor is a new encoder: its first run sets the reference again)
        for (let next = p.missing(true)[0] ?? p.missing()[0]; next; next = p.missing(true)[0] ?? p.missing()[0]) {
          const [first, count] = next, before = p.framesDone;
          alive.step(`drawing frames ${first + 1} to ${first + count} of ${vp.frames} in the page`, { expectMs: chromeOpts(gpu).frameMs });
          const run = p.startRun(first, vp.mime, fps);
          const r = await renderRun(ev, { ...req, first, count }, async (chunk) => {
            await run.add(chunk).catch(diskFull);
            if (ref == null && run.config) { ref = run.config; p.reconcile(ref, [first, count]); p.save(); }
            testFail(p);
          }, (d) => h.tick(before + d, vp.frames, `frame ${before + d} of ${vp.frames}`), alive);
          if (r.frames !== count || r.mime !== vp.mime || run.frames !== count) throw new RenderFailed(`The page made ${r.frames} frames of ${r.mime} (${run.frames} of them written whole) for a run of ${count} frames of ${vp.mime}.`);
          p.retire();
          await h.tick(p.framesDone, vp.frames, `frame ${p.framesDone} of ${vp.frames}`);
        }
        if (ref != null && p.odd(ref).length) fail('render_failed', `The browser\u2019s encoder drew runs with another decoder configuration than the first run of this call (${p.odd(ref).map((x) => x.file).join(', ')}), so they cannot be joined into one video.`, 'The encoder is not giving one configuration; render on another machine or with SCHEDULECRAFT_RENDER_GPU=off.', { data: { reason: 'decoder_config_differs' } });
      }, chromeOpts(gpu));
      if (!parts || parts.missing().length) await onRenderer(makeRuns);
      parts!.retire(); parts!.settle();
      const p = parts!, total = p.m.frames_total, segs = p.sortedSegments();
      // the join (no encoding): every run's packets into one file, checked before anything is removed
      const unjoined = (why: string, reason: string) => fail('render_failed', `The video\u2019s ${segs.length} run${segs.length === 1 ? '' : 's'} were made but could not be joined into the video: ${why}.`, `The runs are kept: ${keepWords(p.manifestPath)} (nothing is drawn again), or join them with another tool.`, { data: { reason, ...p.report() } });
      if (testHooks.joinDelayMs) await new Promise((r) => setTimeout(r, testHooks.joinDelayMs!)); // test only: a moment to cancel in
      await h.tick(total, total, `joining ${segs.length} run${segs.length === 1 ? '' : 's'} into one video`);
      // (joined under a temporary name until it is complete and checked: a mirror of the outputs skips it, so a half-joined video is never offered)
      let mime = p.m.mime!, joined = join(p.dir, `joined.${mime.includes('mp4') ? 'mp4' : 'webm'}.schedulecraft-tmp`);
      try { await joinSegments(segs.map((x) => ({ file: join(p.dir, x.file), first: x.first, bytes: x.bytes })), joined, { mime, fps }); } catch (e) { return unjoined((e as Error).message, 'join_failed'); }
      testHooks.onJoined?.(joined);
      const bad = await verifyVideo(joined, { frames: total, fps, segments: segs.length });
      if (bad) return unjoined(bad, 'join_unverified');
      let note: string | undefined;
      // MP4 everywhere: a browser without an H.264 encoder (Chromium for Testing) records WebM, which ffmpeg turns into MP4 (the whole, after the join)
      if (format === 'mp4' && !mime.includes('mp4')) {
        if (ffmpegPath()) await h.tick(1, 1, 'converting the WebM to MP4'); // without ffmpeg there is nothing to convert with
        const mp4 = await webmToMp4(readFileSync(joined), undefined, { frames: total }).catch((e) => { note = `The WebM could not be converted: ${(e as Error).message}`; return null; });
        if (mp4) {
          const out = join(p.dir, 'joined.mp4.schedulecraft-tmp');
          put(out, mp4);
          const why = await verifyVideo(out, { frames: total, fps, segments: 1 });
          if (why) note = `The WebM was converted to MP4 but the MP4 is not right (${why}), so the video is the WebM.`; else { joined = out; mime = 'video/mp4'; }
        } else note ??= ffmpegPath() ? undefined : 'This Chromium has no H.264 encoder and the server has no ffmpeg (SCHEDULECRAFT_FFMPEG), so the video is WebM. Set SCHEDULECRAFT_FFMPEG for MP4.';
      }
      const file = join(dir, `${name}.${mime.includes('mp4') ? 'mp4' : 'webm'}`);
      moveInto(joined, file);
      const left = tidy(p);
      if (left) note = note ? `${note} ${left}` : left;
      return { kind, rendered: true, ...how(), written: [file], frames: total, ...(framesNote ? { frames_note: framesNote } : {}), ...spanNotes(), mime, fps, size: [plan.width, plan.height], segments: segs.length, ...(resumed ? { resumed_frames: resumed, drawn_frames: total - resumed } : {}), ...(p.redrawn.length ? { redrawn: p.redrawn, redrawn_note: 'Kept parts that did not check out were drawn again.' } : {}), ...(p.reused.length ? { reused: p.reused } : {}), display: display(), ...(note ? { note } : {}) };
      } catch (e) { return failed(e); } finally { if (claimed) rendering.delete(claimed); if (chrome) rmSync(pageDir, { recursive: true, force: true }); }
    }
    case 'export_glb': {
      const file = pathArg(a.path, 'path', 'write');
      if (!/\.glb$/i.test(file)) fail('bad_input', `path ${JSON.stringify(a.path)} does not end .glb.`, 'Give the .glb file to write, e.g. "walls-level-1.glb".');
      if (a.guids != null && (!Array.isArray(a.guids) || !a.guids.length)) fail('bad_input', 'guids is a list of element GlobalIds (list_elements gives them).', 'e.g. {"guids": ["2O2Fr$t4X7Zf8NOew3FLOH"]}, or choose by storey, class, where or linked.');
      if (a.guids != null && (a.storey != null || a.class != null || a.where != null || a.linked != null)) fail('bad_input', 'Choose the elements by guids or by the filters (storey, class, where, linked), not both.', 'Give guids alone, or the filters alone.');
      const m = await modelWithTiles(s.db, projId, h.tick);
      const els = m.index.elements;
      let chosen: number[];
      if (a.guids != null) {
        const at = new Map(els.map((e, o) => [e.guid, o]));
        const guids = [...new Set(a.guids.map(String))] as string[], missing = guids.filter((g) => !at.has(g));
        if (missing.length) fail('bad_input', `${plural(missing.length, 'GlobalId')} ${missing.length === 1 ? 'is' : 'are'} not in the model: ${namesText(missing, 'not_in_model')}.`, 'Give GlobalIds of this model (list_elements gives them).', { data: { not_in_model: missing } });
        chosen = guids.map((g) => at.get(g)!);
      } else {
        const keep = elementFilter(s.db, projId, a);
        chosen = els.flatMap((e, o) => (keep(e) ? [o] : []));
        if (!chosen.length) fail('bad_input', 'No element of the model matches the filters given.', 'Check them with list_elements (same filters), then save again.');
      }
      const manifest = manifestOf(m.tiles!);
      const groupOf = new Int32Array(manifest.elements).fill(-1);
      chosen.forEach((o, k) => { groupOf[o] = k; });
      await h.tick(0, 1, `reading the geometry of ${plural(chosen.length, 'element')} from the model\u2019s tiles`);
      const b = manifest.bbox, centre = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
      // the geometry (every instance placed) is counted against the memory budget before it is read, and refused past what a GLB holds
      let release = () => {};
      let meshes;
      try {
        meshes = groupMeshes(m.tiles!, manifest, groupOf, chosen.map((o) => els[o].guid), centre, { before: (bytes) => { if (bytes > GLB_MAX_BYTES) throw new GlbTooLarge(bytes); release = reserveMemory(bytes, `The geometry of ${plural(chosen.length, 'element')}`, 'Choose fewer elements (guids, or narrower filters: storey, class, where).'); } });
      } catch (e) { release(); if (e instanceof GlbTooLarge) fail('bad_input', `The ${plural(chosen.length, 'element')} chosen hold ${e.message}.`, 'Choose fewer elements (guids, or narrower filters: storey, class, where) and write them as several GLBs.', { data: { bytes: e.bytes } }); throw e; }
      const empty = meshes.filter((x) => !x.idx.length).map((x) => x.name);
      if (empty.length === meshes.length) fail('no_geometry', `None of the ${plural(chosen.length, 'element')} chosen has geometry in the model, so there is nothing to write.`, 'Choose elements with geometry (the model\u2019s display tiles hold them: open_model with geometry).', { data: { no_geometry: empty } });
      try { h.writeOutWith(file, (put) => { for (const piece of glbPieces(meshes, centre)) put(piece); }); } finally { release(); }
      const triangles = meshes.reduce((n, x) => n + x.idx.length / 3, 0);
      return { written: [file], elements: meshes.length - empty.length, triangles, up: 'y', units: 'metres', translation: centre.map((v) => Math.round(v * 1e4) / 1e4), ...(empty.length ? { note: `${plural(empty.length, 'element')} chosen ${empty.length === 1 ? 'has' : 'have'} no geometry in the model and ${empty.length === 1 ? 'is' : 'are'} not in the file: ${namesText(empty, 'no_geometry')}.` } : {}) };
    }
    case 'relink_model': {
      const old = (await modelOf(s.db, projId, true, { geometry: true }))!;
      const path = pathArg(a.path);
      let m: Model;
      try { m = await readModel(path, { lengthUnit: unitArg(a.length_unit) }); } catch (e) { if (['memory_budget', 'model_too_large', 'model_unreadable'].includes((e as { code?: string }).code ?? '')) throw e; return fail('model_unreadable', `Cannot read the model: ${(e as Error).message}`, unreadableHint(path)); }
      await h.tick(1, 2, 'model parsed');
      const linkedGuids = new Set(rows(s.db, T4D.link).filter((r) => r.proj_id === projId).map((r) => r.guid));
      const plan = relinkPlan(old.index, m.index, linkedGuids, numArg(a.tolerance_m, 'tolerance_m', { min: 0 }));
      const diff = diffIndexes(old.index, m.index);
      // the unit each revision is read in: a revision read in another unit than the attached model matches nothing by shape
      const report = { model: basename(path), length_unit: lengthUnitWords(m), attached_length_unit: lengthUnitWords(old), linked_elements: linkedGuids.size, kept: plan.kept, matched: plan.matched.length, by_name_and_storey: plan.matched.filter((x) => x.how === 'name+storey').length, by_shape: plan.matched.filter((x) => x.how === 'shape').length, lost: plan.lost.length, lost_elements: plan.lost, matched_examples: plan.matched, model_diff: diff.summary };
      if (a.dry_run === true) return { ...report, dry_run: true };
      h.apply(`Relink to ${basename(path)}`, (d) => {
        const T = t4d(d, T4D.link);
        T.rows = T.rows.flatMap((r) => { if (r.proj_id !== projId) return [r]; const to = plan.mapping.get(r.guid); return to ? [{ ...r, guid: to }] : []; });
        for (const tbl of [T4D.status]) { const X = t4d(d, tbl); X.rows = X.rows.flatMap((r) => { if (r.proj_id !== projId) return [r]; const to = plan.mapping.get(r.guid); return to ? [{ ...r, guid: to }] : []; }); }
        attachModel(d, projId, m.index, m.hash);
      });
      return { ...report, dry_run: false };
    }
    case 'import_4d': {
      const path = pathArg(a.path);
      // the file is read whole, with its text and what is read from it: counted in the budget while it is held (C16);
      // past the longest string a JavaScript engine holds (about 512 MB) an IFC or CSV cannot be read as text at all
      let statError: unknown;
      const size = (() => { try { return statSync(path).size; } catch (e) { statError = e; return -1; } })();
      if (size < 0) return fail('file_unreadable', `Cannot read ${path}.`, 'Check the path.', { data: readCause(statError) });
      // AGREED LIMIT (owner, 2026-11-28): about 512 MB (0x1fffffe8 characters) — an IFC or CSV read as 4D text; larger is refused, naming it — why: item 26 rule 4
      // (classified in item 76) — necessary because it is the longest string V8 holds.
      if (size > 0x1fffffe8 && !/\.(nwf|nwd|sp|xlsx)$/i.test(path)) return fail('too_large', `${basename(path)} is ${Math.round(size / 1048576)} MB: more text than one string can hold (about 512 MB), so it cannot be read as a 4D file.`, 'Export the 4D data on its own (the links or the TimeLiner list, without the model geometry), or split it.');
      const releaseRead = reserveMemory(size * 4 + 8 * 1048576, `Reading ${basename(path)} (${Math.round(size / 1048576)} MB) for import_file {kind: 4d}`, 'export the 4D data on its own (without the model geometry), or split it', s.handle);
      let imp: Imported4d;
      try {
      try { closeSync(openSync(path, 'r')); } catch (e) { return fail('file_unreadable', `Cannot read ${path}.`, 'Check the path.', { data: readCause(e) }); }
      try { imp = await readImport4dWatched(path); } catch (e) { if (e instanceof StuckError) return fail('bad_input', `Cannot read ${basename(path)} as 4D: ${e.message}`, e.stuck.alternatives, { data: { reason: 'stuck', stuck: e.stuck } }); return fail('bad_input', `Cannot read ${basename(path)} as 4D: ${(e as Error).message}`, 'Give an IFC 4D, search-set XML, TimeLiner CSV/xlsx, Navisworks .nwf/.nwd or SYNCHRO .sp file.'); }
      const tasksOnly = imp.source === 'timeliner_csv' || imp.source === 'nwf' || imp.source === 'nwd';
      const m = await modelOf(s.db, projId, !tasksOnly);
      const plan = planImport4d(s.db, projId, imp, m?.index ?? null, { createActivities: a.create_activities === true });
      const summary = { source: imp.source, tasks: imp.tasks.length, matched_activities: plan.matched.size, activities_with_links: new Set(plan.proposals.map((p) => p.activity)).size, unmatched_tasks: plan.unmatchedTasks, proposed_links: plan.proposals.reduce((n, p) => n + p.guids.length, 0), ...(plan.elementsNotInModel ? { elements_not_in_model: plan.elementsNotInModel } : {}), ...(plan.sets.length ? { sets: plan.sets.map((x) => ({ name: x.name, elements: x.guids.length })) } : {}), ...(tasksOnly ? { attached_sets: plan.attachedSets } : {}), notes: plan.notes, ...(plan.paths?.length ? { paths: plan.paths, ...(m && imp.links.some((l) => (l.guids ?? []).some((g) => m.byGuid.has(g))) ? unitNote(m) : {}) } : {}) };
      // a dry run is also the review of the other tool's schedule: its tasks as that tool holds them
      const setSize = new Map(plan.sets.map((x) => [x.name, x.guids.length]));
      const taskList = imp.tasks.map((t) => ({ name: t.name, ...(t.id !== t.name ? { id: t.id } : {}), start: t.start ?? null, finish: t.finish ?? null, ...(t.actualStart || t.actualFinish ? { actual_start: t.actualStart ?? null, actual_finish: t.actualFinish ?? null } : {}), ...(t.type ? { type: t.type } : {}), ...(t.attached ? { attached: t.attached, elements: setSize.get(t.attached) ?? null } : {}) }));
      if (a.link === false) return { ...summary, linked: false, task_list: taskList, ...(plan.toCreate.length ? { would_create: plan.toCreate.map((t) => t.name) } : {}) };
      // an activity the edit refuses (a bad name, a clash) refuses the whole import
      const applied = h.apply(`Import 4D ${basename(path)}`, (d) => { try { return applyImport4d(d, projId, plan, m?.index ?? null, { source: basename(path), hoursPerDay: s.hpd, calendarDays: true }); } catch (e) { return fail('bad_input', `Not imported: ${(e as Error).message}`, 'Fix the task in the other tool, or import with create_activities: false.'); } });
      return { ...summary, linked: true, ...applied };
      } finally { releaseRead(); }
    }
  }
  return undefined;
}

/** <file>.4d.json beside a saved XER/XML: the 4D model, links, rules and sets of each project, by Project ID. */
export function save4dSidecar(db: Db, path: string, projIds: string[], write: (p: string, data: string) => void): string | null {
  const projects: Record<string, unknown> = {};
  for (const id of projIds) { const code = rows(db, 'PROJECT').find((p) => p.proj_id === id)?.proj_short_name; if (code && (modelRow(db, id) || links(db, id).length)) projects[code] = export4dState(db, id); }
  if (!Object.keys(projects).length) return null;
  const p = `${path}.4d.json`;
  write(p, JSON.stringify({ format: 'schedulecraft-4d', version: 1, projects }, null, 1));
  return p;
}
/** The 4D model and links saved beside a schedule (<file>.4d.json): how many were read, or (a damaged file) why none were — the open says so. */
export function load4dSidecar(db: Db, path: string): number | { damaged: string } {
  const p = `${path}.4d.json`;
  if (!existsSync(p)) return 0;
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as { projects?: Record<string, { tables?: Record<string, Row[]> }> };
    let n = 0;
    for (const [code, state] of Object.entries(j.projects ?? {})) { const proj = rows(db, 'PROJECT').find((x) => x.proj_short_name === code && !x._baseline_of); if (proj) n += import4dState(db, proj.proj_id, state); }
    return n;
  } catch (e) { return { damaged: `${basename(p)} could not be read (${(e as Error).message}), so this schedule opened without its 4D model and links; the file is left as it is.` }; }
}
