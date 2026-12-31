import { closeSync, mkdtempSync, mkdirSync, openSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parsePasswordFdFromArgv, readPasswordFromFd, resolveCliPassword } from '../../src/cli/password.js';

describe('resolveCliPassword', () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'jinn-pw-test-'));
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  function writePasswordFile(value: string, dirName = '.jinn-client'): void {
    const dir = join(fakeHome, dirName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keystore-password'), value, { mode: 0o600 });
  }

  it('returns env password when set', () => {
    const r = resolveCliPassword([], { HOME: fakeHome, JINN_PASSWORD: 'secret' }, {});
    expect(r).toMatchObject({ ok: true, password: 'secret', source: 'env' });
  });

  it('prefers env over the keystore-password file', () => {
    writePasswordFile('from-file\n');
    const r = resolveCliPassword([], { HOME: fakeHome, JINN_PASSWORD: 'from-env' }, {});
    expect(r).toMatchObject({ ok: true, password: 'from-env', source: 'env' });
  });

  it('falls back to the keystore-password file when env and fd are unset', () => {
    writePasswordFile('from-file\n');
    const r = resolveCliPassword([], { HOME: fakeHome }, {});
    expect(r).toMatchObject({ ok: true, password: 'from-file', source: 'legacy' });
  });

  it('reads ~/.jinn-operator/keystore-password on a fresh home', () => {
    writePasswordFile('from-operator\n', '.jinn-operator');
    const r = resolveCliPassword([], { HOME: fakeHome }, {});
    expect(r).toMatchObject({ ok: true, password: 'from-operator', source: 'legacy' });
  });

  it('ignores an empty keystore-password file', () => {
    writePasswordFile('   \n');
    const r = resolveCliPassword([], { HOME: fakeHome }, {});
    expect(r.ok).toBe(false);
  });

  it('fails when env, fd, and file are all absent', () => {
    const r = resolveCliPassword([], { HOME: fakeHome }, {});
    expect(r.ok).toBe(false);
  });

  it('parses --password-fd index from argv', () => {
    expect(parsePasswordFdFromArgv(['--password-fd', '3'])).toBe(3);
    expect(parsePasswordFdFromArgv([])).toBeUndefined();
  });

  // #4375: an unusable fd must surface as this verb's `invalid_invocation`
  // envelope, never fall through to the env password.
  it('fails instead of falling back to the env password on an unusable fd', () => {
    const r = resolveCliPassword(['--password-fd='], { HOME: fakeHome, JINN_PASSWORD: 'secret' }, {});
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.message).toContain('--password-fd');
  });

  // #5453: a verb that prints only this message must still say which option failed.
  it('names --password-fd and keeps the reason when its descriptor cannot be read', () => {
    const path = join(fakeHome, 'pw');
    writeFileSync(path, 'on-the-descriptor\n');
    const fd = openSync(path, 'r');
    closeSync(fd);
    const r = resolveCliPassword(['--password-fd', String(fd)], { HOME: fakeHome, JINN_PASSWORD: 'secret' }, {});
    expect(r.ok).toBe(false);
    const message = r.ok ? '' : r.message;
    expect(message).toContain('--password-fd');
    expect(message).toContain('EBADF');
    expect(message).not.toMatch(/on-the-descriptor|secret/u);
  });

  it.each([
    { argv: ['--password-fd', '20250101999'] },
    { argv: ['--password-fd', '8675309123abc'] },
    { argv: ['--password-fd=20250101999'] },
  ])('does not repeat a password passed as the descriptor by mistake: $argv', ({ argv }) => {
    const r = resolveCliPassword(argv, { HOME: fakeHome, JINN_PASSWORD: 'secret' }, {});
    expect(r.ok).toBe(false);
    const message = r.ok ? '' : r.message;
    expect(message).toContain('--password-fd');
    expect(message).not.toMatch(/20250101999|8675309123|secret/u);
  });

  function writePrimaryAndLegacy(primary: string | undefined, legacy: string | undefined): {
    earningDir: string;
    primaryPath: string;
    legacyPath: string;
  } {
    const earningDir = join(fakeHome, 'op-a', 'earning');
    mkdirSync(earningDir, { recursive: true });
    const primaryPath = join(earningDir, 'keystore-password');
    const operatorDir = join(fakeHome, '.jinn-operator');
    mkdirSync(operatorDir, { recursive: true });
    const legacyPath = join(operatorDir, 'keystore-password');
    if (primary !== undefined) writeFileSync(primaryPath, primary, { mode: 0o600 });
    if (legacy !== undefined) writeFileSync(legacyPath, legacy, { mode: 0o600 });
    return { earningDir, primaryPath, legacyPath };
  }

  it('prefers primary earning-dir file over a differing legacy file', () => {
    const { earningDir } = writePrimaryAndLegacy('from-primary\n', 'from-legacy\n');
    const r = resolveCliPassword([], { HOME: fakeHome }, { earningDir });
    expect(r).toMatchObject({ ok: true, password: 'from-primary', source: 'primary' });
  });

  it('falls back to the host-wide legacy file when primary is absent', () => {
    const { earningDir } = writePrimaryAndLegacy(undefined, 'from-legacy\n');
    const r = resolveCliPassword([], { HOME: fakeHome }, { earningDir });
    expect(r).toMatchObject({ ok: true, password: 'from-legacy', source: 'legacy' });
  });

  it('empty primary does not mask a non-empty legacy file', () => {
    const { earningDir } = writePrimaryAndLegacy('   \n', 'from-legacy\n');
    const r = resolveCliPassword([], { HOME: fakeHome }, { earningDir });
    expect(r).toMatchObject({ ok: true, password: 'from-legacy', source: 'legacy' });
  });

  it('empty legacy is skipped the same way as today', () => {
    writePasswordFile('   \n');
    const r = resolveCliPassword([], { HOME: fakeHome }, {});
    expect(r.ok).toBe(false);
  });

  it('env still beats both files when earningDir is passed', () => {
    const { earningDir } = writePrimaryAndLegacy('from-primary\n', 'from-legacy\n');
    const r = resolveCliPassword([], { HOME: fakeHome, JINN_PASSWORD: 'from-env' }, { earningDir });
    expect(r).toMatchObject({ ok: true, password: 'from-env', source: 'env' });
  });

  it('unusable --password-fd still does not fall through to files', () => {
    const { earningDir } = writePrimaryAndLegacy('from-primary\n', 'from-legacy\n');
    const r = resolveCliPassword(['--password-fd='], { HOME: fakeHome }, { earningDir });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.message).toContain('--password-fd');
  });
});

/**
 * #4375 — the scan matched the two-token form only and swallowed every
 * unusable value, so `--password-fd=3` and `--password-fd abc` both fell
 * through to `JINN_PASSWORD` or the keystore-password file and decrypted with
 * a different secret than the operator supplied.
 */
describe('parsePasswordFdFromArgv (#4375)', () => {
  // #5453: Node's error for a number above the largest descriptor quotes it, in its message and stack.
  it('refuses a number too large for a descriptor, without the value in the message, cause or stack', () => {
    const thrownBy = (value: string): unknown => {
      try {
        const fd = parsePasswordFdFromArgv(['--password-fd', value]);
        readPasswordFromFd(fd!);
      } catch (e) {
        return e;
      }
      return undefined;
    };
    for (const value of ['2147483648', '20250101999', '8675309123abc']) {
      const error = thrownBy(value) as Error;
      expect(error).toBeInstanceOf(Error);
      const digits = String(parseInt(value, 10));
      expect(error.message).toContain('--password-fd');
      expect(error.message).not.toContain(digits);
      expect(inspect(error.cause)).not.toContain(digits);
      expect(error.stack).not.toContain(digits);
    }
    expect(parsePasswordFdFromArgv(['--password-fd', '2147483647'])).toBe(2147483647);
  });

  it('reads the equals form', () => {
    expect(parsePasswordFdFromArgv(['--password-fd=3'])).toBe(3);
  });

  it('accepts fd 0 in both forms', () => {
    expect(parsePasswordFdFromArgv(['--password-fd', '0'])).toBe(0);
    expect(parsePasswordFdFromArgv(['--password-fd=0'])).toBe(0);
  });

  it('throws on an empty equals value', () => {
    expect(() => parsePasswordFdFromArgv(['--password-fd='])).toThrow(
      'Missing or invalid value for --password-fd',
    );
  });

  it('throws on a trailing bare --password-fd', () => {
    expect(() => parsePasswordFdFromArgv(['--password-fd'])).toThrow(
      'Missing or invalid value for --password-fd',
    );
  });

  it('throws on a non-numeric value', () => {
    expect(() => parsePasswordFdFromArgv(['--password-fd', 'abc'])).toThrow(
      'Missing or invalid value for --password-fd',
    );
  });

  it('throws on a negative file descriptor', () => {
    expect(() => parsePasswordFdFromArgv(['--password-fd', '-1'])).toThrow(
      'Missing or invalid value for --password-fd',
    );
  });

  // The flag can appear twice on one argv; an unusable occurrence must not
  // terminate the scan before a usable later one.
  it('falls through an unusable occurrence to a later usable one', () => {
    expect(parsePasswordFdFromArgv(['--password-fd=', '--password-fd', '3'])).toBe(3);
  });

  it('does not match flags that merely start with --password-fd', () => {
    expect(parsePasswordFdFromArgv(['--password-fdx=3'])).toBeUndefined();
  });
});

/**
 * #5390 — `resolveCliPassword` also scanned `process.argv`, so a verb run in
 * the same process by another verb (`jinn quickstart` running `init` and
 * `bootstrap`, `jinn run` running `init`) read the outer verb's
 * `--password-fd` instead of the password it was handed.
 */
describe('resolveCliPassword reads only the argv it is given (#5390)', () => {
  let dir: string;
  let fd: number;
  const originalArgv = process.argv;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jinn-pw-fd-'));
    const path = join(dir, 'fd-password');
    writeFileSync(path, 'fd-secret\n', { mode: 0o600 });
    fd = openSync(path, 'r');
    process.argv = [originalArgv[0]!, 'jinn', 'quickstart', '--password-fd', String(fd)];
  });

  afterEach(() => {
    process.argv = originalArgv;
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('ignores a --password-fd that only the process argv carries', () => {
    const r = resolveCliPassword(['--json'], { HOME: dir, JINN_PASSWORD: 'env-secret' }, {});
    expect(r).toMatchObject({ ok: true, password: 'env-secret', source: 'env' });
  });

  it('still reads a --password-fd the verb argv carries', () => {
    const r = resolveCliPassword(['--password-fd', String(fd)], { HOME: dir, JINN_PASSWORD: 'env-secret' }, {});
    expect(r).toMatchObject({ ok: true, password: 'fd-secret', source: 'fd' });
  });
});
