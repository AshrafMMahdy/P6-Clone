// The embedded agent's router config, in the platform's terms: keys only by environment variable, tiers in the
// user's order (the agent's ladder), every chat seat on a tier (the agent's unless set), service seats only when set,
// refusals for a tier or seat naming something that is not there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_SEATS, routerConfig } from '../main/whiq-config.ts';

test('router config: keys by environment only; tiers in order; seats default to the agent tier; service seats when set', () => {
  const { config, env } = routerConfig({
    providers: [{ name: 'main', type: 'anthropic', baseUrl: 'https://api.anthropic.com', key: 'sk-test-1' }, { name: 'eyes', type: 'openai-compat', baseUrl: 'https://openrouter.ai/api/v1', key: 'sk-test-2' }],
    tiers: [{ name: 'Strong', provider: 'main', model: 'claude-opus-5-5' }, { name: 'Quick', provider: 'main', model: 'claude-haiku-5-5' }, { name: 'Eyes', provider: 'eyes', model: 'vlm-1' }],
    seats: { fast_retrieve: 'Quick', vision_ocr: 'Eyes', web_search: 'Eyes' },
  });
  assert.ok(!JSON.stringify(config).includes('sk-test'), 'no key in the file');
  assert.deepEqual(Object.values(env).sort(), ['sk-test-1', 'sk-test-2']);
  assert.deepEqual(config.tierOrder, ['Strong', 'Quick', 'Eyes']);
  const sched = (config.modules as { scheduler: Record<string, string> }).scheduler;
  for (const s of CHAT_SEATS) assert.ok(sched[s], s);
  assert.equal(sched.agent, 'Strong');
  assert.equal(sched.skeptic, 'Strong', 'an unset chat seat sits on the agent tier');
  assert.equal(sched.vision_ocr, 'Eyes');
  assert.equal(sched.web_search, 'Eyes');
  assert.equal(sched.embedding, undefined, 'a service seat is off unless set');
  const roles = config.roles as Record<string, { provider: string; model: string }>;
  assert.equal(roles.fast_retrieve.model, 'claude-haiku-5-5');
  // only the platform's seats: the app's own Researcher and Handover seats are gone (item 26.2.2), and the agent server gets nothing of the seats
  assert.equal(sched.research, undefined); assert.equal(sched.handover, undefined);
  // unset seats follow the agent's tier, not the first
  const b = routerConfig({ providers: [{ name: 'main', type: 'anthropic', baseUrl: 'x', key: '' }], tiers: [{ name: 'Strong', provider: 'main', model: 'o' }, { name: 'Quick', provider: 'main', model: 'h' }], seats: { agent: 'Quick' } });
  const bs = (b.config.modules as { scheduler: Record<string, string> }).scheduler;
  assert.equal(bs.skeptic, 'Quick');
  assert.deepEqual(Object.keys(b).sort(), ['config', 'env']);
  const bad = (m: Parameters<typeof routerConfig>[0]) => () => routerConfig(m);
  const p = [{ name: 'main', type: 'anthropic' as const, baseUrl: 'x', key: '' }];
  assert.throws(bad({ providers: p, tiers: [{ name: 'A', provider: 'other', model: 'm' }] }), /no provider "other"/);
  assert.throws(bad({ providers: p, tiers: [{ name: 'A', provider: 'main', model: 'm' }], seats: { agent: 'Nope' } }), /no tier "Nope"/);
  assert.throws(bad({ providers: p, tiers: [] }), /No model tier/);
  assert.throws(bad({ providers: [], tiers: [] }), /No AI provider/);
});

test('router config: any tier name, "constructor" too; a provider names no headers', () => {
  const { config } = routerConfig({
    providers: [{ name: 'gw', type: 'openai-compat', baseUrl: 'https://gw.example/v1', key: '' }],
    tiers: [{ name: 'constructor', provider: 'gw', model: 'm' }, { name: '__proto__x', provider: 'gw', model: 'n' }],
  });
  assert.deepEqual(Object.keys((config.providers as Record<string, object>).gw).sort(), ['apiKeyEnv', 'baseUrl', 'type']);
  assert.deepEqual(config.tierOrder, ['constructor', '__proto__x']);
});

test('router config: an unset Web search seat sits on the agent tier when its provider can search; Speech to text only when set', () => {
  const tiers = (provider: string) => [{ name: 'Main', provider, model: 'm' }];
  const sched = (provider: { type: 'anthropic' | 'openai-compat' | 'gemini'; baseUrl: string }, seats?: Record<string, string>) =>
    (routerConfig({ providers: [{ name: 'p', key: '', ...provider }], tiers: tiers('p'), seats }).config.modules as { scheduler: Record<string, string> }).scheduler;
  assert.equal(sched({ type: 'anthropic', baseUrl: 'https://api.anthropic.com' }).web_search, undefined, 'the platform router has no Anthropic search: off');
  assert.equal(sched({ type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' }).web_search, 'Main');
  assert.equal(sched({ type: 'openai-compat', baseUrl: 'https://openrouter.ai/api/v1' }).web_search, 'Main');
  assert.equal(sched({ type: 'openai-compat', baseUrl: 'http://localhost:1234/v1' }).web_search, undefined, 'a provider that cannot search: off');
  assert.equal(sched({ type: 'openai-compat', baseUrl: 'https://api.openai.com/v1' }).web_search, undefined);
  // the default follows the AGENT's tier, and a seat the user set wins
  const two = routerConfig({
    providers: [{ name: 'local', type: 'openai-compat', baseUrl: 'http://localhost:1234/v1', key: '' }, { name: 'gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', key: '' }],
    tiers: [{ name: 'Local', provider: 'local', model: 'a' }, { name: 'Gemini', provider: 'gemini', model: 'b' }],
    seats: { agent: 'Gemini' },
  });
  assert.equal((two.config.modules as { scheduler: Record<string, string> }).scheduler.web_search, 'Gemini');
  const own = routerConfig({ providers: [{ name: 'claude', type: 'anthropic', baseUrl: 'x', key: '' }, { name: 'l', type: 'openai-compat', baseUrl: 'y', key: '' }], tiers: [{ name: 'Claude', provider: 'claude', model: 'b' }, { name: 'L', provider: 'l', model: 'a' }], seats: { web_search: 'L' } });
  assert.equal((own.config.modules as { scheduler: Record<string, string> }).scheduler.web_search, 'L');
  // speech to text: no default; a set seat is the router's (the platform offers transcribe_audio either way)
  const none = routerConfig({ providers: [{ name: 'p', type: 'anthropic', baseUrl: 'x', key: '' }], tiers: tiers('p') });
  assert.equal((none.config.modules as { scheduler: Record<string, string> }).scheduler.stt, undefined);
  const stt = routerConfig({ providers: [{ name: 'p', type: 'anthropic', baseUrl: 'x', key: '' }, { name: 'w', type: 'openai-compat', baseUrl: 'https://api.openai.com/v1', key: '' }], tiers: [{ name: 'Main', provider: 'p', model: 'm' }, { name: 'Whisper', provider: 'w', model: 'whisper-1' }], seats: { stt: 'Whisper' } });
  assert.equal((stt.config.modules as { scheduler: Record<string, string> }).scheduler.stt, 'Whisper');
});

test('item 26.2.5: an Anthropic provider\'s workspace ID goes in the router config as the router\'s own workspaceId', () => {
  const { config } = routerConfig({
    providers: [{ name: 'claude', type: 'anthropic', baseUrl: 'https://api.anthropic.com', key: 'k', workspaceId: 'wrkspc_abc' }],
    tiers: [{ name: 'Strong', provider: 'claude', model: 'm' }],
  });
  assert.equal((config.providers as Record<string, { workspaceId?: string }>).claude.workspaceId, 'wrkspc_abc');
});
