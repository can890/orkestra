import type { ColabHostProcess, ColabRemoteProjectHost } from '@orkestra/plugins/agents';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';

/**
 * SSH ile bağlı uzak makinedeki (ör. Huawei) proje klasörlerini Colab'a aktarmak için makine
 * arayüzü. Komutlar mevcut SSH bağlantısının kanallarında çalışır; dosyalar bu uygulama
 * üzerinden doğrudan Colab'a akıtılır, Mac diskine yazılmaz.
 */
export function createSshColabProjectHost(
  proxy: SshClientProxy,
  label: string
): ColabRemoteProjectHost {
  return {
    id: `ssh:${proxy.connectionId}`,
    label,
    exec: async (command, options) => {
      if (!proxy.isConnected) throw new Error(`${label} makinesine SSH bağlantısı yok.`);
      const res = await proxy.execScript(command, {
        timeoutMs: options?.timeoutMs ?? 60_000,
        ...(options?.maxStdoutBytes !== undefined
          ? { maxStdoutBytes: options.maxStdoutBytes }
          : {}),
      });
      return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    },
    spawn: (command) => openSshProcess(proxy, label, command),
  };
}

function openSshProcess(
  proxy: SshClientProxy,
  label: string,
  command: string
): Promise<ColabHostProcess> {
  if (!proxy.isConnected) {
    return Promise.reject(new Error(`${label} makinesine SSH bağlantısı yok.`));
  }
  const client = proxy.client;
  return new Promise((resolve, reject) => {
    client.exec(command, (error, channel) => {
      if (error) {
        reject(error);
        return;
      }
      let stderr = '';
      let exitCode: number | null = null;
      channel.stderr.on('data', (chunk: Buffer | string) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      channel.on('exit', (code: number | null) => {
        if (typeof code === 'number') exitCode = code;
      });
      const done = new Promise<{ code: number; stderr: string }>((settle) => {
        channel.on('close', () => settle({ code: exitCode ?? 1, stderr }));
        channel.on('error', (err: Error) => settle({ code: 1, stderr: `${stderr}${String(err)}` }));
      });
      resolve({
        stdin: channel,
        stdout: channel,
        done,
        kill: () => {
          channel.close();
        },
      });
    });
  });
}
