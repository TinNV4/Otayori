// Cross-platform replacement for `NODE_USE_ENV_PROXY=1 <cmd>` in package.json (cmd.exe on Windows can't parse it).
// When HTTPS_PROXY/HTTP_PROXY is set and Node's built-in proxy support is off, re-run this same process with
// NODE_USE_ENV_PROXY=1 (Node only reads it at startup). No proxy configured → does nothing.
import { spawnSync } from 'child_process';

export function ensureEnvProxy() {
  const e = process.env;
  const proxy = e.HTTPS_PROXY || e.https_proxy || e.HTTP_PROXY || e.http_proxy;
  if (!proxy || e.NODE_USE_ENV_PROXY) return;
  const r = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...e, NODE_USE_ENV_PROXY: '1', NODE_NO_WARNINGS: e.NODE_NO_WARNINGS ?? '1' },
  });
  process.exit(r.status ?? 1);
}
