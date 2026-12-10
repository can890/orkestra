import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Telegram bildirimi: Huawei'deki `sovra-bildir` göndericisi CanSellerAI'ın Telegram botuyla
 * Selim'e mesaj atar (bot anahtarı Huawei'den çıkmaz). Huawei'de çalışan Sovra onu doğrudan,
 * Mac'teki Sovra SSH ile çağırır. Bildirim hiçbir zaman asıl işi durdurmaz.
 */
const LOCAL_SENDER = '/usr/local/bin/sovra-bildir';

export function resolveTelegramSender(
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync
): { command: string; args: string[] } | null {
  if (env.SOVRA_COLAB_TELEGRAM === '0') return null;
  if (exists(LOCAL_SENDER)) return { command: LOCAL_SENDER, args: [] };
  const host = env.SOVRA_BILDIRIM_HOST?.trim() || 'huawei';
  return {
    command: 'ssh',
    args: ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', host, LOCAL_SENDER],
  };
}

export function sendColabTelegram(text: string, timeoutMs = 30_000): Promise<boolean> {
  const sender = resolveTelegramSender();
  if (!sender || !text.trim()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(sender.command, sender.args, { stdio: ['pipe', 'ignore', 'ignore'] });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Zaten kapanmış olabilir.
      }
      finish(false);
    }, timeoutMs);
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(text);
  });
}
