import { execFileSync, spawnSync } from 'node:child_process';

export function parseWindowsProxyReg(output: string): string | null {
  const enableMatch = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(output);
  if (!enableMatch) return null;
  const enabled = Number(enableMatch[1]);
  if (!enabled) return null;

  const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(output);
  if (!serverMatch) return null;
  let raw = serverMatch[1].trim();
  if (!raw) return null;

  // Handle per-protocol format: "http=127.0.0.1:1081;https=127.0.0.1:1081"
  if (raw.includes('=')) {
    const parts = raw.split(';').map((p) => p.trim());
    const https = parts.find((p) => /^https=/i.test(p));
    const http = parts.find((p) => /^http=/i.test(p));
    const pick = https ?? http;
    if (!pick) return null;
    raw = pick.slice(pick.indexOf('=') + 1).trim();
  }
  if (!raw) return null;
  return /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
}

export function detectSystemProxy(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): string | null {
  const fromEnv = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (fromEnv && fromEnv.trim()) {
    const v = fromEnv.trim();
    return /^[a-z]+:\/\//i.test(v) ? v : `http://${v}`;
  }
  if (platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true },
    );
    return parseWindowsProxyReg(out);
  } catch {
    return null;
  }
}

/**
 * Node 24's built-in fetch only reads HTTPS_PROXY/HTTP_PROXY when NODE_USE_ENV_PROXY=1
 * is set BEFORE Node starts. If a proxy is active and NODE_USE_ENV_PROXY isn't set yet,
 * relaunch once with NODE_USE_ENV_PROXY=1 so all fetch() calls work behind a VPN/proxy.
 */
export function ensureNodeProxyRelaunch(envFileValues: Record<string, string> = {}): void {
  if (process.env.NODE_USE_ENV_PROXY === '1' || process.env._XAU_PROXY_BOOTED === '1') return;
  const mergedEnv: Record<string, string | undefined> = { ...envFileValues, ...process.env };
  const proxy = detectSystemProxy(mergedEnv);
  if (!proxy) return;

  console.log(`[proxy] Using system/env proxy ${proxy}`);
  const res = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: mergedEnv.HTTPS_PROXY ?? mergedEnv.https_proxy ?? proxy,
      HTTP_PROXY: mergedEnv.HTTP_PROXY ?? mergedEnv.http_proxy ?? proxy,
      NO_PROXY: mergedEnv.NO_PROXY ?? 'localhost,127.0.0.1',
      _XAU_PROXY_BOOTED: '1',
    },
  });
  process.exit(res.status ?? 0);
}
