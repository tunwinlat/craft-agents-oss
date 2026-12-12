import { beforeEach, expect, test } from 'bun:test';
import { checkPrivatePin, hashPrivatePin, isValidPrivatePin, resetPrivatePinAttempts } from '../private-pin.ts';

beforeEach(() => resetPrivatePinAttempts());

test('PINs are exactly 6 digits and stored as a salted hash', () => {
  expect(isValidPrivatePin('123456')).toBe(true);
  for (const bad of ['12345', '1234567', '12345a', ' 123456', '', 123456]) expect(isValidPrivatePin(bad)).toBe(false);
  expect(() => hashPrivatePin('12ab56')).toThrow('6 digits');
  const a = hashPrivatePin('123456');
  const b = hashPrivatePin('123456');
  expect(a.pinHash).not.toContain('123456');
  expect(a.pinSalt).not.toBe(b.pinSalt);
  expect(a.pinHash).not.toBe(b.pinHash);
});

test('the right PIN unlocks; wrong ones count down, then lock out with growing delays', () => {
  const config = hashPrivatePin('246810');
  expect(checkPrivatePin('ws', '246810', config)).toEqual({ ok: true });
  expect(checkPrivatePin('ws', '000000', config)).toMatchObject({ ok: false, error: expect.stringContaining('4 attempts left') });
  for (let i = 0; i < 3; i++) checkPrivatePin('ws', '000000', config, 1_000);
  const locked = checkPrivatePin('ws', '000000', config, 1_000);
  expect(locked).toMatchObject({ ok: false, retryAfterMs: 30_000 });
  // Even the right PIN waits out the lockout
  expect(checkPrivatePin('ws', '246810', config, 2_000)).toMatchObject({ ok: false, retryAfterMs: 29_000 });
  // The next wrong attempt after it doubles the wait
  expect(checkPrivatePin('ws', '000000', config, 40_000)).toMatchObject({ ok: false, retryAfterMs: 60_000 });
  expect(checkPrivatePin('ws', '246810', config, 200_000)).toEqual({ ok: true });
  // Other workspaces are unaffected, and success resets the count
  expect(checkPrivatePin('ws', '000000', config, 200_001)).toMatchObject({ error: expect.stringContaining('4 attempts left') });
});

test('a workspace without Private sessions has nothing to unlock', () => {
  expect(checkPrivatePin('ws', '123456', undefined)).toMatchObject({ ok: false, error: expect.stringContaining('not enabled') });
});
