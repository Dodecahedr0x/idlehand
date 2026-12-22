import { configFromEnv } from './config.ts';
import { createApp } from './app.ts';
import { Store } from './db.ts';
import { RealGitHubClient } from './github.ts';

const config = configFromEnv();
const store = new Store(config.dbPath, config.sessionSecret);
const github = new RealGitHubClient(config.githubClientId, config.githubClientSecret);
const app = createApp({ config, store, github });

const server = Bun.serve({ hostname: '0.0.0.0', port: config.port, fetch: app.fetch });
console.log(`[idlehand] listening on http://localhost:${server.port}  (BASE_URL=${config.baseUrl}${config.devLogin ? ', dev login ON' : ''}${config.devRepos.length ? `, preloaded ${config.devRepos.join(', ')}` : ''})`);
