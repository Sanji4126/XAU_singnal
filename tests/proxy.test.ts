import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectSystemProxy, parseWindowsProxyReg } from '../src/proxy.ts';

describe('proxy detection', () => {
  it('parses Windows Registry ProxyEnable=1 and simple host:port', () => {
    const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:1081
`;
    assert.equal(parseWindowsProxyReg(sample), 'http://127.0.0.1:1081');
  });

  it('parses Windows Registry per-protocol ProxyServer and disabled ProxyEnable', () => {
    const disabled = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:1081
`;
    assert.equal(parseWindowsProxyReg(disabled), null);

    const perProto = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443
`;
    assert.equal(parseWindowsProxyReg(perProto), 'http://127.0.0.1:8443');
  });

  it('prefers HTTPS_PROXY / HTTP_PROXY env vars and skips registry on non-win32', () => {
    assert.equal(detectSystemProxy({ HTTPS_PROXY: '127.0.0.1:1081' }, 'linux'), 'http://127.0.0.1:1081');
    assert.equal(detectSystemProxy({ http_proxy: 'http://localhost:8888' }, 'linux'), 'http://localhost:8888');
    assert.equal(detectSystemProxy({}, 'linux'), null);
  });
});
