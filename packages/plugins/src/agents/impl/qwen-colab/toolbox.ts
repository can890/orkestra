import { runColabSshCommand } from './ssh';

/**
 * Colab araç kutusu: Colab makinesi ilk açıldığında ajanların Mac/Huawei yerine Colab'da
 * çalıştıracağı işler için gereken araçları bir kez kurar (Node 24 + pnpm, ripgrep, fd, jq,
 * ffmpeg, melt, sox, git-lfs, faster-whisper, auto-editor, yt-dlp). Kurulum makinede bir işaret
 * dosyası bırakır; tekrar çağrılar anında döner, eşzamanlı çağrılar `flock` ile ilk kurulumu bekler.
 */

/** Betik değişince artırılır; makinedeki eski işaret yeni kurulumu engellemez. */
export const COLAB_TOOLBOX_VERSION = 1;
export const COLAB_TOOLBOX_DIR = '/content/.sovra-toolbox';
const TOOLBOX_NODE_VERSION = '24.14.0';
const TOOLBOX_TIMEOUT_MS = 15 * 60_000;

/** Makinede çalışan kurulum betiği (bash). Her adım hata verse de sonraki adıma geçer. */
export const COLAB_TOOLBOX_SCRIPT = `#!/usr/bin/env bash
# Sovra Colab araç kutusu (sürüm ${COLAB_TOOLBOX_VERSION}); tekrar çalıştırmak güvenlidir.
set -uo pipefail
DIR=${COLAB_TOOLBOX_DIR}
DONE="$DIR/v${COLAB_TOOLBOX_VERSION}.done"
mkdir -p "$DIR"
[ -f "$DONE" ] && exit 0
exec 9>"$DIR/lock"
flock 9
[ -f "$DONE" ] && exit 0
log() { echo "[sovra-toolbox] $*"; }
export DEBIAN_FRONTEND=noninteractive
start=$(date +%s)
log "apt paketleri"
apt-get update -qq >/dev/null 2>&1 || true
apt-get install -y -qq --no-install-recommends ripgrep fd-find jq ffmpeg melt sox git-lfs rsync zip unzip xz-utils >/dev/null 2>&1 || log "apt kısmen başarısız"
command -v fd >/dev/null 2>&1 || { command -v fdfind >/dev/null 2>&1 && ln -sf "$(command -v fdfind)" /usr/local/bin/fd; }
if ! node -v 2>/dev/null | grep -q '^v24\\.'; then
  log "node ${TOOLBOX_NODE_VERSION}"
  case "$(uname -m)" in aarch64) narch=arm64 ;; *) narch=x64 ;; esac
  curl -fsSL "https://nodejs.org/dist/v${TOOLBOX_NODE_VERSION}/node-v${TOOLBOX_NODE_VERSION}-linux-$narch.tar.xz" -o /tmp/sovra-node.tar.xz \\
    && tar -xJf /tmp/sovra-node.tar.xz -C /usr/local --strip-components=1 \\
    || log "node kurulamadı"
  rm -f /tmp/sovra-node.tar.xz
  hash -r
fi
if ! command -v pnpm >/dev/null 2>&1; then
  log "pnpm"
  npm install -g --silent pnpm@10 >/dev/null 2>&1 || log "pnpm kurulamadı"
fi
# Projelerin sabitlediği eski pnpm 10 sürümleri Colab'da esbuild kurulurken "ENOENT rename"
# yarışına takılıyor (yarı yarıya). Kurulu güncel pnpm 10 bu hatayı vermiyor; sarmalayıcı onu
# kullanır, kurulum yine de düşerse iki kez daha dener.
PNPM_REAL="$(npm root -g 2>/dev/null)/pnpm/bin/pnpm.cjs"
if [ -f "$PNPM_REAL" ]; then
  printf '%s' "$PNPM_REAL" > "$DIR/pnpm-real"
  rm -f /usr/local/bin/pnpm
  cat > /usr/local/bin/pnpm <<'WRAP'
#!/usr/bin/env bash
export npm_config_manage_package_manager_versions=false
REAL="$(cat ${COLAB_TOOLBOX_DIR}/pnpm-real)"
case "\${1:-}" in
  install|i|add|update|up)
    for attempt in 1 2; do
      node "$REAL" "$@" && exit 0
      echo "[sovra] pnpm yeniden deneniyor ($attempt/2)" >&2
    done
    ;;
esac
exec node "$REAL" "$@"
WRAP
  chmod +x /usr/local/bin/pnpm
fi
log "python araçları"
pip install -q -U faster-whisper auto-editor yt-dlp >/dev/null 2>&1 || log "pip kısmen başarısız"
touch "$DONE"
log "hazır ($(( $(date +%s) - start )) sn)"
`;

/** Betiği makineye atomik yazıp çalıştıran uzak komut (çalışan betiğin üstüne yazılmaz). */
export function buildColabToolboxCommand(): string {
  const dir = COLAB_TOOLBOX_DIR;
  return `mkdir -p ${dir} && cat > ${dir}/setup.sh.$$ && mv -f ${dir}/setup.sh.$$ ${dir}/setup.sh && bash ${dir}/setup.sh`;
}

type RunToolboxCommand = typeof runColabSshCommand;

const ensured = new Map<string, Promise<boolean>>();

function toolboxKey(colabBin: string, session: string): string {
  return `${colabBin}\u0000${session}`;
}

/**
 * Araç kutusunun makinede kurulu olmasını sağlar; kurulum sürüyorsa bitmesini bekler. Uygulama
 * oturumu boyunca makine başına bir kez denenir; başarısız olursa sonraki çağrı yeniden dener.
 * Hata fırlatmaz.
 */
export function ensureColabToolbox(
  colabBin: string,
  session: string,
  options: { reset?: boolean; run?: RunToolboxCommand } = {}
): Promise<boolean> {
  const key = toolboxKey(colabBin, session);
  if (options.reset) ensured.delete(key);
  const existing = ensured.get(key);
  if (existing) return existing;
  const run = options.run ?? runColabSshCommand;
  const task = run(colabBin, session, [buildColabToolboxCommand()], {
    input: COLAB_TOOLBOX_SCRIPT,
    timeoutMs: TOOLBOX_TIMEOUT_MS,
  })
    .then((res) => res.code === 0)
    .catch(() => false)
    .then((ok) => {
      if (!ok && ensured.get(key) === task) ensured.delete(key);
      return ok;
    });
  ensured.set(key, task);
  return task;
}

/** Makine yeni açıldığında kurulumu arka planda başlatır (beklemez). */
export function startColabToolbox(colabBin: string, session: string): void {
  void ensureColabToolbox(colabBin, session, { reset: true });
}

/** Testler için önbelleği temizler. */
export function resetColabToolboxCache(): void {
  ensured.clear();
}
