import { describe, expect, test } from 'bun:test';
import { PAGES_PROTOCOL, PAGES_PROTOCOLS, PAGES_PROTOCOL_LEGACY, isPagesProtocol } from './protocol.ts';

describe('pages protocol identifiers', () => {
  test('current is muskeg-pages/v1, legacy is craft-pages/v1', () => {
    expect(PAGES_PROTOCOL).toBe('muskeg-pages/v1');
    expect(PAGES_PROTOCOL_LEGACY).toBe('craft-pages/v1');
    expect([...PAGES_PROTOCOLS]).toEqual(['muskeg-pages/v1', 'craft-pages/v1']);
  });

  test('isPagesProtocol is an exact match on the closed set', () => {
    expect(isPagesProtocol('muskeg-pages/v1')).toBe(true);
    expect(isPagesProtocol('craft-pages/v1')).toBe(true);
    for (const bad of ['craft-pages/v0', 'muskeg-pages/v2', 'Muskeg-Pages/v1', ' muskeg-pages/v1', 'craft-pages/v1\n', 'craft-pages-design/v1', '', null, undefined, 1, {}, ['craft-pages/v1']]) {
      expect(isPagesProtocol(bad)).toBe(false);
    }
  });
});
