// Allowances use state.json's existing lifecycle. Only scoped counters, reset
// timestamps and rolling token samples are persisted, never keys or account IDs.
import { sha1 } from './util.js';

const DAY = 86400e3;
const fields = new Set(['scope', 'model', 'metric', 'period', 'limit', 'reset_utc', 'reset_day', 'window_seconds', 'credits_per_request']);

export function validateQuotas(policies) {
  if (!policies || typeof policies !== 'object' || Array.isArray(policies)) throw new Error('quota_policies must be an object');
  for (const [slug, list] of Object.entries(policies)) {
    const invalid = (why) => { throw new Error('Invalid quota_policies for ' + slug + ' (' + why + ')'); };
    if (!Array.isArray(list)) invalid('expected an array');
    const seen = new Set();
    for (const q of list) {
      if (!q || Object.keys(q).some((k) => !fields.has(k))) invalid('unknown field');
      if (!['provider', 'account', 'model'].includes(q.scope)) invalid('scope');
      if (q.model !== undefined && (q.scope !== 'model' || typeof q.model !== 'string' || !q.model.trim())) invalid('model');
      if (!['requests', 'tokens', 'credits'].includes(q.metric)) invalid('metric');
      if (!['daily', 'weekly', 'rolling', 'lifetime'].includes(q.period)) invalid('period');
      if (!Number.isFinite(q.limit) || q.limit <= 0 || (q.metric !== 'credits' && !Number.isSafeInteger(q.limit))) invalid('limit');
      if (q.period === 'rolling') {
        if (q.metric !== 'tokens' || !Number.isSafeInteger(q.window_seconds) || q.window_seconds <= 0 || q.window_seconds > 365 * 86400) invalid('rolling tokens require window_seconds from 1 to 31536000');
      } else if (q.window_seconds !== undefined) invalid('window_seconds requires rolling');
      if (q.reset_utc !== undefined && (!['daily', 'weekly'].includes(q.period) || typeof q.reset_utc !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(q.reset_utc))) invalid('reset_utc must be HH:MM for a calendar period');
      if (q.reset_day !== undefined && (q.period !== 'weekly' || !Number.isInteger(q.reset_day) || q.reset_day < 0 || q.reset_day > 6)) invalid('reset_day');
      if (q.credits_per_request !== undefined && (q.metric !== 'credits' || !Number.isFinite(q.credits_per_request) || q.credits_per_request <= 0)) invalid('credits_per_request');
      const id = identity(q);
      if (seen.has(id)) invalid('duplicate allowance');
      seen.add(id);
    }
  }
}

// Changing only a ceiling must not grant a fresh allowance.
function identity(q) {
  return [q.scope, q.model, q.metric, q.period, q.window_seconds, q.reset_utc || '00:00', q.reset_day ?? 1].join('|');
}

export function nextReset(q, now) {
  if (q.period === 'lifetime') return null;
  if (q.period === 'rolling') return now + q.window_seconds * 1000;
  const [h, m] = (q.reset_utc || '00:00').split(':').map(Number);
  let reset = Math.floor(now / DAY) * DAY + (h * 60 + m) * 60000;
  if (reset <= now) reset += DAY;
  if (q.period === 'weekly') reset += ((q.reset_day ?? 1) - new Date(reset).getUTCDay() + 7) % 7 * DAY;
  return reset;
}

// With no matching policy, remember a reported limit conservatively for
// this model. Credits are account-wide and never refill automatically.
const defaults = [
  { scope: 'model', period: 'daily' },
  { scope: 'model', period: 'weekly' },
  { scope: 'account', period: 'lifetime', metric: 'credits' },
];

export function quotaRules(p, m, key, policies = {}, accountId = null) {
  const account = key.quota_group || accountId;
  const group = account ? sha1(account).slice(0, 16) : key.id;
  const configured = Object.hasOwn(policies, p) ? policies[p].filter((q) => !q.model || q.model === m) : [];
  return [...configured, ...defaults].map((q) => {
    const subject = q.scope === 'account' ? group : q.scope === 'model' ? m : null;
    const id = JSON.stringify([p, subject, identity(q), Boolean(q.limit)]);
    return { ...q, id, subject, provider: p };
  });
}

export function charge(ledger, rules, tokens, now) {
  for (const q of rules) {
    if (!q.limit) continue;
    const b = ledger[q.id] ||= {};
    const n = q.metric === 'tokens' ? tokens : q.metric === 'credits' ? q.credits_per_request ?? 1 : 1;
    if (q.period === 'rolling') {
      const samples = b.samples ||= [];
      if (n > 0) samples.push([nextReset(q, now), n]);
    } else {
      if (!b.used || (b.reset_at !== null && b.reset_at <= now)) {
        b.used = 0;
        b.reset_at = nextReset(q, now);
      }
      b.used = Number((b.used + n).toPrecision(15));
    }
  }
}

export function exhaust(ledger, rules, kind, { retryAfterMs, period, metric }, now) {
  const matches = rules.filter((q) => q.limit && (!period || period === q.period) &&
    (kind === 'credits' ? q.metric === 'credits' : q.metric !== 'credits' && (!metric || metric === q.metric)));
  const q = matches.find((r) => r.model) || matches[0] ||
    rules.find((r) => !r.limit && r.period === (kind === 'credits' ? 'lifetime' : period === 'weekly' ? 'weekly' : 'daily'));
  const b = ledger[q.id] ||= {};
  const until = q.period !== 'lifetime' && retryAfterMs > 0 ? now + retryAfterMs : nextReset(q, now);
  b.blocked_until = until === null ? null : Math.max(b.blocked_until || 0, until);
  b.kind = kind;
}

// A rolling window can require several samples to expire before it has room.
export function quotaStatus(ledger, q, now, pending = 0) {
  const b = ledger[q.id];
  const reported = b?.blocked_until === null || b?.blocked_until > now;
  if (!q.limit && !reported) return null;
  let used = 0;
  let reset = nextReset(q, now);
  if (q.period === 'rolling') {
    const samples = b?.samples || [];
    for (const [end, n] of samples) if (end > now) used += n;
    let remaining = used;
    reset = null;
    for (const [end, n] of samples) {
      if (end <= now) continue;
      reset = end;
      remaining -= n;
      if (remaining < q.limit) break;
    }
  } else if (b?.reset_at === null || b?.reset_at > now) used = b.used;
  const cost = q.metric === 'credits' ? q.credits_per_request ?? 1 : q.metric === 'requests' ? 1 : 0;
  const full = (n) => cost ? Number((used + (n + 1) * cost).toPrecision(15)) > q.limit : used >= q.limit;
  const exhausted = q.limit && full(0);
  const reserved = pending > 0 && !reported && !exhausted && q.limit && full(pending);
  const blocked = Boolean(reported || exhausted || reserved);
  const kind = reported ? b.kind : q.metric === 'credits' ? 'credits' : 'quota';
  const label = [q.period, q.metric || 'quota'].join(' ');
  const reason = reported ? 'provider reported ' + label + ' exhaustion' : reserved ? 'allowance reserved by active requests' : label + ' allowance exhausted';
  const until = reported ? b.blocked_until : reset;
  return {
    provider: q.provider, scope: q.scope, subject: q.subject, period: q.period, metric: q.metric,
    window_seconds: q.window_seconds, limit: q.limit, used, reset_at: reset,
    status: !blocked ? 'available' : reserved ? 'pending' : 'exhausted',
    kind: blocked ? kind : null, reason: blocked ? reason : null,
    until: !blocked || reserved || until === null ? null : exhausted ? Math.max(reset, until) : until,
  };
}

export function pruneQuotas(ledger, now) {
  for (const [id, b] of Object.entries(ledger)) {
    if (b.samples) b.samples = b.samples.filter(([end]) => end > now);
    if (b.samples?.length || b.reset_at === null || b.reset_at > now || b.blocked_until === null || b.blocked_until > now) continue;
    delete ledger[id];
  }
}
