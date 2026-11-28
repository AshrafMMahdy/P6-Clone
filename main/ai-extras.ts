// Free-form provider settings for the AI assistant: extra request
// parameters (a JSON object merged into every request, e.g. max_tokens). No Node imports, so the
// settings dialog can validate with the same code.

/** Fields the assistant needs to work; extra parameters cannot replace them. */
export const RESERVED_BODY = ['messages', 'tools', 'system', 'tool_choice', 'stream'];
/** Sampling parameters the Claude API removed in version 2026-10-21: a request that sends one fails, at any value. */
// AGREED LIMIT (owner, 2026-11-28): temperature, top_p and top_k are refused for Anthropic (the dialog says why; a saved one is not sent) — why: item 26 rule 6, "Necessary limits - agreed" — necessary because API version 2026-10-21 refuses them.
export const ANTHROPIC_REMOVED_BODY = ['temperature', 'top_p', 'top_k'];

/** Whether a provider can search the web by itself (the platform router's web_search vendors that need no extra key): a Gemini
 *  provider, or an OpenRouter endpoint. The Web search seat, when unset, sits on the agent's tier if this holds. */
export function providerCanSearch(kind: string, baseUrl: string): boolean {
  return kind === 'gemini' || /openrouter\.ai/i.test(baseUrl);
}

/** provider: 'anthropic' also refuses the sampling parameters that API no longer takes. */
export function parseExtraBody(text: string | undefined, provider?: 'anthropic' | 'openai'): Record<string, unknown> {
  const t = (text ?? '').trim();
  if (!t) return {};
  let v: unknown;
  try { v = JSON.parse(t); } catch (e) { throw new Error(`Extra request parameters are not valid JSON: ${(e as Error).message}`); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Extra request parameters must be a JSON object, like {"temperature": 0.2}.');
  const bad = Object.keys(v).filter((k) => RESERVED_BODY.includes(k));
  if (bad.length) throw new Error(`Extra request parameters cannot set ${bad.join(', ')} (the assistant controls these).`);
  const removed = provider === 'anthropic' ? Object.keys(v).filter((k) => ANTHROPIC_REMOVED_BODY.includes(k)) : [];
  if (removed.length) throw new Error(`Extra request parameters cannot set ${removed.join(', ')} for Anthropic: the Claude API removed them in version 2026-10-21, and a request that sends one fails. Remove ${removed.length > 1 ? 'them' : 'it'}.`);
  return v as Record<string, unknown>;
}
