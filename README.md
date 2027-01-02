# ScheduleCraft

A local desktop clone of Primavera P6 Professional, built to test XER / P6 XML files written by a scheduling agent.
It imports, validates, schedules (CPM), progresses, levels and exports schedules the way P6 does, and tells you exactly why P6 would accept or reject a file.

Not affiliated with Oracle. No Oracle code or assets are used.

## Run

```bash
npm install
```

```bash
npm start
```

`npm start` builds `dist/` and opens the app. Projects are stored in a local database file (`%APPDATA%/schedulecraft/schedulecraft-db.json`) and persist between sessions, like P6's database.

**As a normal Windows program:** `npm run package` creates `release/ScheduleCraft/ScheduleCraft.exe` (no installer needed) and a shortcut `release/ScheduleCraft.lnk` with the app icon. Copy the shortcut to your Desktop or Start menu. The packaged app and `npm start` share the same database.

Automation flags: `npm start -- --import "path\file.xer"` opens the Import wizard on that file; `--user-data <dir>` uses a separate database.

## Using it like P6

- **File > Import** (XER or P6 XML): format, type, file, projects (Create New / Replace / Update Existing, target EPS), dictionary options (Keep / Update / Insert New). The file is validated first; a P6-fatal file is refused like P6 does, and **Tools > Import Log** lists every finding with table, row, field and what real P6 would do.
- **Projects** window (EPS tree) → double-click to open; right-click to open several projects together.
- **Activities** window: WBS-banded table + Gantt (actual blue, remaining green, critical red, baseline yellow, data date line, relationship lines, driving links solid and non-driving dotted by relationship free float; drag from one bar to another to link FS). Bottom tabs (Predecessors/Successors show Driving and Relationship Free Float from the saved dates): General, Status (Started/Finished, actual dates, remaining duration, % complete, constraints), Resources, Relationships, Predecessors, Successors, Codes, Notebook, Expenses, Summary. Edit cells inline (double-click / F2), Insert adds an activity, Delete deletes. Edit > Link Activities links the selected activities finish-to-start in the order you selected them; Edit > Fill Down (Ctrl+E) copies the current column of the top selected activity to the rest; Edit > Find Next (F3) repeats the last Find. View > Columns also offers each activity code type and activity UDF of the database (Activity Codes: / User Defined Fields:) and the remaining early/late dates, suspend/resume, external dates, float path and leveling priority. View > Filters > New... builds a user filter (Parameter / Is / Value rows, all or any must match; any column including codes and UDFs), saved in the database with the layouts. View > Show on Bottom > Trace Logic (also on the bar chart's right-click menu) draws the selected activity's predecessors and successors up to 10 levels deep as boxes (driving links solid, non-driving dashed, critical red; optionally driving links only); click a box to trace from it.
- **Tools > Schedule (F9)**: data date + Options (Retained Logic / Progress Override / Actual Dates, float type, lag calendar, open-ended critical, ignore external links, expected finish, critical = float or longest path). **Tools > Schedule Log** shows the P6-style log (open ends, out-of-sequence, constraint violations, negative float, loops).
- **Tools > Update Progress**: moves the data date, auto-statuses activities from planned dates, recomputes remaining durations and resource actuals, then reschedules.
- **Tools > Level Resources**: serial leveler (priority by early start / float / priority, within float, overallocation %).
- **Tools > Check Schedule Report**: P6 Professional's 14 checks with P6's populations and default targets; click an activity to go to it. **Schedule Options > Advanced**: multiple float paths (total or free float, end activity, number of paths) fill Float Path and Float Path Order on F9 as P6 does. **View > Show on Bottom > Activity Usage Profile / Spreadsheet**: planned value, earned value, actual and remaining curves per week or month.
- **Tools > Extensions** (beyond P6, usable without the AI agent): DCMA 14-point (own implementation; PAM 200.1 and other profiles, critical path test, CPLI, BEI), Schedule lint (with fixes you can apply), Crashing (least-cost, Kelley-Walker cut sets), What-ifs (many scenarios compared on copies), Schedule reasoner (the White Hat IQ trained optimiser, run locally: a leveling order and crash modes, checked against P6 leveling), Windows analysis (AACE MIP 3.3 / 3.4 half-step) and Time impact analysis (AACE 52R-06), LOB (Line of Balance beside the CPM plan: the flowline edited by hand, takt grid, Vico and Tactplan exchange), and 4D (an IFC model linked to the activities: the build by date against any baseline, picking elements to link them to the selected activity, rules, element status, Navisworks / SYNCHRO / IFC4 packages and imports, and videos rendered on this computer's GPU; View > Show on Bottom > 4D View follows the selected activity).
- **Project > Project Details**: General, Notebook (project notebook topics: WBSMEMO on the project's root WBS), Dates, Defaults, Settings, Codes (project codes, PROJPCAT).
- **Project > Maintain Baselines**: save/assign/restore/delete baselines; baseline bars and BL columns/variance.
- **Enterprise**: EPS, Resources (rates, max units, calendars, roles), Roles, OBS, Activity Codes, UDFs, Calendars (work week + holidays/exceptions, base calendar inheritance), Cost Accounts, Currencies.
- **Resource Assignments** window with usage profile/spreadsheet; **Reports** (schedule by WBS, critical, lookahead, baseline variance, resource assignments, cost & earned value by WBS, cost by account) → print, PDF, CSV.
- **Activity Details** also has **Steps** (weighted steps; with Project Details > Calculations "Activity percent complete based on activity steps" they set a physical-% activity's % complete), **Feedback**, **WPs & Docs** (work products and documents with reference number and file/link) and **Risks** (links to the risk register). **Project Details** has **Calculations** (P6's activity and resource-assignment calculation settings) and **UDFs** tabs; the Resources window has a **Codes** tab.
- **Admin > Financial Periods** (list, add, Batch Create monthly / weekly) and **Tools > Store Period Performance**: each open project's actuals for the period (labor / nonlabor units and cost, material and expense cost, earned and planned value) stored per activity and assignment (TASKFIN, TRSRCFIN), the value to date less the other periods; storing again overwrites; Actual This Period goes back to zero. Financial period calendars (P6 18.8+): several calendars of periods, a project reports on its own (Project Details > Settings). Past-period values are edited in the Financial Period Value columns (View > Columns, periods chosen in User Preferences) and as a period's Actual Units / Cost on Activity Details > Resources. Edit ops `add_financial_period_calendar` / `update_` / `delete_`, `add_financial_periods`, `update_financial_period`, `delete_financial_period`, `store_period_performance`, `set_period_actuals`. **Assign Roles** (Edit > Assign > Roles, right-click, Activity Details > Add Role): role assignments with no resource yet, priced by the role rate (op `assign_role`).
- **Tools > Global Change**: saved change definitions; "If" conditions pick activities like a filter, "Then" sets a column or changes a number (+ - x /); Apply Change shows the Global Change Report (every activity, column, old and new value) and Commit Changes applies it as one undoable step. **Enterprise > Project Codes / Resource Codes**: code types and values.
- **Cut and Paste move activities** like P6 (same Activity IDs, relationships, assignments, codes, steps and notes; new IDs only if they clash in another project). Right-click menus in the table and Gantt chart include Cut / Copy / Paste, Link, Dissolve, Fill Down, Assign Activity Codes and Renumber Activity IDs.
- **Reports** (Tools > Reports): P6's standard reports in groups (Schedule, Progress, Earned Value, Cost, Resources): schedule by WBS, critical, late, not started / in progress / completed, started or finished in the last 30 days, starting in the next 30 days, lookahead, milestones, total float, negative float, constraints, open ends, relationships (with relationship free float and driving), baseline variance, earned value by activity and by WBS, activity cost, WBS cost, cost by account, resource list, assignments by resource and by activity, resource usage by month. **Report Wizard** (subject area: activities, resource assignments, WBS, resources or relationships; columns; filter, including your own filters; group and sort; title and group) saves your reports with the project (Modify, Copy, Delete; one undoable step). **Run Report** outputs as in P6: Print Preview, Direct to Printer, HTML File, ASCII Text File (CSV), plus PDF and Excel; printed reports use Page Setup and print every row with column titles on each page.
- **Earned value** as P6 calculates it (baseline budget at completion; planned value from the baseline dates at the data date; earned value from % complete; actual cost; ETC = remaining cost; EAC, SV, CV, SPI, CPI, VAC, schedule and performance % complete) as activity columns and in the built-in **Earned Value Layout** (View > Layout > Open; also Baseline Comparison and Cost Loading layouts). New default filters: Late Activities, Constrained, Started / Finished in the Last 30 Days, Starting / Finishing in the Next 30 Days.
- **Any language in the schedule**: P6 writes XER in the Windows code page of the computer that exported it (Windows-1256 on Arabic Windows, 1251 Cyrillic, 1253 Greek, 1255 Hebrew, 1250 Central European, GBK / Big5 / Shift_JIS). ScheduleCraft recognises the code page from the text (so Arabic P6 exports read correctly) and lets you choose it in the import wizard (CLI `--encoding`, MCP `open_file` `encoding`). Exports write the code page P6 would use for the text (Windows-1252, or e.g. 1256 when there is Arabic; UTF-8 only when no single code page holds it), selectable in the export wizard (CLI `--out-encoding`, MCP `save` `encoding`). An MCP handle remembers the encoding its XER / MPX file was read in (UTF-8 with or without BOM, Windows-1256, 1252...), and `save` without `encoding` writes in it, BOM as read, so an opened file comes back the same but for what was edited (and the export date); when the text no longer fits that code page it is written as P6 would and `save` says so in `notes`. A new project, or one read from XML, chooses as above; an explicit `encoding` always wins. P6 XML, Excel and HTML are Unicode; report CSVs carry a byte-order mark for Excel. PDFs from the CLI/MCP embed a TrueType font for non-Latin text, with Arabic letters joined and right-to-left text in visual order (the CLI and MCP ship DejaVu Sans in `fonts/`, copied to `dist-cli/fonts/` by `npm run build:cli`: keep that folder beside the bundles; `--font` / `settings.font_path` / `SCHEDULECRAFT_FONT` choose another .ttf, e.g. a CJK font, and system fonts are tried last). The desktop app's own printouts use the system's fonts directly.
- **Big files**: an XER of any size up to and beyond 512 MB opens and saves (it is read and written in pieces, never as one string). A parsed file holds about 1.7x its size in memory (a 66 MB XER, 24,327 activities: 111 MB of heap after a collection; `projects_mb` counts that plus a quarter for undo and schedule work, 2.1x; a file under 4 MB is counted at the 3x estimate); opening it with P6's import checks (validation and the saved-dates comparison) peaks at about 6.8x of the file in the whole process (449 MB, Node's own ~79 MB included) and settles at 6.1x (400 MB) once the parse's garbage is collected; reading every table of it page by page (`read_table`, 955 pages) peaks at 7.0x (447-467 MB, with every page carrying its rows in `structuredContent` and again as compact JSON text, as the MCP spec asks - 187 MB on the wire for the 955 pages, 201 MB before; it was 10.7x, 702 MB, before the text was compact, a leak of every answer was closed and the leftovers collected). `MALLOC_ARENA_MAX=1` in the server's environment takes about 50 MB more off (the allocator's freed blocks). `node scripts/measure-memory.ts [file.xer ...]` prints heap and peak memory per stage.
- **Printing and PDF** (File > Page Setup / Print Preview / Print / Save as PDF): the Activities window prints the whole layout, every row on as many pages as needed, like P6. Page Setup chooses the paper (Letter to A1), orientation, margins and text size; what to print (columns and Gantt chart side by side with an adjustable split, columns only, or Gantt chart only); which columns (any column, in any order, independent of the screen layout); relationship lines, baseline bars, legend, grid lines and the timescale range; header and footer bands (left / center / right) with variables such as [Project Name], [Data Date] and [Page] of [Pages]. Column titles and the timescale repeat on every page. Other windows print what is on screen.
- **Excel** (File > Export to Excel / Import from Excel): P6-style workbook with TASK (activities), TASKPRED (relationships), RSRC (resources) and TASKRSRC (assignments) sheets, field names in row 1 and titles in row 2, durations in days and real Excel dates. Edit it and import it back: new and changed activities, relationships, resources and assignments, "Y" in Delete This Row deletes (a relationship row whose type was edited replaces that relationship; only a new row adds one, so a pair the file holds as SS + FF stays so); the import lists what will change, asks first and is one undoable step. Calculated columns (status, dates, float) are ignored like P6 ignores them.
- **Microsoft Project**: File > Import / Export also read and write MSPDI XML and MPX; .mpp goes through your installed Microsoft Project (it converts to/from XML in the background). The MCP server reads .mpp without Microsoft Project, through MPXJ (LGPL, unmodified) and a small Java runtime shipped in `mpxj/` beside it.
- **Asta Powerproject** (item 61): File > Import > Asta Powerproject - (PP), and the MCP server's `open_file` / `import_file`, read a .pp without Asta, through the same MPXJ (a .pp of Powerproject 13 on is a SQLite database: the sqlite-jdbc jar beside MPXJ), as the Microsoft Project XML MPXJ makes of it: Asta's report date is the data date, its unique task IDs the Activity IDs, its actual and remaining durations the progress (% complete is the duration % complete, as Asta's own export to Primavera gives; Asta's own % complete and the project's title are not read). Asta keeps a baseline in a .ppb file of its own beside the project, so a .pp carries none. ScheduleCraft does not write .pp: send the project back to Asta as P6 XML (Asta imports it with its baselines) or Microsoft Project XML; `save` to a .pp path is refused, saying so.
  An MSPDI file opened and saved back keeps everything ScheduleCraft did not edit, element for element (`core/msp/keep.ts`):
  notes, baselines, fixed costs, deadlines, contours, custom fields and their definitions, outline codes, leaf WBS
  codes, initials, timephased data, the project summary task, blank rows, unassigned assignments, resource calendars,
  views and anything else the file carries, with every task, resource, assignment and calendar UID. An element whose
  inputs were edited is written by ScheduleCraft (and work figures Microsoft Project derives from it, such as an
  assignment's timephased data, are left for Project to recalculate); elements the file did not have are added only when
  they carry a change; ScheduleCraft's own custom fields (P6 Activity ID...) are not written into a file that did not have
  them. P6 custom fields (UDFs) of activities and resources are carried both ways (`core/msp/custom-fields.ts`): each is
  written into a free Microsoft Project custom field of its kind (Text, Number, Cost, Start, Finish, Date) under its P6
  name, a file's aliased custom fields open as P6 custom fields, and the fields that do not fit the format's slots (or
  have no Microsoft Project counterpart: project, WBS, assignment, expense, role) are named in the save's notes. A task's links are kept one by one: an edit rewrites
  only the link it changed (type and lag, in that link's own
  lag format, a percentage staying a percentage); links ScheduleCraft does not import (from summary tasks, other projects)
  stay. An edited calendar keeps its UID, GUID, base calendar, work weeks and exceptions: only the week days whose hours
  changed and the exceptions on changed days are written anew (an exception covering a changed day goes on for its
  other days under its own name, as day ranges). A resource whose calendar changed keeps its own resource calendar,
  which then derives from the new one. Rows are renumbered (ID) below an added or moved task, as Microsoft Project
  does (IDs are row numbers; UIDs never change). A moved leaf keeps its WBS code when the file has a WBS code mask;
  without one Project's WBS code is the outline number, so it follows the new place and `save` says so in `notes`.
  `schedule` leaves Microsoft Project's dates alone while nothing that drives them changed (`kept_msp_dates`), and
  otherwise lists the dates it replaced (`msp_dates_changed`). On a file Microsoft Project scheduled, F9 follows
  Project's rule for started tasks (the remaining work goes on right after the work done, unless the file moves
  remaining work after the status date), so an untouched chain lands where Project put it; a started task whose
  progress was set since (actual dates, remaining duration or % complete, by an edit, Update Progress or a timesheet)
  goes on from the data date as in P6, since the work done the file gave no longer holds; finished tasks keep
  Project's dates. A file ScheduleCraft wrote from P6 names the P6 build whose rules made its dates (`P6 Schedule Rules`
  custom field definition, e.g. 6.x milestones one minute into a period) and F9 applies them again. Not kept: whitespace between elements and comments
  outside elements; a recurring exception one of whose days was edited (its other days stay, as day ranges).
- **Timesheets** window (periods, entry, submit/approve/reject) and **Tools > Apply Actuals**; **Risks** window (register, probability/impact matrix, Monte Carlo schedule risk analysis); **Enterprise > Project Portfolios**.
- **Resource curves**: an assignment's curve (Resources tab, Curve column) shapes how its units are spread in usage profiles and spreadsheets.
- **AI assistant** (optional, off by default): Edit > AI Assistant Settings: provider (Anthropic, OpenAI, OpenRouter, LM Studio, Ollama or any OpenAI-compatible server), URL, model, API key, plus optional extra request parameters as JSON (temperature, top_p, max_tokens, ...). The key is encrypted with Windows' protection and kept by the app's background process (never in the project database). When enabled, a softly glowing strip stays on the right edge; clicking it (or Ctrl+Shift+A) opens the chat beside it and the window makes room, so nothing is covered. The panel opens by itself the first time; after that only with "Open on startup" ticked in its header. The message box grows with the text up to 10 lines and then scrolls; the send button is the arrow inside it (Enter also sends); the assistant reads the open project through lookups (summary, activity search, activity details, WBS, critical path, schedule health, resources), so it works on very large programmes, and activity IDs in its answers jump to the activity. It also teaches: ask how to do something and it gives the steps with this app's real menu paths and explains the P6 idea behind them. With "Let the assistant operate the app" on (the default), ask it to do the task and you watch it happen: a labelled cursor moves to each control, menus open on screen with the item highlighted, fields are typed in, and edits use the same operations as the headless CLI. Every change is one undoable step (Ctrl+Z) and deletions ask first. It can also plan from scratch: in an empty app ask for, say, "a schedule for a five-story office building" and it creates the project, the WBS, activities with durations and logic and a calendar, schedules it, checks it, and lists its assumptions (a real run built 95 activities and 137 relationships in about 4 minutes). Before planning it looks through the other projects in the database (project_summary with projects, and any lookup can read a project by ID) to learn how similar work was structured; if one is close, it may copy it (copy_project) and adapt it instead of starting fresh. Copying is its choice, never required, and the past project is never changed. Deletions inside a project the assistant itself created skip the confirmation; anywhere else they still ask. Project data goes to the provider you choose; use a local server to keep it on your computer.
- **What the assistant can do** (with "Let the assistant operate the app" on), each step visible on screen, with the engine's tool names (item 29.5): `ui` works the screen as you do — `menu` opens a menu command visibly, `click` moves a cursor to a button, tab, label or list row (`row` names the row where several share a name), `type` types into a dialog's field by its label, `select` selects an activity, `screen` (the default) reads the window and the open dialog (its fields with their values, buttons and lists), and every answer gives the screen after it; Undo and Redo are Edit > Undo / Redo, and printing is File > Page Setup (every setting), then Print Preview / Print / Save as PDF for you to press. `edit` changes the project with the operations below (one undoable step; a report of its own is the operation `create_report`, sent alone, which plays the Report Wizard step by step); `report` lists the reports, and `run` shows one and reads its rows or, with `output`, opens Run Report with that output chosen; `save` writes the open project into the chat's working folder for the agent's engine tools. It can also read any project in the database (`project_summary {all_projects: true}`; every lookup takes a project ID), plan a new schedule or copy and adapt a past one, export or import Excel. An argument a call gave and the tool did not use is said in its answer. Lookups, in the engine's vocabulary: `project_summary` (with the projects, WBS and dictionaries), `get_activity` (with its trace), `activity_table` (with the engine's filters, `critical: true` the critical path), `usage` at the data date (earned value, the resources' assignments). The panel is the White Hat IQ Scheduler Agent running inside the app: its conversations, memory and context are the agent's own (the `Agent` folder of the app's data folder); with the agent off or not installed the panel says so and why.
- **File > Export**: XER (choose P6 version 5.0 … 24.12) or P6 XML. After writing, ScheduleCraft re-reads the file and validates it.

## Headless P6 for your agent: CLI and MCP server

The same engine as the desktop app, with no window: an agent can create, open, edit, schedule, review and save real
XER files the way a scheduler does in P6. Two front doors, one engine:

- **CLI** (`cli/schedulecraft.ts`): one command per call; each call reads and writes files. Simplest when the agent can run shell commands.
- **MCP server** (`mcp/server.ts`): projects stay **open in memory** between calls (a 70 MB XER is read once), every change can be **undone**, and nothing touches disk until `save`. Best for long editing sessions on big programmes, or agents that cannot run commands.

Both read XER, P6 XML, Microsoft Project XML and MPX (detected from the content; for P6 XML the XER field-list checks are skipped) and write P6 XML when the output path ends in `.xml`, else XER.

Both run on Node 24 directly. For older Node (18+), or to copy into a sandbox without the repository, build single-file bundles:

```bash
node scripts/build-cli.mjs
```

That writes `dist-cli/schedulecraft.cjs` and `dist-cli/schedulecraft-mcp.cjs` (under 1 MB each, no dependencies), plus `dist-cli/models/` and `dist-cli/ort/` (the schedule reasoner's model and its 14 MB WebAssembly runtime with its licences, for the desktop app's optimiser; copy them along, or the tool says the model is missing, and `server_status` shows `reasoner.loaded`). The release smoke runs every analysis tool on a bundle folder: `node scripts/release-smoke.mjs dist-cli`.

### CLI

```bash
node cli/schedulecraft.ts new --id TWR-A --name "Tower A" --start 2026-03-01 --out tower.xer
```

```bash
node cli/schedulecraft.ts edit tower.xer --ops ops.json --schedule --out tower.xer
```

```bash
node cli/schedulecraft.ts query tower.xer find --critical --starts-before 2026-06-30 --json
```

```bash
node cli/schedulecraft.ts review tower.xer --json
```

| Command | What it does | Exit code |
|---|---|---|
| `new --id --name --start --out [--version]` | Empty project: WBS root, default calendar, P6 schedule options | 0 |
| `edit <xer> --ops <file.json \| -> --out <xer> [--schedule] [--data-date] [--hours-per-day 8] [--json]` | Applies operations as **one transaction**; `--schedule` runs F9 after | 0 ok, 65 an operation failed (nothing written) |
| `query <xer> projects \| summary \| find \| activity <ID> \| wbs [code] \| critical \| resources [ID] [--json]` | Read-only lookups (`find` filters: `--text --status --critical --not-critical --wbs --resource --starts-after --starts-before --finishes-after --finishes-before --code [TYPE=]value --max-float --min-float --milestones --sort --limit`; `activity` includes activity codes and UDFs) | 0, 66 not found |
| `review <xer> [--json]` | Planning-reviewer checks (DCMA-style thresholds) graded pass / warn / fail | 0 pass, 1 warnings, 3 failures |
| `validate <xer> [--json]` | What real P6 would do on import, plus saved dates P6 would change on F9 | 0 imports, 1 P6 would fail or drop data, 2 P6 rejects |
| `print <xer> --out s.pdf\|s.html [--settings json] [--paper A3] [--portrait] [--content both\|table\|gantt] [--columns a,b] [--links]` | The Activities printout as a PDF (built in, no browser needed) or HTML; same pages as the app. Settings as in Page Setup (paper, landscape, margins, font_pt, content, table_share, columns, show_links, show_baseline, show_legend, show_grid, range/from/to, header/footer {show,left,center,right}) |
| `reports <xer> [--json]` | The reports available (standard reports by group) |
| `report <xer> <id\|name> [--out r.pdf\|r.html\|r.csv\|r.xlsx] [--definition json] [--weeks N] [--settings json]` | Run a report; without --out it prints the rows. --definition runs a Report Wizard definition (name, subject, columns, filter, group_by, sort_by, sort_desc) |
| `export-excel <xer> --out s.xlsx [--project ID] [--sheets TASK,PROJCOST,...] [--columns JSON] [--describe]` | P6-style spreadsheet (TASK, TASKPRED, PROJCOST, RSRC, TASKRSRC, Oracle's XLSX data map); `--columns '{"TASK":["task_code","actv_code_*","user_field_*"]}'` picks each sheet's columns (P6's Modify Template), `--describe` lists every column |
| `import-excel <xer> <s.xlsx> --out out.xer [--project ID] [--schedule] [--dry-run] [--json]` | Update the project from the spreadsheet as P6's spreadsheet import: a row P6 would refuse is skipped and listed, the rest applied (exit 65 if a row was refused) |
| `compare <old> <new> [--json]` | Schedule comparison like P6's Claim Digger: projects, WBS (by code path), activities (by Activity ID) and relationships (pred -> succ type) added, deleted or changed, so revisions whose internal ids were renumbered compare cleanly | 0 same, 1 differences, 2 a file P6 rejects |
| `schedule`, `progress`, `level`, `export`, `diff` | F9, Update Progress, Level Resources, write XER/XML, table-level differences by internal id | |

**Operations** (`edit --ops`, and the MCP `edit` tool) are a JSON array. Activities are addressed by Activity ID, WBS by
code (or `A.B` path), resources by resource ID, calendars by name, projects by project ID (only needed when the file has
several). An activity read from Microsoft Project XML or MPX keeps its task UID (`source_uid` in lookups; not written to
XER or P6 XML, and kept when saved back to Microsoft Project) and can be named `uid:<UID>` wherever an activity is.
A WBS element can be named `wbs_id:<id>` (the `wbs_id` that `add_wbs` returns and `project_summary {wbs}` shows) wherever a WBS is;
`project` can then be left out. Durations, remaining durations and lags are in days of the activity's own calendar (its
hours per day; lags: the relationship-lag calendar, by default the predecessor's), else `--hours-per-day` (default 8);
`*_hours` fields take hours. Dates are `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`.

Every day value the CLI and the MCP server give back uses the same rule (P6's "use assigned calendar to specify the
number of work hours for each time period"), so 5 days on a 10-hour calendar reads back as 5: per activity's calendar
are `orig_days`, `rem_days`, `total_float_days`, `free_float_days` (`get_activity` and its `trace`,
`activity_table`), the long-duration and high-float thresholds of `check_schedule {standard: lint}` and the CLI's `review`, the
duration and float columns of reports, `print` / `save {format: pdf}` and `save {format: xlsx}` / `import_file {kind: spreadsheet}`, and `compare`'s
`original_duration`, `remaining_duration` and `total_float`; on the relationship-lag calendar are `lag_days`,
`rel_free_float_days`, links' `free_float_days`, and the lag / relationship free float columns. `project_summary`
says so in `days_are`; `hours_per_day_used_for_days` is the hours per day used where a calendar has none, and still
the one for units per day and `monte_carlo`'s `impact_days`. Hours fields are unchanged. On an 8-hour calendar
nothing changes. The desktop app keeps P6's default (the setting off): its activity table, the assistant's edits and
its lookups all count every day at the hours per day of Edit > User Preferences.

| op | Fields |
|---|---|
| `add_project` | `id, name, start, must_finish_by?, calendar?` |
| `copy_project` | `from, id, name?, start?, keep_progress?`: copies WBS, activities, logic, assignments, codes, UDFs and notebooks with new internal IDs; by default progress is cleared and `start` moves every planned date by the same amount |
| `set_project` | `project?, name?, data_date?, planned_start?, must_finish_by?, calendar?, new_id?` (a new Project ID; the root WBS code follows)`, new_proj_id?` (a new internal project number; every reference follows) |
| `set_schedule_options` | `project?`, then any of `logic` (retained, override, actual), `lag_calendar` (predecessor, successor, 24h, project), `float_type` (start, finish, smallest), `critical` (total_float, longest_path), `critical_float_hours` / `critical_float_days`, `open_ended_critical`, `use_expected_finish`, `ignore_external`, `ss_lag_from_actual_start`: P6's Schedule Options, written to SCHEDOPTIONS / PROJECT and used by every later schedule |
| `add_calendar` | `name, work_week?: {sat: [["07:00","12:00"],["13:00","16:00"]], ...}, holidays?: [dates], work_exceptions?: {date: periods}` |
| `add_holidays` | `calendar, dates` |
| `add_wbs` | `code, name?, parent?` (returns `wbs_id`; a sibling with the same code is refused, as in P6) |
| `delete_wbs` | `code, keep_logic?` (default true): removes the WBS element, its children and their activities, linking the predecessors of the removed work to its successors so the chain stays closed (e.g. removing floors from a copied project) |
| `add_activity` | `id?, name, wbs?, duration_days?, type?, calendar?, constraint?: {type, date}, secondary_constraint?, priority?, start?` |
| `update_activity` | `id, new_id?, name?, wbs?, duration_days?, remaining_days?, type?, calendar?, constraint?, start?, finish?, actual_start?, actual_finish?, percent_complete?, expected_finish?, priority?, primary_resource?` (an assigned resource; `""` clears it) |
| `delete_activity`, `dissolve_activity` | `id` (dissolve links its predecessors to its successors, like P6) |
| `set_predecessors` | `activity, links: [{pred, type?, lag_days?}]`: every predecessor of the activity replaced in one step (`[]` removes them) |
| `add_relationship`, `update_relationship`, `delete_relationship` | `pred, succ, type?: FS\|SS\|FF\|SF, lag_days?` (update: `new_type?`). P6 keeps one relationship per pair and type (an SS and an FF between the same two activities, as real P6 files hold them); Microsoft Project one per pair (a project read from an MSPDI / MPX file, also one imported before v0.1.14, known by its task UIDs; the same rule in the desktop app's own relationship commands). One already there is skipped and listed in the result's `notes`. A relationship that closes a loop refuses the edit (checked once per edit, naming the first that closed one) |
| `add_resource` | `id, name?, type?: labor\|nonlabor\|material, units_per_day?, max_units_per_day? \| max_units_per_hour?, price_per_unit?, calendar?` |
| `assign_resource`, `unassign_resource` | `activity, resource, units_per_day?, units?, curve?`, `allow_duplicate?` (assign a resource already on the activity again, as P6 allows) |
| `add_resource_curve`, `update_resource_curve` | `name, new_name` to rename; `name, values` (21 percentages totalling 100: the start, then each 5% of the assignment's time, like P6 Resource Curves) |
| `update_assignment` | `activity, resource, units?, units_per_day?, remaining_units?, curve?` (resource curve name, `""` = linear) |
| `update_resource`, `delete_resource` | `id, new_id?, name?, max_units_per_day? \| max_units_per_hour?` (the cap on every rate row, which leveling reads); `id, clear_references?`: delete is refused while an assignment or an activity's primary resource points at it, unless `clear_references: true` removes those assignments and clears the primary resources; its rates, codes, roles and UDF values go with it |
| `regenerate_guids`, `clear_authors` | `project?, dictionaries?` (default true: the shared resources, calendars, codes... too): fresh GUIDs for the project, its baselines and their objects (template GUIDs cleared) and a new internal project number (`new_proj_id?`, `keep_proj_id?`); the user fields P6 writes (`create_user`, `update_user`, `add_by_name`, user ids) cleared, and the header's user and database set to P6's defaults |
| `update_code_type`, `update_code_value`, `delete_code_value` | `name, new_name, subject?, project?`; `type, code, new_code?, name?, subject?, project?` (`project` picks a project code type when several share the name); delete removes the value, its children and their assignments (TASKACTV, PROJPCAT, RSRCRCAT) |
| `update_wbs` | `code, new_code?, name?, parent?` (move; `""` = top level) |
| `add_code_type`, `add_code_value`, `assign_code` | activity, project or resource codes (`subject`): `name, scope?, max_length?` (default 20, at most 60; a longer value is refused, never cut)`, values?: [{code, name?, parent?}]`; `type, code, name?, parent?`; `type, value` (`""` removes) on an `activity`, `project` or `resource` |
| `add_udf`, `set_udf`, `update_udf`, `clear_udfs` | `name, subject?: activity\|wbs\|project\|resource\|assignment, data_type?: text\|number\|integer\|cost\|start_date\|finish_date`; `udf, value` on an `activity`, `wbs`, `project` or `resource`; `udf, new_name, subject?`; `project?, subject?, udf?`: every UDF value of the project's activities, WBS, assignments and the project in one step (shared resource values only with `subject: resource`) |
| `set_notebook` | `text, topic?` (default Notes; a topic of that name is reused, else added once; text `""` removes that topic's memo, answering `removed: true` or `false` when there was none, and the topic itself always stays) and `activity` (+`project?`), or `project` alone: the project's notebook, as P6 keeps it (a WBSMEMO on the project's root WBS node, under a topic available for projects and WBS; written to XER and P6 XML `ProjectNote`, shown by `project_summary` as `notebook`). Refused on a Microsoft Project XML / MPX handle (`unsupported_for_format`): Project has no notebook topics, and ScheduleCraft writes no notebooks to its files |
| `set_notebook` (more targets), `clear_notebooks` | `wbs` (+`project?`): that WBS element's notebook; `topic: "*"` with `text: ""`: every notebook of the activity, WBS element or project whatever its topic (one whose topic the file no longer lists too; `removed` says how many); `in_baseline: true` with `project` naming a baseline: the baseline's. `clear_notebooks`: `project?, baselines?` (default true): every activity, WBS and project notebook of the project and its baselines in one step (P6 writes the EPS notebooks of an XER as WBS / project notebooks: these go too); without `project`, of every project and baseline in the file |
| `add_cost_account`, `update_cost_account`, `add_expense`, `update_expense`, `delete_expense`, `delete_expenses` | `id, name?, parent?`; `id, new_id?, name?`; `activity, name, account?, budgeted_cost?, actual_cost?, remaining_cost?, units?, price_per_unit?, vendor?, po_number?, description?`; `delete_expenses`: `project?` or `activity` (+`project?`), every expense of either in one step |
| `add_step`, `update_step`, `delete_step` | `activity, name, new_name?, weight?, percent_complete?, completed?, description?` (physical % from weighted steps, like P6) |
| `set_estimates` | `activity, min_days?, most_likely_days?, max_days?, distribution?: triangle\|betapert\|uniform\|none` or `clear: true` (for `monte_carlo`) |
| `save_baseline`, `assign_baseline`, `delete_baseline`, `restore_baseline` | `name?, assign_as?`; `baseline, as?: project\|bl1\|bl2\|bl3` (the project baseline P6 stores, and the primary/secondary/tertiary user baselines) |
| `update_baseline` | `baseline, new_name?, name?`: renames a baseline (its Project ID and root WBS code; `name`: its project name, the root WBS name). Its own activities, WBS elements, project code types and notebooks are renamed with `update_activity` / `update_wbs` / `update_code_type` / `update_code_value` / `set_notebook` and `in_baseline: true`, `project` = the baseline (renames only: any other field is refused) |
| `build_baseline` | `project?, name?, assign_as?` (default `project`), `activities: [{activity, start?, finish?, duration_days?, cost?}]`: a baseline copy whose listed activities carry the given baseline values. XER keeps baselines the way P6 does: a PROJECT row whose `orig_proj_id` names its project, and the project's `sum_base_proj_id` |
| `add_eps`/`update_eps`/`delete_eps`, `add_obs`/…, `add_role`/… | `id` (OBS: `name`), `name?, parent?, new_id?` (OBS: `new_name?`, `description?`, `""` clears it); `set_project eps` files a project under an EPS node |
| `update_pobs` | `pobs_id` or `name`, `new_name?`, `description?`, `manager?` (`""` clears either): a performing organisation (POBS: `pobs_name`, `pobs_descr`, `pobs_manager`), which `update_obs` does not reach; the root row can be renamed, never loses its place. `project_summary {dictionaries: {only: "pobs"}}` lists the rows; `clear_descriptions` blanks every `pobs_descr` |
| `replace_text` | `pairs: [{find, replace}], case_insensitive?` (default false): one pass over every text field of every table (all projects, baselines and dictionaries: names, short names and IDs, descriptions, notes and HTML notebooks - the text between the tags only - UDF text, steps, expenses, issues, e-mail addresses, authors) and the header's user, user name and database. Never an internal ID or reference, GUID, date, number, flag or P6 code. A term matches whole words, whatever its length ("Mall" is not in "Small", "Park" not in "Parking", "TGS" not in "SETTINGS"); `anywhere: true` matches inside words too; Chinese, Japanese and Thai terms always anywhere. HTML memos are matched on their decoded text (`&amp;`, `&nbsp;`, `&#1575;`: never inside an entity). Kept XML leaves (`_xml_*`) are renamed only when their tag is a name, description or note. Arabic and Hebrew short terms are also found with the prefixes those scripts attach (Arabic و/ف, ب/ك/ل, ال, لل: والأمل, بالأمل, للأمل; Hebrew ו ה ב ל מ ש כ), the prefix staying and each such match listed in the answer (`prefixed_matches`: the word and the field - a prefix letter can belong to another word, as Hebrew שרון for רון); a term given with the article (الأمل, הבית) is matched without it too. Arabic spellings are one for matching, whatever `case_insensitive` says: the alef forms (أ إ آ ٱ = ا), ة = ه, ى = ي, Persian ک ی = ك ي; tatweel and vowel marks are ignored (أحمد = احمد = أَحْمَد, مكتبة = مكتبه); the text around a match keeps its own letters. `case_insensitive` is Unicode case folding. The longest of overlapping terms wins; replacements are not searched again; refused (nothing changed) when two IDs would become the same. Answers per pair the count and `where` (`table.field: n`) |
| `update_calendar` | `name, new_name?, work_week?, holidays?, work_exceptions?, remove_exceptions?` |

#### Anonymising a copy (recipe)

What the platform's anonymised export runs, as one `edit` on a copy of the customer's file (one undoable change), then
`save`. `tests/edit-rename-delete.test.ts` runs it on three real files and searches the saved XER for every original
name, notebook text and GUID.

1. Baselines, before the project is renamed (they are found by their own names): keep them renamed,
   `update_baseline {baseline, new_name: "P1 - B1", name: "Baseline 1"}`, or drop them, `delete_baseline {baseline}`.
2. `set_project {project, new_id, name, new_proj_id}` for each project.
3. `update_wbs {project, code: "wbs_id:<id>", new_code, name}` for each WBS element, `update_activity {project, id,
   new_id, name}` for each activity.
4. A kept baseline's contents, with `in_baseline: true` and `project` = its new name: `update_wbs`, `update_activity`
   (give each baseline activity the new Activity ID of the live activity it matches, so P6 still compares them), and
   its own project code types and values (`update_code_type`, `update_code_value`). A baseline's names are otherwise
   left as they were: renaming the project does not rename its baselines.
5. `update_resource`, `update_code_type` / `update_code_value` (children first), `update_calendar`, `update_obs`,
   `update_pobs` (every performing-organisation row: name, description, manager; files such as JWM carry names there; `clear_descriptions {}` blanks every description, `pobs_descr` too),
   `update_role`, `update_cost_account`, `update_udf` and `clear_udfs` where UDF labels or values name the customer.
6. `clear_notebooks {}`: every activity, WBS and project notebook of every project and baseline, whatever the topic
   (the EPS notebooks P6 writes into an XER are project notebooks; Tower-A's "EPS: Group / Middle East / Buildings").
7. `regenerate_guids {project}` and `clear_authors {project}` for each project (baselines' GUIDs too).
8. `replace_text {pairs: [{find: "TGS", replace: "Client"}, {find: "Construction Co", replace: "Builder"}]}`: the customer's names wherever they still stand, in every text field and notebook of every project, baseline and dictionary, and in the header (one pass; its answer says how many were replaced and where, so what is left can be searched for).

Activity types: `task`, `resource_dependent`, `start_milestone`, `finish_milestone`, `level_of_effort`, `wbs_summary`.
Constraints: `start_on`, `start_on_or_after`, `start_on_or_before`, `finish_on`, `finish_on_or_before`,
`finish_on_or_after`, `mandatory_start`, `mandatory_finish`, `alap`, `none`. Edits behave like P6: a typed start sets a
Start On or After constraint, a typed finish changes the duration, a new duration moves the activity's own finish at
once, and relationships that would make a loop are refused.

### MCP server

One agent: a stdio server.

```json
{ "mcpServers": { "schedulecraft": { "command": "node", "args": ["/path/to/dist-cli/schedulecraft-mcp.cjs"] } } }
```

Many agents on one machine: one shared **Streamable HTTP** server (MCP 2025-06-18), bound to 127.0.0.1, with a bearer
token and one storage root (every path is taken inside it; `..` and symlinks out of it are refused):

```
node --max-old-space-size=4096 dist-cli/schedulecraft-mcp.cjs --http --root /data/projects --port 8765 --token $SCHEDULECRAFT_TOKEN
```

Instead of `--root`, `--automation-read-root DIR` and `--automation-write-root DIR` (the craft forks' flags) fence reads
(read or write root) and writes (write root) apart; relative paths start in the write root (reads: the read root when the
file is there); a save makes missing folders inside the write root. Every file is written atomically (a temporary file
in the same folder, flushed, renamed over the target). On stdin EOF, SIGTERM or SIGINT every project with unsaved
changes is saved as `<name>.recovered-<YYYYMMDD-HHMMSS>.xer` in the write root (else the root, else the project's folder),
each file named on stderr.

Endpoint `POST http://127.0.0.1:8765/mcp` (`GET /health` for liveness). Limits come from the environment:
`SCHEDULECRAFT_MAX_HANDLES` (8), `SCHEDULECRAFT_MEM_BUDGET_MB` (a quarter of the machine's memory, its container's limit when it has one, in 256 MB steps, at least 768), `SCHEDULECRAFT_IDLE_MINUTES` (30), `SCHEDULECRAFT_MEM_FACTOR` (3: memory reserved per byte of file before it is read, with room for the reader's peak; once a file of 4 MB or more is read, `projects_mb` is what it really holds, about 2x). Give Node a heap above the budget.
Everything a call holds counts in the budget before it starts (`mcp/workset.ts`, measured): reading a file (its peak:
about 6x an XER (read a chunk at a time), 6.5x a P6 XML and 12.5x an MSPDI (each read element by element)), and each heavy tool's working set beside its project (`schedule`,
`monte_carlo` (plus 12 bytes per activity per iteration), `check_schedule` (every standard), `float_paths`,
`level_resources`, `save` (every format), `report`, the update files of `compare`, and the desktop app's crash and windows
analyses, ...). Idle projects are moved out to make room; a call that still cannot fit is refused before
it starts (`memory_budget`), naming what it needs, what is free, what holds the rest, and what would fit (for Monte
Carlo: how many iterations); it asks to retry only when other calls are running. There is no size limit: these are the
only checks. XER, P6 XML and MSPDI are written to the file as they are made. An answer longer than 131,072
characters (the White Hat IQ platform's own rule) is cut by structure (lists to their first items with a count of the
rest, long text clipped) and written whole to `<tool>-result-<stamp>.json` in the write root (else the system temp
folder); `result_truncated` names the file. A list in an answer gives its first 25, `<list>_total` and `<list>_note`
(the file that holds every item). The reading tools (`read_table`, `activity_table` with or without its filters, `usage {of: resources,
period: none}`, `project_summary`'s `wbs` and `all_projects`) return what is asked: every row, or a part with
`offset` / `limit` (`next_offset` while more remain). A page longer than the rule holds the rows that fit and says so
(`page_cut`); its `next_offset` continues right after them, so paging on reads every row once.

**Sharing without dead stops**

- `open_file` / `new_project` return an unguessable `handle` (for any call) and an `owner_key`. In HTTP mode `save`,
  `close` and `undo` with `any_caller: true` need the owner key. A file P6 would reject is refused (`p6_would_reject`,
  with `fatal` findings); `lenient: true` opens it anyway when a project could be read from it, and repairs what it
  safely can: a misspelled key column whose values are unique ids is renamed (e.g. `taskpred_id` -> `task_pred_id`),
  empty, missing or repeated ids that nothing points at get fresh ones. `diagnostics.repaired` lists each repair,
  the notes say what was left and what to do about it, and `still_rejected` says whether a save would still be refused.
  `save {repair: true, path}` then writes a repaired copy P6 imports, to a new path (never the file opened), field by
  field and never by guessing: impossible or unreadable durations from the activity's own other fields (remaining
  duration, planned span), else P6's 5-day default; only actual dates P6 refuses are cleared (unreadable, before 1753,
  a finish before its start), while actuals P6 imports (after the data date, a finish without a start) stay as
  recorded and are listed in `invalid_dates`; codes and flags take P6's defaults; a project with no root WBS node
  (a baseline written without its WBS) gets one, coded as the project, and WBS elements whose parent is missing go
  under it; a row is removed only when it cannot
  be identified, with what pointed at it. Every change is listed (`changes`: table, row, key, field, old, new, reason)
  and `check` says whether the copy, opened again, would still be rejected. CCA R03 (30 MB, 16,000 activities):
  lenient open 3 s, repair save 7 s (repair, write, re-open check), re-open 3 s, F9 2 s.
- Answers of tools that can change a project carry `unsaved_changes`. `close` is refused (`unsaved_changes`) while there
  are any, unless `discard: true`.
- Calls on one handle run one at a time, in order; a call that waits too long gets `busy` with `retry_after`.
- Pass `caller` (the bridge stamps it; the HTTP session is the fallback): `undo` and `redo` take back only your own
  changes, and are refused (`undo_conflict`) only when someone else's later change touched the same items.
- At the handle or memory limit the least recently used project is written to a recovery file in
  `<root or the temp folder>/.schedulecraft-recovery/<pid>-<token>/` (unsaved work included) and comes back by itself on its
  next call, with a `_notice`. Idle projects go the same way after 30 minutes. Nothing is discarded; `server_status`
  shows where it is.
- Handles survive a restart and a crash: each project in memory is also written to that folder 2 s after its last
  change (`SCHEDULECRAFT_CHECKPOINT_MS`) and at exit. The folder holds an owner lock (pid, start token, the process's start
  time: Linux `/proc`, Windows the process's CreationDate through CIM or `wmic`, with a timeout; unknown, the pid alone
  decides). A server starting adopts every folder whose owner is gone (no such process, or that pid started at another
  time), and the shared `index.json` of servers before v0.1.15, by moving it into `adopted/` (one server wins when two
  start at once); their handles come back under their old owner keys. A folder whose owner is alive is never touched.
  Unsaved work is also saved as `<name>.recovered-<time>.xer` at exit.
- Retention: a closed project's file goes to `closed/`; once its project was saved with no unsaved changes after it
  (the saved file exists and is at least as new), it is removed `SCHEDULECRAFT_RECOVERY_KEEP_DAYS` (7) days after the close.
  Anything with unsaved work, or whose saved file is missing, is kept for ever. An adopted folder goes once every
  project in it has been restored. `server_status` gives `recovery`: the folder, its size (`bytes`,
  `bytes_all_servers`) and `kept_unsaved`, every item kept because it holds unsaved work or its saved file is missing.
- Every error is `{error: {code, reason, next_step, retry_after_ms?}}` with `isError` (also `message`, `hint`,
  `retry_after` in seconds, for one release): `next_step` says what to do next; a failed or cancelled job is an error too. Long work (a big
  `open_file`, `monte_carlo`) can run with `async: true` and `job_status`; any call still running after 25 s turns into
  a job by itself. Oversized results come back as a preview with a note on how to ask for less.
- One `edit` may carry tens of thousands of operations: time and memory grow with their number, not its square (a plan
  rebuilding `129 trial.xer`, 48,355 operations with 21,646 `assign_code` and 19,399 `assign_resource`, applies in about
  15 s at 165 MB peak RSS, undo journal included). Lookups by Activity ID, WBS path and relationship pair are indexed for
  the edit and loops are checked once at its end, so a build of `JWM` (3,560 WBS, 11,426 activities, 32,407
  relationships, 3,393 assignments; 50,808 operations) applies in about 2 s.
- One `edit` operation works on every activity a filter picks, as P6's filter, select all, then Global Change / Assign
  / Delete: `select` (project, ids, WBS branch, activity code value, UDF value, resource, any TASK `where`, `exclude`,
  `order_by`) in place of `id` / `activity` on update_activity, delete / dissolve / move_activity, assign_code,
  set_udf, set_notebook, set_estimates, set_predecessors, assign / unassign_resource, update_assignment, the expense and
  step operations; `link_activities` (P6's Link Activities: each picked activity to the next) and
  `renumber_activities` (P6's Renumber Activity IDs: prefix, start, increment, refused on a duplicate ID). On 5,000
  activities each of link, code, UDF, resource, update, renumber and delete takes under 0.2 s, one undo.
- MCP `notifications/cancelled` (or `cancel_job` for a job) stops `open_file`, `save` and `schedule` between their
  phases and `monte_carlo` at once, with error `cancelled`: nothing is kept, no file is written, the memory is freed.

**Breaking changes for MCP clients (2026-10-20)**, made to protect unsaved work:

- `close` refuses with `unsaved_changes` while a project has unsaved changes; pass `discard: true` to close anyway.
- `job_status` for a failed or cancelled job is an error (`isError`), not a successful answer with a failed status.
- `save` with `format: mspdi` or `mpx` on a file holding several projects is refused (`bad_input`) unless `project`
  names one; it no longer writes the first project silently.

Tools (31, one a job; `tools/list` gives each one's arguments; an argument a call does not take, or a field an edit operation does not
use, refuses the call in words naming it and what is taken, nothing run): `open_file`, `new_project` (`must_finish_by?`), `server_status`
(memory, limits, jobs, and every open handle with its file and its projects), `job_status`, `cancel_job`, `edit` (every
operation; the LOB plan's `lob_create`, `lob_edit` and `lob_apply_takt`, the 4D `link_elements`, `link_by_rules`, `set_element_status`
and `set_4d_keys`, and `create_report` are operations sent alone, each its own change), `schedule` (`data_date`, with `project` for one project only; `options`
overrides the schedule options for that run; `break_loops: true` leaves out the links that close loops and returns them in
`broken_links`; `loops` lists each loop's activities either way; `log: true` returns the P6 schedule log; `update_progress: true`
is P6's Update Progress), `activity_table` (every activity's computed dates, floats, critical and driving flags and
working-day offsets from the data date, as `columns` + `rows`, paged by `offset` / `limit` with no cap; `names: true` adds the
name and WBS path; a file from Microsoft Project adds `source_uid`; the filters `text`, `status`, `critical` (on the longest path
or critical), `wbs`, `resource`, `starts_after` / `starts_before` / `finishes_after` / `finishes_before`, `max_total_float_days` /
`min_total_float_days`, `milestones_only`, `activity_code` and `sort` give the table of the activities they find; `of:
assignments` or `codes` gives every resource or activity code assignment instead), `read_table` (any table the file holds,
raw; without `table`, the list of tables with their columns and row counts), `import_file` (`kind`: `schedule` (the default) is
P6's Import into the open file: `new`, `replace`, `update` = Update Existing Project with per-data-type update / keep / skip /
remove_missing, `add_into`; dictionaries keep / update / insert / skip; `spreadsheet` is P6's spreadsheet import: activities
incl. status, % complete type, secondary constraint, codes and UDFs; relationships incl. between projects; expenses;
resources added and updated; assignments added and updated incl. costs, actuals, dates, durations, role, account, curve,
assignment codes, UDFs; dictionary entries the file lacks are skipped with a warning; a refused row is skipped and listed in
`refused` {sheet, row, op, message}, the rest one undo step; `progress` is a subcontractor's update onto this project's
activities in one call, from a `path` or `other_handle`: matched by Activity ID, name, an activity code or UDF, or pairs;
several of theirs onto one package activity; actual dates, %, remaining, expected finish, suspend / resume, units,
assignments, expenses and steps; `lob` and `4d` below; `dry_run` for each), `level_resources` (`within_float`,
`over_allocation_pct`, `priority_by` early_start / total_float / priority, `resources`, `activity_priority` [IDs placed
first], `dry_run: true` = the leveled dates `moved` and per-resource `peaks` with nothing committed), `monte_carlo`
(P10-P90, histogram, milestone percentiles, criticality, sensitivity, risk events from the register or inline `events`
[{name, probability, delay_days, activities?}] where no activities means a project-level delay, `sampler` ratio_normal {mean,
std, min_ratio, max_ratio} (default 1.12, 0.28, clipped to [0.3, 4]) or ratio_empirical {ratios, weight, normal?} (with
probability weight a ratio bootstrapped from ratios when there are at least 10, else the normal: the platform's blended
slippage sampler, draw for draw), `re_anchor` (three-point means rescaled to the remaining durations), `deadline` (its
probability), `level: true` (Primavera Risk Analysis's "Resource level after each iteration": each iteration and the deterministic run levelled with the project's own settings, forward and backward as P6 with "Preserve scheduled early and late dates" cleared, so the float and criticality are the levelled ones; with no `iterations`, 2,000 up to 1,000 activities, 1,000 to 5,000, 500 to 10,000, 300 above; levelled runs at most the CPU count less one at a time), `finish_bands` (each P-value's 95% band), `working_days` from the data date with sigma marks; seeded, the project is not changed; progress in job_status
and as notifications/progress for a progressToken, stopped by notifications/cancelled), `evaluate` (a what-if: `overrides`
edit operations, `options`, `data_date` on a scratch state with no undo entry; finish and its delta, the critical set, became
/ no longer critical and the changed rows; `scenarios` runs many what-ifs, the base scheduled once), `optimize_schedule` (the
White Hat IQ schedule reasoner, a trained model run locally: for a schedule not yet started, the order, and the crashed modes
when crash data is given, that finish the resource-limited schedule soonest, measured against P6's own leveling; `apply: true`
makes it one undoable change), `project_summary`
(with `all_projects`: every project in the database; `wbs`: the WBS tree; `dictionaries`: baselines, codes, UDFs, accounts,
calendars, curves, EPS, OBS, roles), `get_activity` (with `trace`: its logic backwards and forwards, driving links marked),
`undo`, `redo`, `save` (`format`: XER 5.0-24.12, P6 XML, Microsoft Project XML `mspdi`, or MPX; `project` writes one project,
and is required for mspdi/mpx when the file holds several; `pdf` prints the schedule as P6 prints the Activities layout;
`xlsx` is P6's spreadsheet export, Oracle's XLSX data map: sheets TASK, TASKPRED, PROJCOST expenses, RSRC, TASKRSRC;
`sheets` and `columns` {SHEET: [fields]} are P6's Modify Template, with code columns `actv_code_<type id>_id`,
`rsrc_catg_<id>_id`, `asgnmnt_catg_<id>_id`, `proj_catg_<id>_id`, UDF columns `user_field_<udf id>`, wildcards `actv_code_*`
/ `user_field_*` / `*`; P6's required columns always written; `(*)` titles = calculated; `describe: true` lists every column
and writes nothing; `tactplan` and `4d` below), `report` (`action`: `list`, `run` (data, PDF or Excel); a report definition of your own is the `edit` operation
`create_report`, sent alone), `close`.
Schedule analysis: `check_schedule` (`standard`: `p6` (the default) is P6 Professional's 14 checks; `dcma14` the DCMA 14-point
assessment (profiles, baseline, status date, contract finish, critical path test, CPLI decided by the contract finish with the
baseline figure beside it, BEI); `decm`; `lint` (with fixes as edit operations; `thresholds` overrides any band, count or
ladder setting per call, and the answer names those it applied); `import` is what real P6 would do on import, plus saved dates
P6 would change on F9), `float_paths` (P6 multiple float paths, near-critical, paths between two activities), `usage` (`of`:
`activities` (the default) or `resources`; `period` `week` (the default) or `month` gives the curves (PV, EV, AC, remaining
early and late, SPI/CPI per period; Earned Schedule ES, AT, SPI(t), SV(t) in the totals; units cost, hours or duration, the
last for a schedule with no costs or resources) and the Resource Usage Profile, `none` the totals at the data date (earned
value per project and WBS; each resource's assignments)), `compare` (`view`: `changes` (the default; `mode: computed` per
activity duration delta, start / finish shift, float delta, became / no longer critical; `baseline` compares with a baseline
in the same file and renumbered activities are matched by name), `variance` (planned against as it stands: slip classes,
delay drivers and chains, responsibility), `tracking` (the changes over a run of updates)). The desktop app's own analyses
(time impact analysis, windows analysis, crashing, the embedded optimiser, the planning reviewer) are its Tools menu's and
are not offered to agents. Read-only tools carry
the `readOnlyHint` annotation. Results come back as JSON (`structuredContent` as well as text).

**4D** (an IFC model linked to the schedule; see `docs/4d-extension-plan.md` and `docs/4d-switch-over.md`): `open_model`
(IFC2X3 / IFC4, cached by content; geometry in a child process with web-ifc, which ships in `ifc/` beside the bundle;
Revit `.rvt` / `.rfa` read without Revit by rvt-rs (Apache-2.0, its WebAssembly in `ifc/rvt/` with ScheduleCraft's memory
changes in `schedulecraft.patch`, in its own process) and made into IFC4, written a piece at a time, with the GlobalIds Revit's
own IFC export writes (files up to about 450 MB: past that, an NWC or IFC export of them opens at any size); the answer's `source` says the Revit version, how the file was
read and which elements are only bounding boxes (placed and counted, no derived volume); without a `handle` the file
opens into a model-only workspace, so an agent with no schedule can read elements and quantities; Navisworks `.nwd` /
`.nwc` / `.nwf` read by ScheduleCraft's own clean-room reader (`core/bim/nwd/`): elements with their Revit category, family,
type, level, ElementId, parameters and Revit's own lengths, areas and volumes in SI, and the GlobalIds Revit's IFC export
writes, so links carry between RVT, IFC and NWD; DWG-sourced items under their layers; the geometry read as its triangles and placed, for derived volumes, the 3D view and
the 4D video (the user's 2016 project, concrete: 325 of 325 Revit volumes matched to 1%; steel sections come out about 2%
under Revit's figure); read as it is, with no IFC in between: the reader runs in a process of its own (`nwdWorker.ts`,
shipped as `ifc/nwdWorker.mjs`), a federated `.nwf`'s models one at a time, the geometry a 64 KB stream at a time
through a file on disk, and `open_model`'s `source.peak_memory_mb` says what it took; an IFC4 of the model is written,
an element at a time, only for the `save {format: 4d}` targets that deliver one; a mesh that is open (a surface, a
fitting open at its ends: holes over a thousandth of its surface) gives no derived volume, and `open_model` counts them
as `meshed_without_volume`; a SYNCHRO project `.sp` (5.1 to 6.5) read without SYNCHRO (`core/bim/synchroModel.ts`) and made
into IFC4 in the 4D reader's process: its 3D objects drawn from what SYNCHRO keeps for them (meshes, and shapes made in
SYNCHRO itself, a profile extruded), placed, in the file's own unit and facing outwards (each
resource drawn in 3D, with its own GUID as GlobalId so `import_file {kind: 4d}` of the same file links its tasks to it, and the parts
of the scene no resource draws, such as a context model), checked against the design IFC a SYNCHRO project was made from
(Schependomlaan: 3,504 of 3,504 boxes within 2 mm, the volumes within 1%); `length_unit` (mm, cm, m, in, ft): the unit the
caller says the model's lengths are in, measured from an element of known size, in place of what the file states (none, or
a wrong one), for any model: the geometry, derived volumes, length labels, 3D view and video, compare and relink, the IFC
`save {format: 4d}` delivers (stated in its copy) and a SYNCHRO project's paths follow it; it is another model in the cache, the
project's model row keeps it, and `open_model`'s `length_unit` says it was the caller's and what the file states; while a model's
unit is only assumed (its file states none the reader can read), every answer that gives sizes carries `unit_note`, telling the agent
to measure an element of known size and give `length_unit`; the TimeLiner inside an `.nwf` / `.nwd` comes in through `import_file {kind: 4d}`: tasks with planned and
actual dates and type, their selection sets and explicit selections resolved to the model's elements (an `.nwf` names
items by path in the models it lists), and `link: false` lists the tasks for review),
`list_elements` (with `guids`: those elements' properties), `quantities` (per group: totals, and for the asked `kind` the elements quantified and
unquantified; each figure with its kind, unit and source: base quantity and its set, geometry, or property set),
the `edit` operations `link_elements` (`links`: built / removed / temporary) and `link_by_rules` (property, scope and selection-set rules;
the dry run first: `list_elements {rules}`; the link status: `list_elements {links: true}`), the `edit` operation `set_4d_keys`, `save {format: 4d}` (Navisworks
search sets + TimeLiner CSV, SYNCHRO, IFC4 4D in the Bonsai style, links CSV), `import_file {kind: 4d}` (IFC 4D, Navisworks search
sets, TimeLiner CSV / xlsx, the TimeLiner inside .nwf / .nwd, SYNCHRO .sp 5.1-6.5, read without those programs: a .sp's
tasks link to its own objects when that .sp is the model, else to the design model by the "(#id)" SYNCHRO names them
with; its 3D paths, equipment moved along keyframes during a task, come back in the answer: who follows each in which
task, each keyframe's share of the task, place and rotation; not animated),
`simulate_4d` (by date; with `against`, compared with any saved baseline, with PV / EV by zone), the `edit` operation `set_element_status`,
`render_4d` (a viewer page, PNGs or an MP4 / WebM; the page renders on the GPU of whoever opens it, so a GPU-less
server needs no Chromium: the platform's client render drives its `WHIQ4D_EXPORT` hooks; a model with nothing linked has
the viewer only, the model as it is with just the view buttons — the platform's preview pane; a `path` ending in `.html`
names the page itself; `renderer: "bob"` draws the images and video on the server with Bob, no browser, unattended; `estimate: true` says what each renderer would take), `save {format: glb}` (chosen elements' geometry, one node each named by its GlobalId), `open_model {relink: true}` (links survive a
model revision that changes GlobalIds). The links travel with the schedule in `<file>.4d.json`. Optional: a Navisworks add-in
in `addins/navisworks` (source and build script; needs a Navisworks licence, untested without one).
Server settings for 4D: `SCHEDULECRAFT_CHROMIUM` (a Chromium or Chrome for `render_4d` images and video on the server; a
tool argument never names a program), `SCHEDULECRAFT_BOB` (the Bob binary `render_4d {renderer: "bob"}` draws with; the platform sets it to SceneCraft's), `SCHEDULECRAFT_FFMPEG` (turns a WebM recording into MP4; makes the Bob route's video), `SCHEDULECRAFT_MODEL_CACHE`
(the parsed-model cache, default the OS temp folder; a cached model not used for more than 24 hours is deleted, checked
at most once an hour, with no size limit: the owner's own choice, 2026-11-11, for aggressive cleaning). Models count in the memory budget, estimated before a model is read (the index, and one geometry run) and
refused in words naming what it needs and the budget. The index streams and is compact (a 2.5 million element model
in about 0.5 GB); linking, rules, keys and every `save {format: 4d}` package need only the index (the tagged IFC is streamed
from the model file), so a model too big to mesh still links and exports in full. Meshing runs chunk by chunk in its
own processes: a model bigger than `SCHEDULECRAFT_GEOM_CHUNK_MB` (300), or than the memory left beside its index, is cut
into chunks, and each chunk's meshes become display tiles on disk before the next is meshed, so meshing takes what
one chunk takes, not the model. The viewer and video draw the full geometry from those tiles (`SCHEDULECRAFT_TILE_MB`, 32
MB each; repeated meshes instanced), loaded one after another; a browser that cannot hold a model fails in words
naming its size, and `boxes: true` (bounding boxes) is drawn only when asked. The layout, what the page fetches and
signals, and the measurements: `docs/4d-tiles-contract.md`. What bounds a model is the server's memory: give the Node
process a heap to match (`--max-old-space-size`,
`SCHEDULECRAFT_MEM_BUDGET_MB`).

**LOB** (Line of Balance, location-based scheduling; see `docs/superpowers/specs/2026-10-21-lob-design.md` and
`docs/lob-switch-over.md`): an LOB plan is its own project in the same file as the CPM projects, linked to them either
way. The `edit` operation `lob_create` (a location tree of any depth from a grid, a tree or a list; tasks with quantities, consumption,
crews and a driver; or `from_cpm`: a CPM project's activities grouped by a location code and a trade code),
the `edit` operation `lob_edit` with its own operations (crews, rates, durations, quantities, production factors, split / merge at a location, manual starts,
locations, tasks, order, links of all five Vico layers with buffers, takt), `lob_view` (dates, float, critical trades,
collisions, crews waiting, the flowline as SVG; `takt: true` the balance check, fitted to the takt by the `edit` operation `lob_apply_takt`; `forecast` from actual
production, alarms by days to react), `import_file {kind: lob}` (Vico `.dpp`, Tactplan CSVs), `save {format: tactplan}` (Tactplan CSVs). Each
task holds one value (crew, rate or duration) and every edit lists every value that moved. The plan expands into
ordinary activities (`<task>-<location>`), relationships, the Location and Trade codes and LOB UDFs; F9 schedules
everything and continuity (crews never waiting) is written as start-on-or-after constraints, so real P6 schedules the
XER to the same dates. The model travels in the XER as a project notebook (checksummed) flagged by a project UDF, and in
`<file>.lob.json` beside it; LOB activities' durations and logic are edited through the LOB tools only. The user's
Vico project (2 parts × 9 floors, 14 trades) reproduces Schedule Planner's durations and dates.
`SCHEDULECRAFT_TOOLSETS` (e.g. `core,analysis,4d,lob`) lists only some tool groups.

Baselines: any number per project (P6 keeps any number; BL1-BL3 are only the ones assigned for display). Tools that
take a baseline accept any saved baseline by name. Microsoft Project XML brings Baseline and Baseline1-10 in as saved
baselines (Baseline as the project baseline, 1-3 as BL1-BL3) and writes them back.

### Other commands

```bash
node cli/schedulecraft.ts validate "Sample XERs/Tower-A.xer" --json
```

```bash
node cli/schedulecraft.ts schedule my.xer --data-date 2026-11-01 --out scheduled.xer --version 19.12
```

```bash
node cli/schedulecraft.ts progress my.xer --data-date 2026-12-01 --out progressed.xer
```

```bash
node cli/schedulecraft.ts compare Rev0.xer RevA.xer
```

Also `level` and `export --format xer|xml --version <v>`. `validate` exits 0 (P6 would import), 1 (P6 import fails or drops data), 2 (P6 rejects the file).

## How faithful is it

- **XER format**: field layouts per version are taken from 25 real P6 exports in `Sample XERs/` (v5.0–7.0, plus a modern P6 build writing "6.2" format). All 25 re-export byte-for-byte identical. Layouts for 8.x–24.x come from that modern build; tables it never contained fall back to 7.0 layouts (flagged in the Export wizard).
- **Scheduling**: rescheduling the 25 real P6 files reproduces every early/late date and total/free float P6 stored, value for value, on **20 of 25** files (including 11,426- and 5,608-activity programmes). The other 5 were edited after P6 last scheduled them, so no scheduler (P6 included) can reproduce their stored dates; the evidence for each is in [docs/stale-sample-files.md](docs/stale-sample-files.md). `tests/oracle-baseline.json` counts wrong values per file and the test fails if any file gets even one more wrong.
- **Validator** rules were calibrated so every real P6 export imports clean, while agent output is checked for things like misspelled key fields (`taskpred_id`), `%E` written mid-file, invented enum codes, missing project WBS node, malformed calendars, LF line endings, unknown ERMHDR versions.

## Develop

Install the dependencies first (after every pull that changes `package-lock.json`): the schedule reasoner's tests
and `build-cli` need `onnxruntime-web`.

```bash
npm ci
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run e2e
```

Layout: `core/` (pure TypeScript engine: XER, XML, calendars, CPM, progress, resources, leveling, costs, reports), `cli/`, `main/` (Electron), `renderer/` (React UI), `tests/`, `scripts/` (`oracle.ts`, `survey.ts`, `extract-schema.ts`, `explain.ts`, `trace.ts` for investigating scheduling differences; `audit.ts` and `reconstruct-calendar.ts` for proving a file is stale; `package.mjs`).
