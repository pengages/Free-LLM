// Mock-only acceptance fixture. Never load an installed router's config.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-provider.js';

export async function startSandbox(home, port = 0) {
  if (!home || !path.isAbsolute(home)) throw new Error('Set FREE_LLM_HOME to a new absolute directory.');
  fs.mkdirSync(home); // refuse even an empty pre-existing directory
  for (const name of Object.keys(process.env)) if (name.startsWith('FREE_LLM_')) delete process.env[name];
  process.env.FREE_LLM_HOME = home;
  process.env.FREE_LLM_NO_ENV_IMPORT = '1';
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.CODEX_HOME = path.join(home, '.codex');
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  const provider = (slug, models) => ({
    slug, name: slug, type: 'API', openai_base_url: 'http://127.0.0.1:' + mock.port + '/' + slug + '/v1',
    models: models.map((id) => ({ id, name: id, key: id, kind: id === 'emb-model' ? 'embedding' : 'chat' })),
  });
  const catalog = () => ({ schema_version: 2, providers: [
    provider('primary', ['ok-model', 'strict-model', 'window-model', 'err-model', 'broken-model', 'timeout-model', 'emb-model']),
    provider('backup', ['ok-model']), provider('trial', ['ok-model']),
  ] });
  const mock = await startMock(catalog);
  const { loadConfig, addKey, saveConfig, PATHS } = await import('../src/config.js');
  const cfg = loadConfig();
  cfg.host = '127.0.0.1';
  cfg.port = port;
  cfg.proxy = 'direct';
  cfg.catalog.url = 'http://127.0.0.1:' + mock.port + '/catalog.json';
  cfg.fallback_to_auto = false;
  cfg.chains = {
    ordered: { models: ['primary/ok-model', 'backup/ok-model'], fallback: false },
    window: { models: ['primary/window-model', 'primary/ok-model', 'backup/ok-model'], fallback: false },
    promo: { models: ['trial/ok-model', 'backup/ok-model'], fallback: false },
  };
  cfg.quota_policies = {
    primary: [
      { scope: 'provider', period: 'daily', metric: 'tokens', limit: 10000000 },
      { scope: 'provider', period: 'rolling', metric: 'tokens', window_seconds: 18000, limit: 4000000 },
      { scope: 'account', period: 'weekly', metric: 'tokens', limit: 20000000 },
    ],
    trial: [{ scope: 'account', period: 'lifetime', metric: 'credits', limit: 1 }],
  };
  for (const p of catalog().providers) addKey(cfg, p.slug, 'good');
  saveConfig(cfg);
  fs.writeFileSync(PATHS.catalog, JSON.stringify(catalog()));
  const { startServer } = await import('../src/server.js');
  const started = await startServer({ quiet: true });
  return { ...started, mock, base: 'http://127.0.0.1:' + started.server.address().port };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Guard the standalone process against accidental external catalog refreshes.
  const original = globalThis.fetch;
  globalThis.fetch = (url, ...args) => {
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('Mock instance accepts loopback URLs only');
    return original(url, ...args);
  };
  const { base } = await startSandbox(process.env.FREE_LLM_HOME, 4001);
  console.log('Mock router ready at ' + base + '/#activity');
}
