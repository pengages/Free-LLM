import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { startSandbox } from './quota-sandbox.js';
import { charge, exhaust, quotaRules, quotaStatus } from '../src/quota.js';
import { classify } from '../src/upstream.js';

let cfg, server, mock, base, router, st;
const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-tests-')), 'instance');
before(async () => {
  ({ cfg, server, mock, base } = await startSandbox(home));
  router = await import('../src/router.js');
  st = await import('../src/state.js');
});
after(() => { server?.close(); mock?.server.close(); });

const send = (model, max_tokens = 20) => ({ model, max_tokens, messages: [{ role: 'user', content: 'test' }] });
const run = (config, model, max) => router.collect(router.runChat(config, send(model, max)));
const report = (config) => st.quotaReport(router.allTargets(config));
const primary = (config) => report(config).filter((q) => q.provider === 'primary');
const tok = (period, limit, extra = {}) => ({ scope: 'provider', period, metric: 'tokens', limit, ...extra });
const rolling = (limit, seconds = 18000) => tok('rolling', limit, { window_seconds: seconds });
const rules = (policies, slug = 'overlap', key = 'a', model = 'm') =>
  quotaRules(slug, model, { id: key }, { [slug]: policies });
const instant = Date.UTC(2030, 0, 1, 10);

test('two concurrent chats cannot both reserve the last tokens, then actual usage releases surplus', async () => {
  const c = structuredClone(cfg);
  c.quota_policies.primary = [tok('daily', 42), rolling(42), tok('weekly', 42)];
  const first = router.runChat(c, send('chain:ordered'));
  // Hold the real generator at its first yield, without racing delays.
  assert.equal((await first.next()).value.provider, 'primary');
  const rows = primary(c);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.reserved === 25 && r.used === 0));
  const start = mock.calls.length;
  assert.equal((await run(c, 'chain:ordered')).meta.provider, 'backup');
  assert.deepEqual(mock.calls.slice(start).map((r) => r.url), ['/backup/v1/chat/completions']);
  assert.equal((await router.collect(first)).usage.out, 7);
  assert.ok(primary(c).every((r) => r.used === 18 && r.reported === 18 && r.estimated === 0 && !r.reserved));
  assert.equal((await run(c, 'chain:ordered', 18)).meta.provider, 'primary');
  assert.ok(primary(c).every((r) => r.used === 36 && r.reserved === 0));
  const embedded = await router.runEmbeddings(c, { model: 'primary/emb-model', input: 'test' });
  assert.equal(embedded.model, 'primary/emb-model');
  assert.ok(primary(c).every((r) => r.used === 39 && r.reported === 39 && !r.reserved));
  await assert.rejects(router.runEmbeddings(c, { model: 'primary/emb-model', input: 'long input for quota test' }), /no provider available/);
});

test('each token period vetoes an oversized hold atomically and a second release is harmless', () => {
  for (const period of ['daily', 'weekly', 'rolling']) {
    const list = [tok('daily', 1000), tok('weekly', 1000), rolling(1000), { scope: 'provider', period: 'daily', metric: 'requests', limit: 4 }];
    list.find((q) => q.metric === 'tokens' && q.period === period).limit = 50;
    const rs = rules(list, 'ceiling-' + period);
    const first = st.reserveQuota(rs, 40);
    assert.equal(st.reserveQuota(rs, 11), null);
    const last = st.reserveQuota(rs, 10);
    assert.equal(st.quotaPause(rs).kind, 'quota');
    first(); first();
    assert.equal(st.tokenRoom(rs), 40);
    last();
    assert.ok(st.quotaReport([{ rules: rs }]).every((q) => q.reserved === 0 && q.used === 0));
  }
});

test('early close, aborted signal, server failure, timeout and mid-stream error release all holds', async () => {
  const before = primary(cfg).map((q) => q.used);
  const gen = router.runChat(cfg, send('primary/ok-model'));
  await gen.next();
  assert.ok(primary(cfg).every((q) => q.reserved > 0));
  await gen.return();
  const mid = new AbortController();
  const streaming = router.runChat(cfg, send('primary/ok-model'), { signal: mid.signal });
  await streaming.next();
  mid.abort();
  assert.ok(primary(cfg).every((q) => q.reserved === 0));
  assert.equal((await streaming.next()).done, true);
  const ac = new AbortController();
  ac.abort();
  await router.collect(router.runChat(cfg, send('primary/ok-model'), { signal: ac.signal }));
  for (const id of ['err-model', 'timeout-model', 'broken-model']) {
    await assert.rejects(run(cfg, 'primary/' + id), /failed|dropped/);
    assert.ok(primary(cfg).every((q) => q.reserved === 0));
    assert.deepEqual(primary(cfg).map((q) => q.used), before);
  }
});

test('missing, partial and total-only usage are reconciled conservatively', async () => {
  const hold = { input: 12, output: 20 };
  assert.deepEqual(router.reconcileTokens(null, hold, 9, 3), { tokensIn: 9, tokensOut: 3, reported: 0, quotaTokens: 32 });
  assert.deepEqual(router.reconcileTokens({ in: 7 }, hold, 9, 25), { tokensIn: 7, tokensOut: 25, reported: 7, quotaTokens: 32 });
  assert.deepEqual(router.reconcileTokens({ total: 17 }, hold, 9, 3), { tokensIn: 9, tokensOut: 8, reported: 17, quotaTokens: 17 });
  const c = structuredClone(cfg);
  c.quota_policies.primary = [tok('daily', 30, { scope: 'model', model: 'strict-model' })];
  const answer = await run(c, 'primary/strict-model', null);
  assert.ok(answer.usage.out < 25);
  assert.equal(mock.calls.at(-1).body.max_tokens, 25);
  const [r] = primary(c);
  assert.deepEqual([r.used, r.reported, r.estimated, r.reserved], [30, 0, 30, 0]);
  await assert.rejects(run(c, 'primary/strict-model'), /busy|quota/);
});

test('rolling messages and headers select the right duration and scope, independent of policy order', () => {
  const policies = [tok('daily', 10000000), rolling(4000000, 3600), rolling(4000000)];
  const reset = instant + 123000;
  for (const [msg, h] of [
    ['Token quota exceeded for the rolling five-hour window', {}],
    ['4M tokens per 5 hours limit reached', {}],
    ['Too many requests', { 'x-ratelimit-window-tokens': '18000' }],
    ['Quota exceeded', { 'ratelimit-policy': '4000000;w=18000' }],
  ]) {
    const rs = rules(policies);
    const ledger = {};
    const err = classify(429, msg, new Headers({ ...h, 'x-ratelimit-reset-tokens': String(reset / 1000), 'retry-after': '2' }));
    assert.equal(err.windowSeconds, 18000);
    exhaust(ledger, rs, err.kind, err, instant);
    assert.equal(quotaStatus(ledger, rs[2], instant).until, reset);
    assert.equal(quotaStatus(ledger, rs[2], reset).status, 'available');
    assert.equal(quotaStatus(ledger, rs[0], instant).status, 'available');
    assert.equal(quotaStatus(ledger, rs[1], instant).status, 'available');
    const daily = classify(429, 'Daily token quota exhausted');
    exhaust(ledger, rs, daily.kind, daily, instant);
    assert.equal(quotaStatus(ledger, rs[0], reset).status, 'exhausted');
  }
  const ledger = {};
  const rs = rules([rolling(10), { ...rolling(20), scope: 'account' }]);
  const err = classify(429, 'token quota exceeded', new Headers({ 'x-quota-window': '5h', 'x-quota-scope': 'account' }));
  exhaust(ledger, rs, err.kind, err, instant);
  assert.equal(quotaStatus(ledger, rs[0], instant).status, 'available');
  assert.equal(quotaStatus(ledger, rs[1], instant).status, 'exhausted');
});

test('ambiguous reports use a finite shared hold without changing underlying quotas or promotional credits', () => {
  const rs = rules([tok('daily', 1000), rolling(400), { scope: 'account', period: 'lifetime', metric: 'credits', limit: 10 }]);
  const ledger = {};
  charge(ledger, rs, 100, instant, 100);
  const previous = structuredClone(ledger);
  const e = classify(429, 'Quota exhausted');
  exhaust(ledger, rs, e.kind, e, instant);
  for (const [id, b] of Object.entries(previous)) assert.deepEqual(ledger[id], b);
  const blocked = (time) => rs.map((q) => quotaStatus(ledger, q, time)).filter((r) => r?.kind);
  assert.equal(blocked(instant).length, 1);
  assert.equal(blocked(instant)[0].scope, 'provider');
  assert.equal(blocked(instant)[0].until, instant + 18000e3);
  assert.equal(blocked(instant + 18000e3).length, 0);
  assert.equal(quotaStatus(ledger, rs[0], instant + 18000e3).used, 100);
});

test('a successful response with zero rolling tokens pauses only the identified model window', () => {
  const policies = [tok('daily', 10000000), { ...rolling(4000000), scope: 'model' }];
  const rs = rules(policies, 'header-test');
  const until = Date.now() + 900000;
  const headers = new Headers({
    'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-window-tokens': '5h',
    'x-ratelimit-reset-tokens': new Date(until).toISOString(), 'x-quota-scope': 'model',
  });
  st.recordRateHeaders('header-test', 'a', headers, rs);
  assert.equal(st.quotaPause(rs).until, until);
  assert.equal(st.quotaPause(rs, until), null);
  const other = rules(policies, 'header-test', 'a', 'other');
  assert.equal(st.unavailableInfo('header-test', 'other', 'a', { rules: other }), null);
  assert.equal(st.quotaReport([{ rules: rs }])[0].status, 'available');
});

test('a reset countdown alone never implies a rolling duration, but an exact token limit can disambiguate', () => {
  const rs = rules([tok('daily', 10000000), rolling(4000000)]);
  const ledger = {};
  const error = classify(429, 'Token quota exhausted. Retry in 5 hours.', new Headers({
    'x-ratelimit-limit-tokens': '4000000', 'x-ratelimit-reset-tokens': String(instant + 60000),
  }));
  assert.equal(error.windowSeconds, undefined);
  exhaust(ledger, rs, error.kind, error, instant);
  assert.equal(quotaStatus(ledger, rs[0], instant).status, 'available');
  assert.equal(quotaStatus(ledger, rs[1], instant).until, instant + 60000);
});

test('a strict chain skips every affected sibling, then restores priority at the authoritative reset', async () => {
  const real = Date.now;
  let t = instant;
  Date.now = () => t;
  try {
    const start = mock.calls.length;
    assert.equal((await run(cfg, 'chain:window')).meta.provider, 'backup');
    const c = structuredClone(cfg);
    c.chains.only = { models: ['primary/ok-model'], fallback: false };
    await assert.rejects(run(c, 'chain:only'), /does not fall back/);
    assert.equal((await run(cfg, 'chain:ordered')).meta.provider, 'backup');
    assert.equal(primary(cfg).find((q) => q.period === 'rolling').until, t + 60000);
    assert.equal(primary(cfg).find((q) => q.period === 'daily').status, 'available');
    t += 60000;
    assert.equal((await run(cfg, 'chain:ordered')).meta.provider, 'primary');
    assert.deepEqual(mock.calls.slice(start).map((c) => c.url.split('/')[1]), ['primary', 'backup', 'backup', 'primary']);
  } finally { Date.now = real; }
});

test('authenticated credit recovery requires confirmation and rejects stale replays', async () => {
  const headers = { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' };
  const post = (body, auth = true) => fetch(base + '/admin/api/quotas/replenish', {
    method: 'POST', headers: auth ? headers : {}, body: JSON.stringify(body),
  });
  const usage = async () => (await (await fetch(base + '/admin/api/usage', { headers })).json()).quotas;
  assert.equal((await run(cfg, 'chain:promo')).meta.provider, 'trial');
  assert.equal((await run(cfg, 'chain:promo')).meta.provider, 'backup');
  const previous = await usage();
  const row = previous.find((q) => q.provider === 'trial');
  const body = { id: row.id, version: row.version, confirm: true };
  assert.equal((await post(body, false)).status, 401);
  assert.equal((await post({ ...body, confirm: false })).status, 400);
  assert.equal((await post({ ...body, id: 'unknown' })).status, 404);
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 409);
  const current = await usage();
  assert.deepEqual(current.filter((q) => q.provider !== 'trial'), previous.filter((q) => q.provider !== 'trial'));
  const restored = current.find((q) => q.provider === 'trial');
  assert.equal(restored.used, 0);
  assert.equal(restored.adjustments[0].used_before, 1);
  assert.equal((await run(cfg, 'chain:promo')).meta.provider, 'trial');
  assert.equal((await post(body)).status, 409);
});

test('reported lifetime credit adjustment survives reload and affects only one account and policy', async () => {
  const policies = [{ scope: 'account', period: 'lifetime', metric: 'credits', limit: 5 }, tok('daily', 100)];
  const a = rules(policies, 'credits', 'a');
  const b = rules(policies, 'credits', 'b');
  const targets = [{ rules: a }, { rules: b }];
  st.recordSuccess('credits', 'm', 'a', { rules: a, tokensIn: 5, reported: 5 });
  for (const rs of [a, b]) st.recordFailure('credits', 'm', rs[0].subject, 'credits', { rules: rs });
  st.resetCooldowns();
  const before = st.quotaReport(targets);
  const row = before.find((q) => q.subject === 'a');
  assert.equal(row.until, null);
  const adjustment = st.replenishCredits(targets, { id: row.id, version: row.version, confirm: true });
  assert.ok(adjustment.provider_blocked);
  assert.equal(adjustment.used_before, 1);
  const fresh = await import('../src/state.js?promo-restart');
  fresh.loadState();
  assert.equal(fresh.quotaPause(a), null);
  assert.equal(fresh.quotaPause(b).kind, 'credits');
  const after = fresh.quotaReport(targets);
  assert.deepEqual(after.find((q) => q.id === row.id).adjustments, [adjustment]);
  assert.deepEqual(after.filter((q) => q.id !== row.id), before.filter((q) => q.id !== row.id));
});

test('Phase 1 counters, samples, anonymous credit blocks and config survive migration without invented provenance', async () => {
  const { PATHS, loadConfig } = await import('../src/config.js');
  const saved = fs.readFileSync(PATHS.config);
  const original = fs.existsSync(PATHS.state) && fs.readFileSync(PATHS.state);
  const rs = rules([tok('daily', 100), rolling(50)], 'legacy');
  const promo = rs.find((r) => r.period === 'lifetime');
  const end = Date.now() + 60000;
  try {
    fs.writeFileSync(PATHS.config, JSON.stringify({ api_key: 'mock', providers: {} }));
    assert.deepEqual(loadConfig().quota_policies, {});
    fs.writeFileSync(PATHS.state, JSON.stringify({ quotas: {
      [rs[0].id]: { reset_at: end, used: 24 },
      [rs[1].id]: { samples: [[end, 24]] },
      [promo.id]: { kind: 'credits', blocked_until: null },
    } }));
    const old = await import('../src/state.js?legacy');
    old.loadState();
    const rows = () => old.quotaReport([{ rules: rs }]);
    assert.ok(rows().filter((q) => q.metric === 'tokens').every((q) => q.unattributed === 24 && q.reported === 0));
    const credit = rows().find((q) => q.metric === 'credits');
    old.replenishCredits([{ rules: rs }], { id: credit.id, version: credit.version, confirm: true });
    old.recordSuccess('legacy', 'm', 'a', { rules: rs, tokensIn: 10, reported: 7 });
    const release = old.reserveQuota(rs, 10);
    assert.equal(old.tokenRoom(rs), 6);
    old.saveState();
    release();
    const fresh = await import('../src/state.js?migrated');
    fresh.loadState();
    assert.equal(fresh.tokenRoom(rs), 16);
    const migrated = fresh.quotaReport([{ rules: rs }]);
    for (const r of migrated.filter((q) => q.metric === 'tokens')) {
      assert.deepEqual([r.used, r.unattributed, r.reported, r.estimated, r.reserved], [34, 24, 7, 3, 0]);
    }
    assert.equal(migrated.find((q) => q.metric === 'credits').adjustments.length, 1);
  } finally {
    fs.writeFileSync(PATHS.config, saved);
    if (original) fs.writeFileSync(PATHS.state, original);
  }
});
