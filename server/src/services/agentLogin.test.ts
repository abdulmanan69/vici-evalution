import { describe, expect, it } from 'vitest';
import { checkDialerPassword, sameSecret } from './agentLogin.js';

describe('checkDialerPassword', () => {
  it('accepts the right password of an active dialer user', () => {
    expect(checkDialerPassword({ pass: 'S3cret!', active: 'Y' }, 'S3cret!')).toBe('ok');
  });
  it('refuses a wrong password, a different case, or extra characters', () => {
    expect(checkDialerPassword({ pass: 'S3cret!', active: 'Y' }, 's3cret!')).toBe('wrong');
    expect(checkDialerPassword({ pass: 'S3cret!', active: 'Y' }, 'S3cret!x')).toBe('wrong');
    expect(checkDialerPassword({ pass: 'S3cret!', active: 'Y' }, '')).toBe('wrong');
  });
  it('refuses an inactive or missing dialer user', () => {
    expect(checkDialerPassword({ pass: 'S3cret!', active: 'N' }, 'S3cret!')).toBe('wrong');
    expect(checkDialerPassword(null, 'S3cret!')).toBe('wrong');
  });
  it('never matches an empty stored password', () => {
    expect(checkDialerPassword({ pass: '', active: 'Y' }, '')).toBe('wrong');
    expect(checkDialerPassword({ pass: null, active: 'Y' }, '')).toBe('wrong');
  });
});

describe('sameSecret', () => {
  it('compares by value', () => {
    expect(sameSecret('abc', 'abc')).toBe(true);
    expect(sameSecret('abc', 'abd')).toBe(false);
    expect(sameSecret('abc', 'abcd')).toBe(false);
  });
});
