import { describe, expect, it } from 'bun:test';

import { parseWebuiPublicUrl, webOAuthCallbackUrl, webOAuthNotConfiguredMessage } from '../oauth-redirect';

describe('parseWebuiPublicUrl (CRAFT_WEBUI_PUBLIC_URL)', () => {
  it('accepts an https origin, normalized', () => {
    expect(parseWebuiPublicUrl('https://webui.example.com')).toBe('https://webui.example.com');
    expect(parseWebuiPublicUrl(' https://WebUI.Example.com/ ')).toBe('https://webui.example.com');
    expect(parseWebuiPublicUrl('https://webui.example.com:443')).toBe('https://webui.example.com');
    expect(parseWebuiPublicUrl('https://host.example.ts.net:8443')).toBe('https://host.example.ts.net:8443');
  });

  it('accepts plain http only on loopback (local development)', () => {
    expect(parseWebuiPublicUrl('http://localhost:9100')).toBe('http://localhost:9100');
    expect(parseWebuiPublicUrl('http://127.0.0.1:9100')).toBe('http://127.0.0.1:9100');
    expect(parseWebuiPublicUrl('http://[::1]:9100')).toBe('http://[::1]:9100');
  });

  it('is unset when empty', () => {
    expect(parseWebuiPublicUrl(undefined)).toBeUndefined();
    expect(parseWebuiPublicUrl('')).toBeUndefined();
    expect(parseWebuiPublicUrl('  ')).toBeUndefined();
  });

  it('refuses anything that is not an https origin', () => {
    for (const value of [
      'http://webui.example.com',
      'http://192.168.1.1:9100',
      'https://webui.example.com/app',
      'https://webui.example.com/?x=1',
      'https://user:pass@webui.example.com',
      'https://*.example.com',
      'webui.example.com',
      'ftp://webui.example.com',
      'javascript:alert(1)',
    ]) {
      expect(() => parseWebuiPublicUrl(value)).toThrow();
    }
  });
});

describe('Web UI OAuth redirect URI', () => {
  it('is the public origin plus /api/oauth/callback', () => {
    expect(webOAuthCallbackUrl('https://webui.example.com')).toBe('https://webui.example.com/api/oauth/callback');
  });

  it('the not-configured message names the setting and the exact URI to register', () => {
    expect(webOAuthNotConfiguredMessage('https://webui.example.com/api/oauth/callback')).toBe(
      "Web UI sign-in needs the server's public HTTPS address. Set CRAFT_WEBUI_PUBLIC_URL (or MUSKEG_WEBUI_PUBLIC_URL) " +
      'to https://webui.example.com on the server, restart it, and register https://webui.example.com/api/oauth/callback ' +
      "as a redirect URI in this source's OAuth app.",
    );
    // Without a usable https page origin, a placeholder
    expect(webOAuthNotConfiguredMessage('http://192.168.1.1:9100/api/oauth/callback')).toContain('https://webui.example.com/api/oauth/callback');
    expect(webOAuthNotConfiguredMessage('not a url')).toContain('https://webui.example.com/api/oauth/callback');
  });
});
