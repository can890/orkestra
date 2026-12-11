import { buildRaiseColabSshdMaxSessionsSnippet, runColabSshCommand } from './ssh';

/**
 * Colab araç kutusu, iki aşamada:
 * 1) Temel kurulum (~30-40 sn): Node 24 + pnpm, ripgrep, fd, jq, ffmpeg, melt, sox, git-lfs,
 *    faster-whisper, auto-editor, yt-dlp. Ajanların Colab komutları bunun bitmesini bekler.
 * 2) Ek paketler (arka planda, birkaç dakika): belge/medya yardımcıları, ofis, görünmez tarayıcı,
 *    Go/Rust/Bun/Deno, PostgreSQL/Redis, Blender, Android SDK ve Flutter. Her paket ayrı kilit ve
 *    işaretle kurulur; bir araç henüz yoksa `sovra-hazir <paket>` o paket hazır olana dek bekler.
 * Kurulum makinede işaret dosyaları bırakır; tekrar çağrılar anında döner.
 */

/** Betik değişince artırılır; makinedeki eski işaret yeni kurulumu engellemez. */
export const COLAB_TOOLBOX_VERSION = 3;
/** Ek paket betiği değişince artırılır. */
export const COLAB_TOOLBOX_EXTRAS_VERSION = 1;
export const COLAB_TOOLBOX_DIR = '/content/.sovra-toolbox';
/** Ajan komutlarından önce okunan ortam dosyası (Android, Go, Rust, Bun, Deno, Flutter yolları). */
export const COLAB_TOOLBOX_ENV_FILE = `${COLAB_TOOLBOX_DIR}/env.sh`;
/** Ek paketlerin adları, kurulum sırasıyla. */
export const COLAB_TOOLBOX_EXTRA_PACKS = [
  'yardimci',
  'ofis',
  'tarayici',
  'diller',
  'veritabani',
  'blender',
  'android',
  'flutter',
] as const;
const TOOLBOX_NODE_VERSION = '24.14.0';
const TOOLBOX_TIMEOUT_MS = 15 * 60_000;

/** Komutlardan önce okunan ortam: kurulmuş dillerin ve Android araçlarının yolları. */
export const COLAB_TOOLBOX_ENV_SCRIPT = `# Sovra Colab araç kutusu ortamı (ajan komutlarından önce okunur).
export ANDROID_HOME=/opt/android-sdk
export ANDROID_SDK_ROOT=/opt/android-sdk
export PATH="/opt/flutter/bin:/usr/local/go/bin:$HOME/.cargo/bin:$HOME/.bun/bin:$HOME/.deno/bin:/opt/android-sdk/platform-tools:/opt/android-sdk/cmdline-tools/latest/bin:$PATH"
`;

/**
 * Ek paket betiği. Argümansız çalışınca (arka plan) tüm paketleri sırayla kurar; aynı anda yalnız
 * bir arka plan çalışması olur. Paket adlarıyla çalışınca yalnız onları kurar ya da kurulumu
 * sürüyorsa bitmesini bekler. Paketler birbirinden bağımsızdır; biri düşerse diğerleri sürer.
 */
export const COLAB_TOOLBOX_EXTRAS_SCRIPT = `#!/usr/bin/env bash
# Sovra Colab ek paketleri (sürüm ${COLAB_TOOLBOX_EXTRAS_VERSION}).
set -uo pipefail
DIR=${COLAB_TOOLBOX_DIR}
V=${COLAB_TOOLBOX_EXTRAS_VERSION}
PACKS="${COLAB_TOOLBOX_EXTRA_PACKS.join(' ')}"
export DEBIAN_FRONTEND=noninteractive
export HOME=/root
. ${COLAB_TOOLBOX_ENV_FILE} 2>/dev/null || true
log() { echo "[sovra-ekler $(date +%H:%M:%S)] $*"; }
apt_install() { apt-get -o DPkg::Lock::Timeout=900 install -y -qq --no-install-recommends "$@" >/dev/null 2>&1; }
pack_yardimci() {
  apt_install imagemagick poppler-utils qpdf ghostscript p7zip-full tesseract-ocr tesseract-ocr-tur tesseract-ocr-eng \\
    pandoc mediainfo libimage-exiftool-perl gifsicle webp optipng pngquant mkvtoolnix rubberband-cli \\
    aria2 sqlite3 tree htop tmux lsof rclone xvfb fonts-noto-core fonts-noto-color-emoji fonts-dejavu fonts-liberation
}
pack_ofis() { apt_install libreoffice-writer libreoffice-calc libreoffice-impress; }
pack_tarayici() { npx -y playwright@latest install --with-deps chromium >/dev/null 2>&1; }
pack_diller() {
  local ok=0 gov
  if ! command -v go >/dev/null 2>&1; then
    gov=$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -1)
    if [ -n "$gov" ] && curl -fsSL "https://go.dev/dl/$gov.linux-amd64.tar.gz" -o /tmp/sovra-go.tgz; then
      rm -rf /usr/local/go && tar -xzf /tmp/sovra-go.tgz -C /usr/local || ok=1
      rm -f /tmp/sovra-go.tgz
    else ok=1; fi
  fi
  command -v cargo >/dev/null 2>&1 || curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal >/dev/null 2>&1 || ok=1
  command -v bun >/dev/null 2>&1 || curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1 || ok=1
  command -v deno >/dev/null 2>&1 || curl -fsSL https://deno.land/install.sh | sh -s -- -y >/dev/null 2>&1 || ok=1
  . ${COLAB_TOOLBOX_ENV_FILE}
  go version >/dev/null 2>&1 && cargo --version >/dev/null 2>&1 && bun --version >/dev/null 2>&1 && deno --version >/dev/null 2>&1 && return $ok
  return 1
}
pack_veritabani() { apt_install postgresql redis-server; }
pack_blender() {
  local base=https://download.blender.org/release dir file
  dir=$(curl -fsSL "$base/" | grep -o 'Blender[0-9][0-9]*\\.[0-9][0-9]*/' | sort -uV | tail -1)
  [ -n "$dir" ] || return 1
  file=$(curl -fsSL "$base/$dir" | grep -o 'blender-[0-9.]*-linux-x64\\.tar\\.xz' | sort -uV | tail -1)
  [ -n "$file" ] || return 1
  log "blender: $file"
  curl -fsSL "$base/$dir$file" -o /tmp/sovra-blender.tar.xz || return 1
  rm -rf /opt/blender && mkdir -p /opt/blender && tar -xJf /tmp/sovra-blender.tar.xz -C /opt/blender --strip-components=1 || return 1
  rm -f /tmp/sovra-blender.tar.xz
  ln -sf /opt/blender/blender /usr/local/bin/blender
  apt_install libxi6 libxxf86vm1 libxfixes3 libxrender1 libgl1 libxkbcommon0 libsm6 || true
  blender -b --version >/dev/null 2>&1
}
pack_android() {
  apt_install openjdk-17-jdk-headless || return 1
  local sdk=/opt/android-sdk url sdkm list platform build
  mkdir -p "$sdk/cmdline-tools"
  if [ ! -x "$sdk/cmdline-tools/latest/bin/sdkmanager" ]; then
    url=$(curl -fsSL https://developer.android.com/studio 2>/dev/null | grep -o 'https://dl.google.com/android/repository/commandlinetools-linux-[0-9]*_latest\\.zip' | head -1)
    [ -n "$url" ] || url=https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip
    curl -fsSL "$url" -o /tmp/sovra-cmdtools.zip || return 1
    rm -rf /tmp/sovra-cmdtools && unzip -q /tmp/sovra-cmdtools.zip -d /tmp/sovra-cmdtools || return 1
    mv /tmp/sovra-cmdtools/cmdline-tools "$sdk/cmdline-tools/latest" || return 1
    rm -rf /tmp/sovra-cmdtools /tmp/sovra-cmdtools.zip
  fi
  sdkm="$sdk/cmdline-tools/latest/bin/sdkmanager"
  yes | "$sdkm" --sdk_root="$sdk" --licenses >/dev/null 2>&1
  # Kararlı en yeni sürümler (beta, canary, ext ve rc paketleri hariç).
  list=$("$sdkm" --sdk_root="$sdk" --list 2>/dev/null | awk '{print $1}')
  platform=$(echo "$list" | grep -E '^platforms;android-[0-9]+(\\.[0-9]+)?$' | sort -uV | tail -1)
  build=$(echo "$list" | grep -E '^build-tools;[0-9]+\\.[0-9]+\\.[0-9]+$' | sort -uV | tail -1)
  [ -n "$platform" ] && [ -n "$build" ] || return 1
  log "android: $platform $build"
  "$sdkm" --sdk_root="$sdk" --install platform-tools "$platform" "$build" >/dev/null 2>&1 || return 1
  yes | "$sdkm" --sdk_root="$sdk" --licenses >/dev/null 2>&1
  ln -sf "$sdk/platform-tools/adb" /usr/local/bin/adb
  ln -sf "$sdkm" /usr/local/bin/sdkmanager
}
pack_flutter() {
  [ -f "$DIR/ek-android.v$V.done" ] || run_pack android || true
  if [ ! -x /opt/flutter/bin/flutter ]; then
    rm -rf /opt/flutter
    git clone -q --depth 1 -b stable https://github.com/flutter/flutter.git /opt/flutter || return 1
  fi
  git config --global --add safe.directory /opt/flutter
  export PATH="/opt/flutter/bin:$PATH" CI=true
  flutter config --no-analytics --android-sdk /opt/android-sdk >/dev/null 2>&1
  flutter precache --android --no-ios >/dev/null 2>&1 || true
  flutter --version >/dev/null 2>&1
}
run_pack() {
  local name=$1 fd s
  [ -f "$DIR/ek-$name.v$V.done" ] && return 0
  exec {fd}>"$DIR/ek-$name.lock"
  flock "$fd"
  if [ ! -f "$DIR/ek-$name.v$V.done" ]; then
    s=$(date +%s); log "$name kuruluyor"; rm -f "$DIR/ek-$name.failed"
    if "pack_$name"; then touch "$DIR/ek-$name.v$V.done"; log "$name hazır ($(( $(date +%s) - s )) sn)";
    else touch "$DIR/ek-$name.failed"; log "$name kurulamadı ($(( $(date +%s) - s )) sn)"; fi
  fi
  flock -u "$fd"; exec {fd}>&-
  [ -f "$DIR/ek-$name.v$V.done" ]
}
if [ $# -eq 0 ]; then
  exec 8>"$DIR/ek-runner.lock"
  flock -n 8 || exit 0
  for p in $PACKS; do run_pack "$p"; done
  log "tüm ek paketler bitti"
  exit 0
fi
rc=0
for p in "$@"; do
  case " $PACKS " in *" $p "*) run_pack "$p" || rc=1 ;; *) echo "bilinmeyen paket: $p (paketler: $PACKS)" >&2; rc=2 ;; esac
done
exit $rc
`;

/** Ajanların kullandığı komut: durum gösterir ya da istenen paket hazır olana dek bekler. */
export const COLAB_TOOLBOX_HELPER_SCRIPT = `#!/usr/bin/env bash
# Kullanım: sovra-hazir            -> ek paketlerin durumu
#           sovra-hazir blender ...  -> paket hazır olana dek bekler (kurulmadıysa şimdi kurar)
DIR=${COLAB_TOOLBOX_DIR}
V=${COLAB_TOOLBOX_EXTRAS_VERSION}
if [ $# -eq 0 ]; then
  for p in ${COLAB_TOOLBOX_EXTRA_PACKS.join(' ')}; do
    if [ -f "$DIR/ek-$p.v$V.done" ]; then st=hazır
    elif [ -f "$DIR/ek-$p.failed" ]; then st=kurulamadı
    elif ! flock -n "$DIR/ek-$p.lock" true 2>/dev/null; then st=kuruluyor
    else st=sırada; fi
    printf '%-11s %s\\n' "$p" "$st"
  done
  exit 0
fi
exec bash "$DIR/extras.sh" "$@"
`;

/** Makinede çalışan temel kurulum betiği (bash). Her adım hata verse de sonraki adıma geçer. */
export const COLAB_TOOLBOX_SCRIPT = `#!/usr/bin/env bash
# Sovra Colab araç kutusu (sürüm ${COLAB_TOOLBOX_VERSION}); tekrar çalıştırmak güvenlidir.
set -uo pipefail
DIR=${COLAB_TOOLBOX_DIR}
DONE="$DIR/v${COLAB_TOOLBOX_VERSION}.done"
mkdir -p "$DIR"
# Ek paketler arka planda kurulur; zaten kuruluyorsa ya da hepsi hazırsa hemen çıkar. "&" yalnız
# yönlendirilmiş komuta uygulanmalı: "[ ] && komut &" biçimi arka plan kabuğunu bağlantının
# çıktısına bağlı bırakıp temel kurulumu ek paketler bitene kadar bekletiyordu.
start_extras() { [ -f "$DIR/extras.sh" ] || return 0; setsid nohup bash "$DIR/extras.sh" >>"$DIR/extras.log" 2>&1 </dev/null & }
[ -f "$DONE" ] && { start_extras; exit 0; }
exec 9>"$DIR/lock"
flock 9
[ -f "$DONE" ] && { start_extras; exit 0; }
log() { echo "[sovra-toolbox] $*"; }
export DEBIAN_FRONTEND=noninteractive
start=$(date +%s)
${buildRaiseColabSshdMaxSessionsSnippet(COLAB_TOOLBOX_DIR)}
if ! (command -v rg >/dev/null 2>&1 && command -v fd >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 && command -v ffmpeg >/dev/null 2>&1 && command -v melt >/dev/null 2>&1 && command -v sox >/dev/null 2>&1 && command -v git-lfs >/dev/null 2>&1 && command -v rsync >/dev/null 2>&1); then
  log "apt paketleri"
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq --no-install-recommends ripgrep fd-find jq ffmpeg melt sox git-lfs rsync zip unzip xz-utils >/dev/null 2>&1 || log "apt kısmen başarısız"
fi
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
if ! (python3 -c 'import faster_whisper' >/dev/null 2>&1 && command -v auto-editor >/dev/null 2>&1 && command -v yt-dlp >/dev/null 2>&1); then
  log "python araçları"
  # Sistem Python'u (Colab'ın torch'u, Medya Stüdyosu'nun ComfyUI'ı) ortaktır: kurulu hiçbir paketin
  # sürümü değişmesin diye mevcut sürümler kısıt olarak verilir. Olmazsa araçlar ayrı ortama kurulur.
  pip freeze 2>/dev/null | grep '==' > "$DIR/pip-constraints.txt"
  if ! pip install -q -c "$DIR/pip-constraints.txt" faster-whisper auto-editor yt-dlp >/dev/null 2>&1; then
    log "python araçları ayrı ortama kuruluyor"
    for tool in auto-editor yt-dlp whisper-ctranslate2; do
      UV_TOOL_BIN_DIR=/usr/local/bin uv tool install -q "$tool" >/dev/null 2>&1 || log "$tool kurulamadı"
    done
  fi
fi
# Ek paket betiği, ortam dosyası ve bekleme komutu.
cat > "$DIR/env.sh" <<'SOVRA_ENV_EOF'
${COLAB_TOOLBOX_ENV_SCRIPT}SOVRA_ENV_EOF
cat > "$DIR/extras.sh.tmp" <<'SOVRA_EXTRAS_EOF'
${COLAB_TOOLBOX_EXTRAS_SCRIPT}SOVRA_EXTRAS_EOF
mv -f "$DIR/extras.sh.tmp" "$DIR/extras.sh"
cat > /usr/local/bin/sovra-hazir <<'SOVRA_HELPER_EOF'
${COLAB_TOOLBOX_HELPER_SCRIPT}SOVRA_HELPER_EOF
chmod +x /usr/local/bin/sovra-hazir "$DIR/extras.sh"
touch "$DONE"
log "hazır ($(( $(date +%s) - start )) sn); ek paketler arka planda kuruluyor"
start_extras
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
