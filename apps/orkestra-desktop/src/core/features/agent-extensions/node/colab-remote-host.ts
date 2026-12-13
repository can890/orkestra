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
  const generation = proxy.client;
  const checkConnection = () => {
    if (!proxy.isConnected || proxy.client !== generation) {
      throw new Error('SSH bağlantısı değişti. İşin durumunu kontrol edin.');
    }
  };
  return {
    id: `ssh:${proxy.connectionId}`,
    label,
    exec: async (command, options) => {
      checkConnection();
      const res = await proxy.execScript(command, {
        timeoutMs: options?.timeoutMs ?? 60_000,
        ...(options?.maxStdoutBytes !== undefined
          ? { maxStdoutBytes: options.maxStdoutBytes }
          : {}),
      });
      return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    },
    spawn: (command) => {
      checkConnection();
      return openSshProcess(proxy, label, command);
    },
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
      if (!proxy.isConnected || proxy.client !== client) {
        channel.close();
        reject(new Error('SSH bağlantısı değişti.'));
        return;
      }
      let stderr = '';
      let exitCode: number | null = null;
      channel.stderr.on('data', (chunk: Buffer | string) => {
        stderr = (stderr + chunk.toString()).slice(-32_768);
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
