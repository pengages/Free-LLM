import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify } from '../src/upstream.js';
import { validateQuotas, quotaRules, nextReset, charge, exhaust, quotaStatus, pruneQuotas } from '../src/quota.js';

process.env.FREE_LLM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'free-llm-quota-'));
const st = await import('../src/state.js');
const now = Date.UTC(2026, 0, 5, 7, 30); // Monday
const daily = { scope: 'provider', metric: 'requests', period: 'daily', limit: 1, reset_utc: '07:30' };
const rulesFor = (policy, model = 'one', id = 'a', account) => quotaRules('demo', model, { id }, { demo: [policy] }, account);

test('calendar resets are strictly in the future, including week and year boundaries', () => {
  assert.equal(nextReset(daily, now - 1), now);
  assert.equal(nextReset(daily, now), now + 86400e3);
  const weekly = { ...daily, period: 'weekly', metric: 'tokens' };
  assert.equal(nextReset(weekly, now), now + 7 * 86400e3);
  assert.equal(nextReset({ ...weekly, reset_day: 0 }, now), now + 6 * 86400e3);
  assert.equal(nextReset(weekly, Date.UTC(2025, 11, 31)), now);
  const rules = rulesFor(weekly);
  const ledger = {};
  charge(ledger, rules, 20, now);
  assert.equal(quotaStatus(ledger, rules[0], now + 86400e3).until, now + 7 * 86400e3);
  assert.equal(quotaStatus(ledger, rules[0], now + 7 * 86400e3).used, 0);
});

test('rolling tokens become eligible only after enough samples expire', () => {
  const ledger = {};
  const rules = rulesFor({ scope: 'provider', period: 'rolling', metric: 'tokens', window_seconds: 60, limit: 10 });
  charge(ledger, rules, 3, now);
  charge(ledger, rules, 5, now + 1000);
  charge(ledger, rules, 7, now + 2000);
  assert.equal(quotaStatus(ledger, rules[0], now + 2000).until, now + 61000);
  pruneQuotas(ledger, now + 60000);
  assert.equal(quotaStatus(ledger, rules[0], now + 60000).used, 12);
  assert.equal(quotaStatus(ledger, rules[0], now + 61000).status, 'available');
  pruneQuotas(ledger, now + 62000);
  assert.deepEqual(ledger, {});
});

test('model, account and provider scopes share exactly the intended allowance', () => {
  for (const scope of ['model', 'account', 'provider']) {
    const q = { ...daily, scope };
    const ledger = {};
    charge(ledger, rulesFor(q), 12, now);
    const paused = (model, id) => quotaStatus(ledger, rulesFor(q, model, id)[0], now).status === 'exhausted';
    assert.ok(paused('one', 'a'));
    assert.equal(paused('two', 'a'), scope !== 'model');
    assert.equal(paused('one', 'b'), scope !== 'account');
    assert.equal(paused('two', 'b'), scope === 'provider');
    assert.equal(quotaStatus(ledger, rulesFor(q)[0], now + 86400e3).used, 0);
  }
});

test('failures do not spend credits, grouped keys share credits across state reloads and cooldown resets', async () => {
  const q = { scope: 'account', metric: 'credits', period: 'lifetime', limit: 0.3, credits_per_request: 0.1 };
  const rules = rulesFor(q, 'one', 'a', 'private-account');
  const sibling = rulesFor(q, 'two', 'b', 'private-account');
  st.recordFailure('demo', 'one', 'a', 'server', { rules });
  for (let i = 0; i < 2; i++) st.recordSuccess('demo', 'one', 'a', { rules });
  assert.equal(st.quotaPause(rules), null);
  const release = st.reserveQuota(rules);
  assert.equal(st.quotaReport([{ rules: sibling }])[0].status, 'pending');
  release();
  assert.equal(st.quotaPause(sibling), null);
  st.recordSuccess('demo', 'one', 'a', { rules });
  st.saveState();
  const raw = fs.readFileSync(path.join(process.env.FREE_LLM_HOME, 'state.json'), 'utf8');
  assert.ok(!raw.includes('private-account'));
  const fresh = await import('../src/state.js?reload');
  fresh.loadState();
  fresh.resetCooldowns();
  assert.equal(fresh.quotaPause(sibling).until, null);
  assert.equal(fresh.quotaPause(sibling).kind, 'credits');
  assert.equal(fresh.quotaPause(rulesFor(q, 'two', 'c', 'other-account')), null);
  assert.equal(fresh.quotaReport([{ rules }, { rules: sibling }]).length, 1);
});

test('provider hints take precedence, omitted hints use the configured reset', () => {
  const rules = rulesFor(daily);
  const ledger = {};
  exhaust(ledger, rules, 'quota', { retryAfterMs: 12000 }, now);
  assert.equal(quotaStatus(ledger, rules[0], now).until, now + 12000);
  assert.equal(quotaStatus(ledger, rules[0], now + 12000).status, 'available');
  exhaust(ledger, rules, 'quota', {}, now + 12000);
  assert.equal(quotaStatus(ledger, rules[0], now + 12000).until, now + 86400e3);
  const c = rulesFor({ scope: 'account', metric: 'credits', period: 'lifetime', limit: 10 });
  exhaust(ledger, c, 'credits', { metric: 'credits', retryAfterMs: 12 }, now);
  assert.equal(quotaStatus(ledger, c[0], now + 366 * 86400e3).status, 'exhausted');
});

test('burst limits, quota, credits, access restrictions, retired models and outages are distinct', () => {
  for (const [status, text, kind] of [
    [429, 'Rate limit reached for requests per minute', 'rate_limit'],
    [429, 'Free tier quota exceeded on tokens per minute', 'rate_limit'],
    [429, 'Too many requests', 'rate_limit'],
    [429, '{"error":{"code":"insufficient_quota","message":"Check your plan"}}', 'quota'],
    [403, 'Weekly allowance exhausted', 'quota'],
    [402, 'Out of promotional credits', 'credits'],
    [403, 'You are not entitled to this model', 'entitlement'],
    [403, 'This model is no longer available on your plan', 'entitlement'],
    [402, 'This model requires a paid plan', 'entitlement'],
    [404, 'Model daily-test not found', 'not_found'],
    [403, 'Invalid API key', 'auth'],
    [410, 'Retired', 'gone'],
    [503, 'Daily quota service down', 'server'],
  ]) assert.equal(classify(status, text).kind, kind, text);
  const err = classify(429, 'Weekly tokens exhausted', new Headers({ 'x-ratelimit-reset-tokens': '1h2m' }));
  assert.deepEqual([err.period, err.metric, err.retryAfterMs], ['weekly', 'tokens', 3720000]);
  st.recordFailure('private', 'm', 'a', 'entitlement');
  assert.equal(st.unavailableInfo('private', 'm', 'a').kind, 'entitlement');
  assert.equal(st.unavailableInfo('private', 'm', 'b'), null);
  assert.equal(st.unavailableInfo('private', 'other', 'a'), null);
});

test('configuration rejects invalid and duplicate policies', () => {
  validateQuotas({ demo: [daily] });
  for (const change of [{ scope: 'all' }, { metric: 'calls' }, { limit: -1 }, { reset_utc: '24:00' }, { period: 'rolling' }, { reset_day: 9 }, { tokenz: 1 }]) {
    assert.throws(() => validateQuotas({ demo: [{ ...daily, ...change }] }), /quota_policies/);
  }
  assert.throws(() => validateQuotas({ demo: [daily, daily] }), /duplicate/);
});

test('a generic quota error cannot consume a lifetime promotional allowance', () => {
  const rules = rulesFor({ scope: 'account', metric: 'credits', period: 'lifetime', limit: 100 });
  const ledger = {};
  exhaust(ledger, rules, 'quota', {}, now);
  assert.equal(quotaStatus(ledger, rules[0], now).status, 'available');
  const blocked = rules.map((q) => quotaStatus(ledger, q, now)).find((q) => q?.kind);
  assert.equal(blocked.period, 'daily');
  assert.ok(blocked.until > now);
});

test('a token-only rate header pauses the key until the provider timestamp', () => {
  const until = Date.now() + 30000;
  st.recordRateHeaders('limited', 'key', new Headers({
    'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': String(until),
  }));
  const pause = st.unavailableInfo('limited', 'model', 'key');
  assert.equal(pause.kind, 'rate_limit');
  assert.ok(Math.abs(pause.until - until) < 100);
  assert.equal(st.unavailableInfo('limited', 'model', 'other'), null);
});

test('daily token policies can select one exact model and combine with provider limits', () => {
  const token = { scope: 'model', model: 'org/model', metric: 'tokens', period: 'daily', limit: 20 };
  const policies = { demo: [token, { ...daily, limit: 10 }] };
  const rules = quotaRules('demo', 'org/model', { id: 'key' }, policies);
  const other = quotaRules('demo', 'org/other', { id: 'key' }, policies);
  const ledger = {};
  charge(ledger, rules, 20, now);
  assert.equal(quotaStatus(ledger, rules[0], now).status, 'exhausted');
  assert.equal(quotaStatus(ledger, other[0], now).status, 'available');
  assert.equal(quotaStatus(ledger, other[0], now).used, 1);
  assert.equal(quotaStatus(ledger, rules[0], Date.UTC(2026, 0, 6)).used, 0);
});
