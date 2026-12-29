# The agent's tools and where each earlier tool went (2026-11-29)

Since 2026-11-29 an agent connected to the MCP server is given 34 tools, one a job (33, and the HRM reasoner `optimize_schedule` again since 2026-11-30; 31 since item 64, below) (`mcp/agentTools.ts` builds them; each
runs the engine's own implementation of that job, chosen by its arguments, so its answer is that implementation's answer).
The desktop app's panels call the implementations themselves by name (`callEngineTool` in `mcp/server.ts`). The README's
Tools paragraph describes the 31.

Docs written before that date (the feature matrix, the 4D, LOB and analysis plans, the switch-over notes) name the tools as
they were then; the table below gives each earlier name's place now. "Desktop only" is kept for the desktop app's own
panels and not offered to agents; "removed" is gone from the engine (its code is in `removed/`).

The desktop app's live server (`schedulecraft_live`, the open schedule on screen, for its embedded agent) has the same vocabulary since
2026-11-30 (item 29.5): `ui_screen`, `ui_menu`, `ui_click`, `ui_type`, `select_activity` → `ui {action: screen | menu | click | type |
select}`; `edit_project` → `edit`; `export_project` → `save`; `report {action: list | create | open | run}` → `report {action: list |
run}` (`open` is `run` without `output`, the old `run` is `run` with `output`) and `edit {operations: [{op: "create_report", …}]}` (the
Report Wizard on screen); `undo` → `ui {action: menu, path: "Edit > Undo"}`; `set_print_options` → File > Page Setup through `ui`.

A merged tool runs the same code under its selector, so its answer is the same answer; its arguments keep their names unless the line says otherwise. `handle`, `caller`, `async` are on every tool and are left out.

Item 64 (2026-12-10): `edit` is the one door for every change of the project — the LOB plan's changes and the 4D links and site status are its
operations (each sent alone, its own change: `lob_create`, `lob_edit`, `lob_apply_takt`, `link_elements`, `link_by_rules`, `set_element_status`,
with `set_4d_keys` and `create_report`), offered where their toolset is (a server without the 4D toolset neither lists nor runs the 4D ones).
That leaves 31 tools. An argument a call does not take, and a field an edit operation does not use, refuse the call in words naming them and
what is taken, nothing run (they were said in a note and the call ran without them).

Item 68 (2026-12-12): what prints is taken as P6 takes it, or refused in words, nothing printed (`renderer/print/check.ts`, one check for
this server and the CLI's `print` and `report --out x.pdf`). An unknown filter printed every activity, a paper or font size outside the
lists the default, an unknown grouping or sort the default, a setting the print does not have did nothing. `save {format: "pdf"}`'s
group_by takes `wbs`, `none` or `code:<activity code type id>` (P6's Group and Sort by a code); the timescale's `from` and `to` are real
dates, both, the start first, with `range: "custom"`; a report's `settings` are its PDF page (paper, landscape, margins, font_pt, header,
footer, font_path) and are refused with another output; `font_path` and `fontPath` are both read.

| Tool | Its arguments | After |
|---|---|---|
| `compute_schedule` | start, data_date, must_finish_by, hours_per_day, calendar, calendars, activities, relationships, options, break_loops, offset, limit, names | removed: new_project + edit + schedule + activity_table |
| `list_open` | — | `server_status` its open and moved-out projects |
| `list_tables` | project | `read_table` no table: the list |
| `update_progress` | data_date | `schedule` update_progress: true |
| `transfer_progress` | path, other_handle, match, code_type, from_code_type, udf, from_udf, pairs, include, costs, add_assignments, data_date, project, from_project, dry_run | `import_file` kind: "progress" |
| `validate` | — | `check_schedule` standard: "import" |
| `review` | export, export_name, project | desktop only; for an agent its checks are check_schedule's: p6 / dcma14 / decm (out of sequence) / lint (loops) / import (saved dates) |
| `dcma_14` | export, export_name, project, profile, thresholds, baseline, status_date, target_finish, cpt_slip_days, cpt_activity, limit_days, exempt, path | `check_schedule` standard: "dcma14" |
| `lint` | export, export_name, project, profile, checks, thresholds, simulate, path | `check_schedule` standard: "lint"; profile: an agent gets the P6 checks only; the desktop keeps "platform" |
| `progress_curves` | export, export_name, project, period, units, from, to | `usage` of: "activities", period: week | month |
| `resource_histogram` | export, export_name, project, resources, period, cost, threshold | `usage` of: "resources", period: week | month |
| `evaluate_batch` | export, export_name, project, scenarios, top, resume | `evaluate` scenarios (with top, resume) |
| `crash_schedule` | export, export_name, project, target_finish, target_days, activities, default_max_pct, indirect_cost_per_day, ld_per_day, locked, max_steps, apply, field_data | desktop only; for an agent: evaluate, step by step |
| `optimize_schedule` | export, export_name, project, samples, seed, activities, apply | the agent's own tool again (2026-11-30, the owner: the HRM reasoner is a capability of its own); objective, target_finish and target_days are gone (the crash-cost objective ran crash_schedule); field_data is the desktop screens' |
| `windows_analysis` | export, export_name, project, updates, include_current, current_name, method, milestone | desktop only; for an agent: compare view tracking, import_file kind progress and schedule |
| `tia` | export, export_name, project, fragnet, data_date, milestone, baseline, keep | desktop only; for an agent: evaluate {overrides: the fragnet, data_date} |
| `schedule_index` | export, export_name, project, status_date, baseline | removed |
| `decm` | export, export_name, project, baseline, status_date, updates | `check_schedule` standard: "decm" |
| `planning_horizon` | export, export_name, project, status_date, baseline | removed: activity_table's filters |
| `change_tracking` | export, export_name, project, mode, updates | `compare` view: "tracking"; mode → periods (compare has its own mode) |
| `baseline_variance` | export, export_name, project, baseline, as_planned, responsibility_code | `compare` view: "variance" |
| `element_info` | project, guids | `list_elements` guids |
| `link_by_rules` | project, rules, dry_run | `edit` operation {op: "link_by_rules", rules} (sent alone; applies); the dry run is `list_elements` rules |
| `link_status` | project | `list_elements` links: true |
| `link_elements` | project, links, mode | `edit` operation {op: "link_elements", links, mode} (sent alone; item 64: the agent's link_elements tool went) |
| `set_element_status` | project, guids, status, date, apply_percent | `edit` operation {op: "set_element_status", …} (sent alone; item 64) |
| `set_4d_keys` | project, from | `edit` operation {op: "set_4d_keys", from} |
| `export_4d` | project, target, path, planned, baselines, key | `save` format: "4d" |
| `import_4d` | project, path, link, create_activities | `import_file` kind: "4d" |
| `compare_4d` | project, date, against, late_means, by | `simulate_4d` against |
| `relink_model` | project, path, length_unit, tolerance_m, dry_run | `open_model` relink: true |
| `synchro_cloud` | project, action, itwin_id, schedule_id | removed |
| `lob_create` | id, name, start, calendar, locations, tasks, links, takt, from_cpm, dry_run | `edit` operation {op: "lob_create", …} (sent alone; item 64) |
| `lob_edit` | project, operations | `edit` operation {op: "lob_edit", operations: […]} (sent alone; item 64: the agent's lob_edit tool went) |
| `lob_takt` | project, apply | `lob_view` takt: true; apply → `edit` operation {op: "lob_apply_takt"} (sent alone) |
| `lob_forecast` | project, window_days | `lob_view` forecast: {window_days} |
| `lob_import` | path, id | `import_file` kind: "lob" |
| `lob_export` | project, path, decimal, date | `save` format: "tactplan" |
| `find_activities` | text, status, critical, wbs, resource, starts_after, starts_before, finishes_after, finishes_before, max_total_float_days, min_total_float_days, milestones_only, activity_code, sort, limit, offset, project | `activity_table` its filters and sort; the table of the matches (names: true adds the name and WBS path; source_uid for a Microsoft Project file) |
| `list_wbs` | under, depth, limit, offset, project | `project_summary` wbs: {under, depth, limit, offset} |
| `critical_path` | limit, offset, project | `activity_table` critical: true (the longest-path flag or critical, as now), sorted by start |
| `schedule_health` | project | removed: its checks are check_schedule's p6 and dcma14 (counts by relationship type: read_table TASKPRED) |
| `list_projects` | text, offset | `project_summary` all_projects: true or {text, offset} |
| `trace_logic` | activity_id, activity_ids, predecessors, successors, driving_only, max_per_level, project | `get_activity` trace: {predecessors, successors, driving_only, max_per_level} |
| `earned_value` | project, export, export_name | `usage` of: "activities", period: "none" |
| `list_dictionaries` | only, project | `project_summary` dictionaries: {only} (or true) |
| `resource_summary` | resource, limit, offset, project | `usage` of: "resources", period: "none" (with resource: its assignments) |
| `export_pdf` | path, settings, project, filter, group_by, sort_by | `save` format: "pdf" |
| `export_excel` | path, project, sheets, columns, describe | `save` format: "xlsx" |
| `import_excel` | path, project, dry_run | `import_file` kind: "spreadsheet" |
| `list_reports` | — | `report` action: "list" |
| `run_report` | report, definition, path, settings, project, weeks, max_rows, offset | `report` action: "run" |
| `create_report` | name, subject, columns, filter, group_by, sort_by, sort_desc, title, group | `edit` operation {op: "create_report", …} (sent alone) |
