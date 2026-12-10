import './test-home';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listColabAccountIds,
  parseColabUsageOutput,
  pickColabAccount,
  resolveColabAccountBinary,
  type ColabAccountInfo,
} from './accounts';

const originalHome = process.env.HOME;
const dirs: string[] = [];

afterEach(() => {
  process.env.HOME = originalHome;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'sovra-colab-accounts-'));
  dirs.push(home);
  process.env.HOME = home;
  return home;
}

function account(id: string, balance: number | null): ColabAccountInfo {
  return {
    id,
    label: id,
    balanceUnits: balance,
    usageRatePerHour: 0,
    activeAssignments: 0,
    error: null,
  };
}

describe('Colab accounts', () => {
  it('parses colab usage output', () => {
    expect(
      parseColabUsageOutput(
        'Current balance: 2,158.08 compute units\nUsage rate: 12.35/hr\nActive assignments: 2'
      )
    ).toEqual({ balanceUnits: 2158.08, usageRatePerHour: 12.35, activeAssignments: 2 });
  });

  it('lists only accounts that finished their login, main account first', () => {
    const home = fakeHome();
    const base = join(home, '.local', 'share', 'sovra-colab-qwen4', 'accounts');
    mkdirSync(join(base, 'ikinci', 'gcloud'), { recursive: true });
    writeFileSync(join(base, 'ikinci', 'gcloud', 'application_default_credentials.json'), '{}');
    mkdirSync(join(base, 'yarim', 'gcloud'), { recursive: true });
    expect(listColabAccountIds()).toEqual(['ana', 'ikinci']);
  });

  it('builds a private wrapper that pins the account login and its own session file', () => {
    const home = fakeHome();
    const base = join(home, '.local', 'share', 'sovra-colab-qwen4', 'accounts', 'ikinci');
    mkdirSync(join(base, 'gcloud'), { recursive: true });
    writeFileSync(join(base, 'gcloud', 'application_default_credentials.json'), '{}');

    expect(resolveColabAccountBinary('ana', '/bin/colab')).toBe('/bin/colab');
    expect(resolveColabAccountBinary(null, '/bin/colab')).toBe('/bin/colab');
    const wrapper = resolveColabAccountBinary('ikinci', '/bin/colab');
    expect(wrapper).toBe(join(base, 'colab'));
    const text = readFileSync(wrapper, 'utf8');
    expect(text).toContain('--auth adc');
    expect(text).toContain(join(base, 'sessions.json'));
    expect(text).toContain('GOOGLE_APPLICATION_CREDENTIALS=');
    expect(statSync(wrapper).mode & 0o777).toBe(0o700);
    expect(() => resolveColabAccountBinary('yok', '/bin/colab')).toThrow();
    expect(() => resolveColabAccountBinary('../x', '/bin/colab')).toThrow();
  });

  it('falls back to another account when the chosen one has no balance left', () => {
    const accounts = [account('ana', 0.4), account('ikinci', 2158)];
    expect(pickColabAccount('ana', accounts)).toEqual({ id: 'ikinci', switchedFrom: 'ana' });
    expect(pickColabAccount('ikinci', accounts)).toEqual({ id: 'ikinci', switchedFrom: null });
    // Bakiye okunamıyorsa istenen hesapla denenir.
    expect(pickColabAccount('ana', [account('ana', null), account('ikinci', 5)])).toEqual({
      id: 'ana',
      switchedFrom: null,
    });
    // İkisi de bittiyse istenen hesapta kalır (Colab kendi hatasını verir).
    expect(pickColabAccount('ana', [account('ana', 0), account('ikinci', 0)])).toEqual({
      id: 'ana',
      switchedFrom: null,
    });
  });
});
