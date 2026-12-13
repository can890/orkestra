import { describe, expect, it } from 'vitest';
import { macEnvironment, relativeMacProjectDir, supportsMacWorker } from './mac-project';

describe('Mac execution boundary', () => {
  it('only accepts the current SSH workspace and its children', () => {
    expect(relativeMacProjectDir('/home/user/app', '/home/user/app')).toBe('');
    expect(relativeMacProjectDir('/home/user/app', '/home/user/app/packages/a b')).toBe(
      'packages/a b'
    );
    for (const dir of [
      '/home/user/app2',
      '/home/user/other',
      '/home/user/app/../app',
      '/tmp',
      '.',
      'relative',
    ]) {
      expect(() => relativeMacProjectDir('/home/user/app', dir)).toThrow();
    }
    expect(() => relativeMacProjectDir('/', '/home')).toThrow();
    if (process.platform !== 'darwin') expect(supportsMacWorker()).toBe(false);
  });
  it('builds a clean offline environment with no inherited host settings', () => {
    const env = macEnvironment('/private/tmp/scope', { NODE_ENV: 'test' });
    expect(env).toMatchObject({
      HOME: '/private/tmp/scope/home',
      TMPDIR: '/private/tmp/scope/tmp/',
      NODE_ENV: 'test',
      COREPACK_ENABLE_NETWORK: '0',
    });
    expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
    for (const key of [
      'HOME',
      'DYLD_INSERT_LIBRARIES',
      'PATH',
      'BASH_ENV',
      'NODE_OPTIONS',
      'ELECTRON_RUN_AS_NODE',
    ]) {
      expect(() => macEnvironment('/private/tmp/scope', { [key]: 'x' })).toThrow();
    }
  });
});
