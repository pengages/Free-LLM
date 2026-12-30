// Allowances use state.json's existing lifecycle. Only scoped counters, reset
// timestamps and rolling token samples are persisted, never keys or account IDs.
import { sha1, parseDuration } from './util.js';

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
  // Temporary holds for reports that do not uniquely identify a policy.
  ...['provider', 'account', 'model'].map((scope) => ({ scope, period: 'unknown' })),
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

// Old samples have only [expiry, total]. Keep their source unknown until
// they fall out of the window. New samples append reported and estimated.
export function charge(ledger, rules, tokens, now, reported = 0) {
  for (const q of rules) {
    if (!q.limit) continue;
    const b = ledger[q.id] ||= {};
    const n = q.metric === 'tokens' ? tokens : q.metric === 'credits' ? q.credits_per_request ?? 1 : 1;
    if (q.period === 'rolling') {
      const samples = b.samples ||= [];
      if (n > 0) samples.push([nextReset(q, now), n, reported, tokens - reported]);
    } else {
      if (!b.used || (b.reset_at !== null && b.reset_at <= now)) {
        b.used = 0;
        b.reset_at = nextReset(q, now);
        if (q.metric === 'tokens') b.reported = b.estimated = 0;
      }
      b.used = Number((b.used + n).toPrecision(15));
      if (q.metric === 'tokens') {
        b.reported = (b.reported || 0) + reported;
        b.estimated = (b.estimated || 0) + tokens - reported;
      }
    }
  }
}

// A reset countdown is not the window length. Only use durations anchored
// to a window description, a quota period or an explicit window header.
export function quotaHints(message, headers, metric) {
  const get = (key) => headers?.get?.(key);
  const namedScope = (get('x-quota-scope') || get('x-ratelimit-scope') || message.match(/\b(provider|account|model)(?:-wide|[ _-](?:level|quota|limit))\b/i)?.[1])?.toLowerCase();
  const scope = ['model', 'account', 'provider'].includes(namedScope) ? namedScope : undefined;
  const policy = get('ratelimit-policy') || get('x-ratelimit-policy');
  const header = get('x-quota-window-seconds') || get('x-ratelimit-window-seconds') ||
    get('x-quota-window') || get('x-ratelimit-window-tokens') || get('x-ratelimit-window') ||
    (!policy?.includes(',') && policy?.match(/\bw=(\d+)/i)?.[1]);
  const text = [message, get('x-quota-period'), get('x-ratelimit-period'), header].join(' ')
    .toLowerCase().replace(/\bfive\b/g, '5').replace(/[-_]/g, ' ');
  const duration = text.match(/(?:rolling|last|per|every|window(?: of)?)\s+(\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|s))\b/)?.[1] ||
    text.match(/\b(\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|s))\s+(?:rolling\s+)?(?:window|tokens? (?:limit|quota|allowance)|quota|limit)\b/)?.[1];
  const seconds = parseDuration(duration || header) / 1000;
  const rolling = /\brolling\b/.test(text) || seconds > 60 || (seconds > 0 && get('x-quota-window'));
  const windowSeconds = rolling && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 365 * 86400 ? seconds : undefined;
  const reset = get('x-quota-reset') || get('x-ratelimit-reset-' + (metric || (rolling ? 'tokens' : 'requests'))) ||
    get('x-ratelimit-reset') || get('ratelimit-reset');
  let resetAt;
  if (reset && /^\d{10}$|^\d{13}$/.test(reset)) resetAt = Number(reset) * (reset.length === 10 ? 1000 : 1);
  else if (reset && /^(?:\d{4}-\d\d-\d\d[T ]|[a-z]{3},)/i.test(reset)) resetAt = Date.parse(reset);
  const limit = Number(get('x-ratelimit-limit-tokens'));
  const tokenLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
  return { scope, rolling: Boolean(rolling), windowSeconds, tokenLimit, resetAt: Number.isFinite(resetAt) ? resetAt : undefined };
}

export function exhaust(ledger, rules, kind, { retryAfterMs, resetAt, period, metric, windowSeconds, scope, tokenLimit }, now) {
  let matches = rules.filter((q) => q.limit && (!period || period === q.period) &&
    (!scope || scope === q.scope) && (!windowSeconds || q.window_seconds === windowSeconds) &&
    (kind === 'credits' ? q.metric === 'credits' : q.metric !== 'credits' && q.period !== 'lifetime' && (!metric || metric === q.metric)));
  if (matches.length > 1 && metric === 'tokens' && tokenLimit) {
    const exact = matches.filter((q) => q.limit === tokenLimit);
    if (exact.length) matches = exact;
  }
  let q = matches.length === 1 ? matches[0] : null;
  let fallback;
  if (!q && kind === 'credits') q = rules.find((r) => !r.limit && r.period === 'lifetime');
  if (!q && !matches.length && period !== 'rolling' && (!scope || scope === 'model')) {
    q = rules.find((r) => !r.limit && r.period === (period === 'weekly' ? 'weekly' : 'daily'));
  }
  if (!q) {
    // Don't arbitrarily exhaust the first policy or mark every allowance.
    // Re-evaluate at the earliest plausible reset, keeping local usage intact.
    const common = matches.length && matches.every((r) => r.scope === matches[0].scope) ? matches[0].scope : 'model';
    const target = ['model', 'account', 'provider'].includes(scope) ? scope : common;
    q = rules.find((r) => !r.limit && r.period === 'unknown' && r.scope === target);
    fallback = matches.length ? Math.min(...matches.map((r) => nextReset(r, now))) :
      period === 'rolling' ? now + (windowSeconds || 300) * 1000 : nextReset({ period }, now);
  }
  const b = ledger[q.id] ||= {};
  const timed = resetAt > now ? resetAt : retryAfterMs > 0 ? now + retryAfterMs : fallback;
  const until = q.period === 'lifetime' ? null : timed ?? nextReset(q, now);
  b.blocked_until = until === null ? null : Math.max(b.blocked_until || 0, until);
  b.reported_at = now;
  if (q.period === 'unknown') {
    b.period = period || 'unknown';
    b.metric = metric;
    b.window_seconds = windowSeconds;
  }
  b.kind = kind;
}

// A rolling window can require several samples to expire before it has room.
export function quotaStatus(ledger, q, now, pending = 0) {
  const b = ledger[q.id];
  const reported = b?.blocked_until === null || b?.blocked_until > now;
  if (!q.limit && !reported && !b?.adjustments) return null;
  let used = 0;
  let providerTokens = 0;
  let estimated = 0;
  let reset = nextReset(q, now);
  if (q.period === 'rolling') {
    const samples = b?.samples || [];
    for (const [end, n, actual = 0, estimate = 0] of samples) {
      if (end <= now) continue;
      used += n;
      providerTokens += actual;
      estimated += estimate;
    }
    let remaining = used;
    reset = null;
    for (const [end, n] of samples) {
      if (end <= now) continue;
      reset = end;
      remaining -= n;
      if (remaining < q.limit) break;
    }
  } else if (b?.reset_at === null || b?.reset_at > now) {
    used = b.used || 0;
    providerTokens = b.reported || 0;
    estimated = b.estimated || 0;
  }
  const cost = q.metric === 'credits' ? q.credits_per_request ?? 1 : 1;
  const reserved = Number((pending * cost).toPrecision(15));
  const exhausted = q.limit && Number((used + cost).toPrecision(15)) > q.limit;
  const held = reserved > 0 && !reported && !exhausted && Number((used + reserved + cost).toPrecision(15)) > q.limit;
  const blocked = Boolean(reported || exhausted || held);
  const kind = reported ? b.kind : q.metric === 'credits' ? 'credits' : 'quota';
  const label = [b?.period || q.period, b?.metric || q.metric || 'quota'].join(' ');
  const reason = reported ? 'provider reported ' + label + ' exhaustion' : held ? 'allowance reserved by active requests' : label + ' allowance exhausted';
  const until = reported ? b.blocked_until : reset;
  return {
    provider: q.provider, scope: q.scope, subject: q.subject, period: b?.period || q.period, metric: b?.metric || q.metric,
    window_seconds: b?.window_seconds || q.window_seconds, limit: q.limit, used, reserved, reset_at: reported ? until : reset,
    ...(q.metric === 'tokens' && { reported: providerTokens, estimated, unattributed: used - providerTokens - estimated }),
    status: !blocked ? 'available' : held ? 'pending' : 'exhausted',
    kind: blocked ? kind : null, reason: blocked ? reason : null,
    until: !blocked || held || until === null ? null : exhausted ? Math.max(reset, until) : until,
  };
}

export function pruneQuotas(ledger, now) {
  for (const [id, b] of Object.entries(ledger)) {
    if (b.samples) b.samples = b.samples.filter(([end]) => end > now);
    if (b.adjustments || b.samples?.length || b.reset_at === null || b.reset_at > now || b.blocked_until === null || b.blocked_until > now) continue;
    delete ledger[id];
  }
}
