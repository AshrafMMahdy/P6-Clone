// AI settings as the platform's AI Providers page has them, for one user: providers each with its own key (sealed, kept
// across a rename by its id), tiers in order, the platform's seats on tiers;
// the simple one-model setup keeps everything else; a broken setup is refused with nothing saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiStore, type PublicModels } from '../main/ai.ts';

const box = { available: () => true, encrypt: (s: string) => `enc:${Buffer.from(s).toString('base64')}`, decrypt: (s: string) => Buffer.from(s.slice(4), 'base64').toString() };
const fresh = () => join(mkdtempSync(join(tmpdir(), 'aimodels-')), 'ai-assistant.json');

test('several providers, tiers and seats; keys by id survive a rename; refusals save nothing', () => {
  const f = fresh(), s = new AiStore(f, box);
  const m: PublicModels = {
    enabled: true, actions: true, encrypted: true, seats: { vision_ocr: 'Eyes', skeptic: 'Quick' },
    providers: [
      { id: 'p1', name: 'Anthropic', kind: 'anthropic', baseUrl: '', extraBody: '', hasKey: false, keyHint: '' },
      { id: 'p2', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', extraBody: '', hasKey: false, keyHint: '' },
    ],
    tiers: [{ name: 'Strong', provider: 'p1', model: 'claude-opus-5-5' }, { name: 'Quick', provider: 'p1', model: 'claude-haiku-5-5', params: '{"temperature": 0.2}' }, { name: 'Eyes', provider: 'p2', model: 'vlm-1' }],
  };
  s.saveModels(m, { p1: 'sk-ant-1111aaaa', p2: 'sk-or-2222bbbb' });
  assert.ok(!readFileSync(f, 'utf8').includes('sk-ant-1111aaaa'), 'keys sealed on disk');
  const a = s.agentModels();
  assert.deepEqual(a.providers.map((p) => [p.name, p.type, p.key]), [['p1', 'anthropic', 'sk-ant-1111aaaa'], ['p2', 'openai-compat', 'sk-or-2222bbbb']]);
  assert.equal(a.providers[0].baseUrl, 'https://api.anthropic.com', 'an empty endpoint is the kind\'s own');
  assert.deepEqual(a.tiers.map((t) => t.name), ['Strong', 'Quick', 'Eyes']);
  assert.deepEqual(a.tiers[1].params, { temperature: 0.2 });
  assert.deepEqual(a.seats, { vision_ocr: 'Eyes', skeptic: 'Quick' });
  // a rename keeps the key (by id); no key given keeps it
  const renamed = s.publicModels(); renamed.providers[0].name = 'Claude';
  s.saveModels(renamed);
  assert.equal(s.agentModels().providers[0].key, 'sk-ant-1111aaaa');
  // refusals: nothing saved
  const before = readFileSync(f, 'utf8');
  const bad = (change: (x: PublicModels) => void, re: RegExp) => { const x = s.publicModels(); change(x); assert.throws(() => s.saveModels(x), re); assert.equal(readFileSync(f, 'utf8'), before); };
  bad((x) => { x.tiers[0].provider = 'nope'; }, /names no provider/);
  bad((x) => { x.seats.agent = 'Nope'; }, /names no tier/);
  bad((x) => { x.tiers[1].name = 'Strong'; }, /Two tiers/);
  bad((x) => { x.providers[1].name = 'claude'; }, /Two providers/);
  bad((x) => { x.tiers[0].params = '[1]'; }, /JSON object/);
  // the simple setup changes the main agent's provider and tier only
  s.save({ enabled: true, provider: 'anthropic', baseUrl: '', model: 'claude-opus-6', actions: true });
  const after = s.publicModels();
  assert.deepEqual(after.tiers.map((t) => `${t.name}:${t.model}`), ['Strong:claude-opus-6', 'Quick:claude-haiku-5-5', 'Eyes:vlm-1']);
  assert.equal(after.providers.length, 2);
  assert.equal(s.agentModels().providers[1].key, 'sk-or-2222bbbb');
});

test('item 26.2.5: an Anthropic provider\'s workspace ID is kept (trimmed), reaches the agent\'s models and the request; another kind keeps none', () => {
  const f = fresh(), s = new AiStore(f, box);
  s.saveModels({
    enabled: true, actions: true, encrypted: true, seats: {},
    providers: [
      { id: 'p1', name: 'Anthropic', kind: 'anthropic', baseUrl: '', extraBody: '', workspaceId: '  wrkspc_abc  ', hasKey: false, keyHint: '' },
      { id: 'p2', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', extraBody: '', workspaceId: 'wrkspc_x', hasKey: false, keyHint: '' },
    ],
    tiers: [{ name: 'Strong', provider: 'p1', model: 'claude-opus-5-5' }, { name: 'Other', provider: 'p2', model: 'm' }],
  }, { p1: 'sk-ant-usr-1111aaaa' });
  assert.deepEqual(s.publicModels().providers.map((p) => p.workspaceId), ['wrkspc_abc', '']);
  assert.deepEqual(s.agentModels().providers.map((p) => p.workspaceId), ['wrkspc_abc', undefined]);
  assert.equal(s.tierRequest('Strong').cfg.workspaceId, 'wrkspc_abc', 'a tier\'s Test sends it too');
  const cleared = s.publicModels(); cleared.providers[0].workspaceId = ' ';
  s.saveModels(cleared);
  assert.ok(!('workspaceId' in JSON.parse(readFileSync(f, 'utf8')).providers[0]), 'emptied: removed, no empty value kept');
});
