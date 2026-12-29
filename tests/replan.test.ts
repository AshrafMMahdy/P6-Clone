// Item 39: evaluate {scenarios, replan} — each scenario a delay event, run as planned and re-planned (the soft links released, the work
// ordered again within its crew). A two-zone job worked by hand: a delivery (DEL, 10 days) feeds zone A (A1→A2→A3, 5 days each); zone B
// (B1→B2→B3) cannot start before its access date (ACCESS_B, 15 days); one crew (limit 1) does zone A then zone B; A3→B1 is the soft link
// (the crew's route, a choice). The plan: A days 10-25, B 25-40. Released with no event nothing is gained (B cannot start before day 15,
// A can from day 10): the re-plan keeps the plan. DEL 20 days late: as planned the crew waits, A 30-45, B 45-60 (slip 20); re-planned the
// crew does B when its access comes (15-30) and A when the delivery comes (30-45): day 45, slip 5, 15 recovered, A3→B1 worked out of
// sequence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setRoots } from '../mcp/runtime.ts';
import { reasonerModelPath } from '../core/analysis/hrmRuntime.ts';

const root = mkdtempSync(join(tmpdir(), 'p6-replan-'));
setRoots(null, root);
process.env.SCHEDULECRAFT_COMPUTE_WORKERS = '0';

// the tools as an agent calls them (evaluate {scenarios} is evaluate_batch underneath)
const call = async (name: string, args: Record<string, unknown>) => {
  const { callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent as any };
};
const job = async (started: boolean, limit = true) => {
  const np = (await call('new_project', { currency: 'USD', id: `RP${Math.random().toString(36).slice(2, 6)}`, start: '2026-03-02' })).d;
  const h = { handle: np.handle as string, owner_key: np.owner_key as string };
  const ops: unknown[] = [{ op: 'add_resource', id: 'CREW', name: 'Crew', max_units_per_hour: limit ? 1 : 0 }, { op: 'add_activity', id: 'DEL', name: 'Delivery zone A', duration_days: 10 }, { op: 'add_activity', id: 'ACCESS_B', name: 'Access to zone B', duration_days: 15 }];
  for (const z of ['A', 'B']) for (const k of [1, 2, 3]) ops.push({ op: 'add_activity', id: `${z}${k}`, name: `Zone ${z} step ${k}`, duration_days: 5 }, { op: 'assign_resource', activity: `${z}${k}`, resource: 'CREW', units_per_day: 8 }, ...(k > 1 ? [{ op: 'add_relationship', pred: `${z}${k - 1}`, succ: `${z}${k}` }] : []));
  ops.push({ op: 'add_relationship', pred: 'DEL', succ: 'A1' }, { op: 'add_relationship', pred: 'ACCESS_B', succ: 'B1' }, { op: 'add_relationship', pred: 'A3', succ: 'B1' });
  if (started) ops.push({ op: 'update_activity', id: 'DEL', actual_start: '2026-03-02 08:00' });
  const e = await call('edit', { ...h, operations: ops });
  assert.equal(e.err, false, JSON.stringify(e.d));
  await call('schedule', { ...h, ...(started ? { data_date: '2026-03-02' } : {}) });
  return h;
};
const late = (started: boolean) => ({ name: 'delivery 20 days late', overrides: [{ op: 'update_activity', id: 'DEL', ...(started ? { remaining_days: 30 } : { duration_days: 30 }) }] });
const SOFT = { soft: [{ pred: 'A3', succ: 'B1' }] };
const digest = async (h: object) => JSON.stringify((await call('activity_table', { ...h, limit: 50 })).d.rows);

test('in progress: as planned waits, re-planned works around it by levelling; the slip, the recovery and the broken link', async () => {
  const h = await job(true);
  const before = await digest(h);
  const r = await call('evaluate', { ...h, scenarios: [{ name: 'no event', overrides: [] }, late(true)], replan: SOFT });
  assert.equal(r.err, false, JSON.stringify(r.d));
  const d = r.d;
  assert.equal(d.base.replanned_by, 'levelling');
  assert.equal(d.soft_links, 1);
  assert.equal(d.base.replanned_delta_days, 0, 'released with no event nothing is gained');
  assert.equal(d.base.replanned_sequence, 'none', 'so the re-plan keeps the plan');
  assert.deepEqual(d.base.replanned_broken, []);
  const [none, ev] = d.scenarios;
  assert.equal(none.as_planned.delta_days, 0);
  assert.deepEqual([none.replanned.sequence, none.replanned.released, none.replanned.broken, none.replanned.driving], ['none', 0, [], []]);
  assert.equal(ev.as_planned.delta_days, 20, 'the crew waits for the delivery: B ends on day 60');
  assert.equal(ev.replanned.delta_days, 5, 'the crew does zone B first: day 45');
  assert.equal(ev.replanned.event_days, 5);
  assert.equal(ev.recovered_days, 15);
  assert.equal(ev.replanned.sequence, 'priorities');
  assert.equal(ev.replanned.released, 1);
  assert.deepEqual(ev.replanned.broken, [{ pred: 'A3', succ: 'B1', type: 'FS' }], 'B1 starts before A3 finishes: out of sequence');
  // what carries each slip: as planned the whole chain to B3, re-planned the delivery and zone A
  assert.deepEqual(ev.as_planned.driving, ['DEL', 'A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
  assert.deepEqual(ev.replanned.driving, ['DEL', 'A1', 'A2', 'A3']);
  assert.equal(await digest(h), before, 'nothing is kept');
  assert.ok(!d.notes.some((x: string) => /no predecessor at all/.test(x)), 'B1 keeps its access date');
  // the sections followed: each run gives each one's finish and its slip against the plan
  const m = await call('evaluate', { ...h, scenarios: [late(true)], replan: { ...SOFT, milestones: ['A3', 'B3'] } });
  assert.deepEqual(m.d.base.milestones.map((x: any) => x.id), ['A3', 'B3']);
  assert.deepEqual(m.d.scenarios[0].as_planned.milestones.map((x: any) => [x.id, x.delta_days]), [['A3', 20], ['B3', 20]]);
  assert.deepEqual(m.d.scenarios[0].replanned.milestones.map((x: any) => [x.id, x.delta_days]), [['A3', 20], ['B3', -10]], 'zone A waits for the delivery; zone B is done first');
  // the original duration of a started activity does nothing: said, naming the scenario
  const n = await call('evaluate', { ...h, scenarios: [late(false)], replan: SOFT });
  assert.ok(n.d.notes.some((x: string) => /^delivery 20 days late: DEL has started.*remaining_days/.test(x)), JSON.stringify(n.d.notes));
  // a recovery option finishes earlier as planned: said as the time it gains, not only as "no slip"
  const fast = await call('evaluate', { ...h, scenarios: [{ name: 'zone B in 3-day steps', overrides: ['B1', 'B2', 'B3'].map((id) => ({ op: 'update_activity', id, duration_days: 3 })) }], replan: SOFT });
  assert.equal(fast.d.scenarios[0].as_planned.delta_days, -6);
  assert.ok(fast.d.notes.some((x: string) => /^zone B in 3-day steps: .*recovery option .*the time the option gains/.test(x)), JSON.stringify(fast.d.notes));
  // a release that leaves an activity with no predecessor at all is said, and listed
  const orph = await call('evaluate', { ...h, scenarios: [late(true)], replan: { soft: [{ pred: 'A1', succ: 'A2' }] } });
  assert.deepEqual([orph.d.orphaned, orph.d.orphaned_total], [['A2'], 1]);
  assert.ok(orph.d.notes.some((x: string) => /leaves 1 activity with no predecessor at all \(orphaned\)/.test(x)), JSON.stringify(orph.d.notes));
});

test('in progress with no crew limit: nothing is levelled and the answer says so', async () => {
  const h = await job(true, false);
  const r = await call('evaluate', { ...h, scenarios: [late(true)], replan: SOFT });
  assert.equal(r.err, false, JSON.stringify(r.d));
  assert.equal(r.d.base.replanned_by, 'logic');
  assert.ok(['none', 'logic'].includes(r.d.scenarios[0].replanned.sequence));
  assert.ok(r.d.notes.some((x: string) => /^No activity uses a resource with a Max Units\/Time limit, so nothing is levelled/.test(x)), JSON.stringify(r.d.notes));
});

test('the export: every run\'s driving chain with what each start waits on, and the broken links', async () => {
  const h = await job(true);
  const r = await call('evaluate', { ...h, scenarios: [late(true)], replan: SOFT, export: root, export_name: 'rp' });
  const files = r.d.exported.files.map((f: { path: string }) => f.path);
  const { readFileSync } = await import('node:fs');
  const drv = readFileSync(files.find((p: string) => p.endsWith('-driving.csv')), 'utf8');
  assert.match(drv, /\(the plan\),plan,1,(DEL|ACCESS_B),/);
  assert.match(drv, /delivery 20 days late,re-planned,2,A1,.*,logic/);
  assert.match(readFileSync(files.find((p: string) => p.endsWith('-broken.csv')), 'utf8'), /delivery 20 days late,A3,B1,FS/);
  assert.match(readFileSync(files.find((p: string) => p.endsWith('-scenarios.csv')), 'utf8'), /,priorities,1,1,/);
});

test('before the project starts: the reasoner orders the runs; the re-plan never finishes later than keeping the plan', { skip: !reasonerModelPath() && 'models/reasoner.onnx is not present' }, async () => {
  const h = await job(false);
  const r = await call('evaluate', { ...h, scenarios: [late(false)], replan: SOFT });
  assert.equal(r.err, false, JSON.stringify(r.d));
  const ev = r.d.scenarios[0];
  assert.equal(r.d.base.replanned_by, 'reasoner');
  assert.equal(ev.as_planned.delta_days, 20);
  assert.equal(ev.replanned.delta_days, 5);
  assert.ok(['plan', 'reasoner'].includes(ev.replanned.sequence));
  assert.ok(ev.replanned.delta_days <= ev.as_planned.delta_days);
  assert.equal(ev.recovered_days, Math.round((ev.as_planned.delta_days - ev.replanned.event_days) * 100) / 100);
});

test('an activity a scenario adds goes into the plan\'s order after its predecessor, not behind everything', { skip: !reasonerModelPath() && 'models/reasoner.onnx is not present' }, async () => {
  // one crew of 2; A1 (5) → A2 (20); B1, B2, B3 (10 each). The scenario adds R (5 days, crewed) between A1 and A2.
  const make = async (withR: boolean) => {
    const np = (await call('new_project', { currency: 'USD', id: `RR${Math.random().toString(36).slice(2, 6)}`, start: '2026-03-02' })).d;
    const h = { handle: np.handle as string, owner_key: np.owner_key as string };
    const ops: unknown[] = [{ op: 'add_resource', id: 'CREW', name: 'Crew', max_units_per_hour: 2 }];
    for (const [id, dd] of [['A1', 5], ['A2', 20], ['B1', 10], ['B2', 10], ['B3', 10], ...(withR ? [['R', 5]] : [])] as const) ops.push({ op: 'add_activity', id, name: id, duration_days: dd }, { op: 'assign_resource', activity: id, resource: 'CREW', units_per_day: 8 });
    ops.push(...(withR ? [{ op: 'add_relationship', pred: 'A1', succ: 'R' }, { op: 'add_relationship', pred: 'R', succ: 'A2' }] : [{ op: 'add_relationship', pred: 'A1', succ: 'A2' }]), { op: 'add_relationship', pred: 'B1', succ: 'B2' }, { op: 'add_relationship', pred: 'B2', succ: 'B3' });
    await call('edit', { ...h, operations: ops }); await call('schedule', h);
    return h;
  };
  const add = [{ op: 'add_activity', id: 'R', name: 'R', duration_days: 5 }, { op: 'assign_resource', activity: 'R', resource: 'CREW', units_per_day: 8 }, { op: 'delete_relationship', pred: 'A1', succ: 'A2' }, { op: 'add_relationship', pred: 'A1', succ: 'R' }, { op: 'add_relationship', pred: 'R', succ: 'A2' }];
  const withAdded = await call('evaluate', { ...(await make(false)), scenarios: [{ name: 'add R', overrides: add }], replan: { soft: [{ pred: 'B1', succ: 'B2' }] } });
  const own = await call('evaluate', { ...(await make(true)), scenarios: [{ name: 'none', overrides: [] }], replan: { soft: [{ pred: 'B1', succ: 'B2' }] } });
  assert.equal(withAdded.d.scenarios[0].as_planned.finish, own.d.base.finish, 'as planned with R added finishes as the plan built with R does');
});

test('the soft links are named three ways; a wrong one is refused in words, nothing run; one that names nothing is said', async () => {
  const h = await job(true);
  const bad = async (replan: unknown, re: RegExp) => { const r = await call('evaluate', { ...h, scenarios: [late(true)], replan }); assert.equal(r.err, true); assert.match(JSON.stringify(r.d), re); };
  await bad({ soft: [] }, /non-empty list/);
  await bad({ soft: [{ pred: 'A3', succ: 'ZZ' }] }, /no activity \\"ZZ\\"/);
  await bad({ soft: [{ pred: 'A3', succ: 'B1', from: { wbs: 'X' } }] }, /mixes \\"from\\"/);
  await bad({ soft: [{ across: 'Elevation' }] }, /no activity code type/);
  await bad({ soft: [{ from: { colour: 'red' } }] }, /no filter \\"colour\\"/);
  await bad({ hard: [] }, /takes soft and milestones/);
  await bad({ soft: [{ pred: 'A3', succ: 'B1' }], milestones: ['ZZ'] }, /milestones\[0\]: no activity/);
  await bad({ soft: [{ pred: 'A3', succ: 'B1' }], milestones: [] }, /non-empty list of Activity IDs/);
  const crew = await call('evaluate', { ...h, scenarios: [late(true)], replan: { soft: [{ from: { resource: 'CREW' }, to: { text: 'B1' } }, { pred: 'B1', succ: 'A1' }] } });
  assert.equal(crew.err, false, JSON.stringify(crew.d));
  assert.equal(crew.d.soft_links, 1, 'from/to by filters: the crew\'s link into B1');
  assert.ok(crew.d.notes.some((x: string) => /replan\.soft\[1\] names no relationship/.test(x)));
});

test('a stopped re-plan batch is continued from its kept file and answers what an uninterrupted one does; a plain batch\'s file is not it', async () => {
  const h = await job(true);
  const many = Array.from({ length: 120 }, (_, i) => ({ name: `late ${i}`, overrides: [{ op: 'update_activity', id: 'DEL', remaining_days: 10 + (i % 25) }] }));
  const whole = await call('evaluate', { ...h, scenarios: many, replan: SOFT });
  assert.equal(whole.err, false, JSON.stringify(whole.d).slice(0, 300));
  const job0 = (await call('evaluate', { ...h, scenarios: many, replan: SOFT, async: true })).d.job_id;
  for (let k = 0; k < 4000; k++) { const v = (await call('job_status', { job_id: job0 })).d; const m = /scenario (\d+) of/.exec(String(v.progress ?? '')); if (v.status !== 'running' || (m && Number(m[1]) > 30)) break; await new Promise((r) => setTimeout(r, 5)); }
  await call('cancel_job', { job_id: job0 });
  let stopped: any;
  for (;;) { const v = (await call('job_status', { job_id: job0, wait_seconds: 2 })).d; if (v.status !== 'running') { stopped = v.result ?? v; break; } }
  assert.equal(stopped.partial, true, JSON.stringify(stopped).slice(0, 300));
  assert.ok(typeof stopped.resume === 'string');
  // a plain batch with the same scenarios does not take the re-plan's file
  const plain = await call('evaluate', { ...h, scenarios: many, resume: stopped.resume });
  assert.equal(plain.err, true); assert.match(JSON.stringify(plain.d), /resume_mismatch/);
  const rest = await call('evaluate', { ...h, scenarios: many, replan: SOFT, resume: stopped.resume });
  assert.equal(rest.err, false, JSON.stringify(rest.d).slice(0, 300));
  assert.equal(rest.d.resumed_scenarios, stopped.scenarios_done);
  assert.deepEqual(rest.d.scenarios, whole.d.scenarios);
  assert.deepEqual(rest.d.base, whole.d.base);
});

test('a file with two projects: an Activity ID in both is named with its project; the runs cover both projects', async () => {
  const h = await job(true);
  const ops: unknown[] = [{ op: 'add_project', id: 'RP2', start: '2026-03-02' }];
  for (const k of [1, 2, 3]) ops.push({ op: 'add_activity', project: 'RP2', id: `A${k}`, name: `Second job ${k}`, duration_days: 5 }, ...(k > 1 ? [{ op: 'add_relationship', project: 'RP2', pred: `A${k - 1}`, succ: `A${k}` }] : []));
  const e = await call('edit', { ...h, operations: ops });
  assert.equal(e.err, false, JSON.stringify(e.d));
  await call('schedule', { ...h, data_date: '2026-03-02' });
  const amb = await call('evaluate', { ...h, scenarios: [late(true)], replan: { soft: [{ pred: 'A3', succ: 'B1' }] } });
  assert.equal(amb.err, true); assert.match(JSON.stringify(amb.d), /in several projects/);
  const first = (await call('project_summary', h)).d;
  const p1 = (first.projects ?? first.all_projects ?? []).map((p: any) => p.id ?? p.project_id).find((x: string) => x !== 'RP2');
  const r = await call('evaluate', { ...h, scenarios: [late(true)], replan: { soft: [{ pred: 'A3', succ: 'B1', project: p1 }] } });
  assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 400));
  assert.equal(r.d.soft_links, 1);
  assert.equal(r.d.scenarios[0].as_planned.delta_days, 20, 'the first project still finishes 20 days later; the second one\'s 15 days do not hide it');
});
