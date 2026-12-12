import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export interface IcseePort {
  find(name: string): Promise<string | null>;
  run(id: string): Promise<void>;
}

const UUID = '[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}';
const identifier = new RegExp('^' + UUID + '$');
const entry = new RegExp('^(.+) \\((' + UUID + ')\\)$');

export function findIcseeShortcut(list: string, name: string): string | null {
  const expected = (name + ' 1 Porsiyon').normalize('NFC').toLocaleLowerCase('tr-TR');
  const matches = list.split(/\r?\n/).flatMap((line) => {
    const match = entry.exec(line);
    return match && match[1]!.normalize('NFC').toLocaleLowerCase('tr-TR') === expected
      ? [match[2]!.toUpperCase()]
      : [];
  });
  return matches.length === 1 ? matches[0]! : null;
}

// Kullanıcının iCSee Home'dan eklediği manuel sahne. Ekran etkileşimi gerektirmez.
// Komut satırına kullanıcı metni veya sahne adı aktarılmaz.
export function createIcseePort(): IcseePort {
  const exec = promisify(execFile);
  const binary = '/usr/bin/shortcuts';
  return {
    async find(name) {
      if (process.platform !== 'darwin') return null;
      const result = await exec(binary, ['list', '--show-identifiers'], {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      });
      return findIcseeShortcut(result.stdout, name);
    },
    async run(id) {
      if (process.platform !== 'darwin' || !identifier.test(id))
        throw new Error('Geçersiz kestirme.');
      await exec(binary, ['run', id], { timeout: 20000, maxBuffer: 64 * 1024 });
    },
  };
}
