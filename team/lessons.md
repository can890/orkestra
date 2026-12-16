# Team Lessons

Compact, durable engineering invariants — keep additions concise and non-duplicate.

## Hey Sovra Tek Beyin & Superpowers

1. **Cross-Layer TS ↔ Android Java Contract Parity**
   - Keep canonical keys and supported aliases strictly aligned between TypeScript contracts and Android Java parsers.
   - Never emit a redundant `minutes` field alongside non-multiple total `seconds`; emit total `seconds` alone so compound durations (e.g., `2m30s`) are never double-counted.

2. **Auxiliary RPC Channels Without Live Event Streams**
   - On state-returning channels lacking live event streams (e.g., Android `heySovra`), resolutions such as `resolveConfirmation(approved=true)` carry `clientAction` inside the newly appended assistant message.
   - Native Android and WebView clients must extract and execute `clientAction` from the returned assistant message and deduplicate execution strictly by `messageId`.

3. **Multimodal Voice Path Attachment Parity**
   - Voice submission (`processVoiceClip`) must mirror `sendMessage` for bounded `attachments` forwarding across every layer: shared contract, remote-surface guard, backend service, and both Desktop and Mobile clients.
   - Clear pending attachments on the client only after confirmed send success, never before.

## Colab Compute Offload & Dual-Layer Watchdog

1. **Remote Background Jobs vs Local Watchdog**
   - Separate in-flight local RPC counters from live remote background PIDs so detached remote jobs remain visible after RPC return.
   - Re-probe live remote PIDs and remote last-activity immediately before triggering idle VM shutdown, preserving known counts across transient SSH probe failures.

2. **Verify Session Liveness Before Emitting Active State**
   - Sub-service stop operations (e.g., stopping `llama-server` without stopping the VM) must verify an active remote session before emitting `compute_only` / `activeSession: true`.
   - VM-side shutdown loops must exit only on confirmed unassign success.

3. **Test-Isolated Shared State Readers & Remote Surface Parity**
   - Any synchronous state-file reader injected into `SessionCell` hidden context must skip default home paths under `VITEST` unless an explicit env-var override is set.
   - Any new `remote-surface.ts` procedure must be mirrored simultaneously in mobile `wire-client.ts` and `agents/architecture/remote-access.md`.

4. **Auto-Scaled Burst Worker 10-Minute Shutdown Guardrails**
   - Run `reapAutoScaled` inside `startColabWatchdog` BEFORE the `if (!status.activeSession)` early exit so burst workers are always reaped even when the main AI VM is stopped.
   - Cap `computeIdleTimeoutMinutes` at `AUTO_SCALE_IDLE_TIMEOUT_MINUTES` (`10`) for `autoScaled: true` slots inside both `updateColabComputeConfig` and `pushIdleConfigToWorkSlots` so manual 120m updates never overwrite a burst worker's VM guardian.
   - Preserve `idleSince` across transient primary-slot pressure and reconcile self-stopped VMs via `refreshWorkSlots` when SSH returns `null` after idle grace.

## Hey Sovra TV Sesi Filtreleme & Konuşmacı Kilidi

1. **Streaming Dikte Sonunda PCM16 Tamponunu Koru**
   - `hey-sovra-voice.ts` içinde `finalizeStreaming` boş `pcm16Base64` gönderdiğinde konuşmacı kilidi (`isForeignVoiceClip`) otomatik tekrar dinlemede sessizce devre dışı kalır ve arka plan TV sesi komut olarak geçer; ses tamponu mutlaka korunmalıdır.

2. **Kayan Uyandırma Taramasında Aktif Tek Nefeslik Komutu Kesme**
   - Sürekli arka plan TV gürültüsüne karşı eklenen kayan pencere uyandırma kontrolü (`wake_daemon.py`), uyandırma eşleştiğinde hemen kesip göndermek yerine tamponu kilitlemeli (50. kare yuvarlamasını durdurmalı); erken kesimi yalnızca yakın-mikrofon enerji düşüşü (`>= 6` kare tepe enerjinin `%42` altı) veya konuşmacı kilidinde 2 ardışık yabancı kuyruk doğrulamasıyla tetiklemelidir.

3. **Kalıcı Arka Plan İşçisi Köprülerinde Çalışma Zamanı Çözümlemesini Önbelleğe Al**
   - Canlı 500–600 ms ses doğrulama çağrıları kalıcı `serve` işçisini kullansa bile her çağrıda `resolvePythonPath()` / `import` yoklaması yeni Python süreci doğurur; çalışma zamanı yolu kuşak sayacıyla (`speakerGateRuntimeGen`) yarış-güvenli önbelleğe alınıp yalnızca işçi hatası, kapanma, zaman aşımı veya `dispose()` anında geçersiz kılınmalıdır.
   - TypeScript'te kendi tanımlayıcısına referans veren `pending` söz kalıplarındaki `TS2454` riskine karşı her düzeltme turunda `typecheck` koşulmalıdır.

## Sovra Media Studio (FLUX.2 + Wan 2.2 on Colab ComfyUI v0.48.0)

1. **Colab Blackwell ComfyUI Pip Installs**
   - Never use `pip install --no-deps` for ComfyUI on Colab (drops transitive deps like `trampoline`, `kornia_rs`, `comfyui-workflow-templates-*`).
   - Pin installed `torch`, `torchvision`, `torchaudio`, and `triton` via `importlib.metadata.version` into a constraints file, filter `torch|torchvision|torchaudio|xformers|triton` out of `requirements.txt`, order `safe_reqs + extra_pkgs`, and run `pip install -q -c <constraints> -r <safe_reqs>` (`check=True`).

2. **Multi-Workspace Colab SSH Port Forwards**
   - Any service sharing a fixed local forwarded port across Colab workspaces (`main` vs work slots) must key both status caches and tunnel health probes by `(colabBin, session)` and re-point the forward whenever the target workspace changes.

3. **Wan 2.2 5B Spatial Alignment & Status Adapter Terminal States**
   - `Wan22ImageToVideoLatent` (`wan22_ti2v_5b`) requires width and height divisible by `32` (`step=32`, unlike `16` for 14B/FLUX.2).
   - Service-to-UI status adapters must surface terminal `recentJobs[0]` / `downloads[0]` (`completed`/`failed`) states when `activeJob` is cleared so UI gallery auto-refresh and error toasts fire reliably.

## Sovra Memory Optimization (v1.2.231)

1. **Never Fall Back to `process.cwd()` in Finder-Launched Electron**
   - Finder-launched Electron inherits `process.cwd() === '/'` (read-only); main-process hubs (`LazyStdioMcpHub`) and media/tool handlers (`MediaProvidersService`) must never fall back to `process.cwd()`.
   - Pass explicit session `cwd` for project-scoped servers (`orkestra-subagents`, local stdio MCPs), omit `cwd` with `homedir()` fallback for global home-scoped servers (`google_*`, `data-agent-kit*`), and default free-chat media outputs to `join(home, 'orkestra-media')`.

2. **Split `processKey` vs `schemaCacheKey` & Bound Shared MCP Hub Registries**
   - Ephemeral per-conversation env vars (temp parent config paths, tokens, conversation IDs) break raw-`env` schema cache hashing (0% hits, unbounded Map/disk growth).
   - Separate `processKey` from normalized `schemaCacheKey`, enforce an LRU cap (`MAX_REGISTRY_ENTRIES = 64`, idle-only eviction), and prune disk schema caches.

3. **Isolate Secondary Electron Windows & Keep Renderer Caches Lazy/Bounded**
   - Loading main `index.html` in lightweight overlays (e.g., `hey-sovra-overlay`) loads the full React bundle, Monaco, and eager module-level IndexedDB dumps (~358 MB); give overlays a dedicated MPA entry (`hey-sovra-overlay.html`) and keep Monaco/transcript caches lazy and LRU-bounded.
   - Honor `ORKESTRA_STATE_DIR` / `XDG_STATE_HOME` before `~/.local/state/orkestra` in discovery helpers so unit tests never touch a live desktop hub.

4. **Process-Group Kill & Fast Warm-Cache Unload for `uvx`/Stdio Hubs**
   - Wrappers like `uvx` spawn heavy Python grandchildren (`workspace-mcp`, `google-cloud-db-context-engineering`). Always spawn hub children with `detached: true` on POSIX and terminate `-proc.pid` (`SIGTERM` -> `SIGKILL`) to prevent orphan grandchildren; also unload cache-warm-only spawns (`initialize`/`tools/list` with `usedForCall === false`) within 5s instead of holding hundreds of MB for minutes, and pass `ORKESTRA_INSIDE_LAZY_HUB=1` so bridged scripts never recurse back into the hub.

5. **Deduplicate Global MCP Registrations & Add Idle Timers to All Helper Daemons**
   - Strip noisy inherited shell/session env vars (`PWD`, `SHLVL`, `TMPDIR`, tokens) and normalize `PATH` when keying global (`!cwd`) hub servers, classify remote `uvx` packages without relative paths as global home-scoped, and ensure every long-lived helper (including `speaker_gate.py serve`) has a desktop idle unload timer (`90s`) with transparent respawn.

## Mobil Tam Özellik Eşitliği & Uzak Yüzey Paritesi

1. **Uzak Yüzey Listeleri ve `.strict()` Şema Alan Eşleşmesi**
   - Mobil `api.call` / `api.live` kullanan tüm bileşenler (yedek dallar dahil: `heySovra.getState`/`setSettings`, `pullRequests.getPullRequestByUrl`) hem `remote-surface.ts` hem `apps/orkestra-mobile/src/core/wire-client.ts` listelerinde birebir yer almalı ve `.strict()` Zod şema alan adları (`{ name, mimeType, data }`, `{ id, title, prompt }`) istemciyle tam eşleşmelidir.

2. **Canlı Konu ve Liste Yordamlarında Sır ve Yerel Yol Temizliği**
   - Uzak erişime açılan canlı konularda (`sourceControl.repository.model.remotes`, `logHealth.report.report`) ve liste yordamlarında (`machines.getMachines`, `mediaStudio.listGallery`) hem ilk `snapshot` hem akan `subscribe` deltaları üzerinde gömülü URL kimlik bilgileri (`user:token@`), SSH sırları ve ham yerel disk yolları soyulmalıdır.

## Hey Sovra Çoklu Cihaz TV Filtresi & Siri Arayüzü

1. **Restricted Remote Allowlists vs Fail-Open Speaker Checks**
   - Missing `heySovra.verifySpeaker` from `REMOTE_HEY_SOVRA_PROCEDURES` and `REMOTE_HEY_SOVRA_WATCH_PROCEDURES` caused phone (`HeySovraHostRpc`) and watch (`WatchHostRpc`) speaker checks to fail silently and fail-open (`return true`), letting TV audio pass as the owner. Always verify remote procedure allowlist parity across both restricted surfaces and `agents/architecture/remote-access.md` for every fail-open security/audio check.

2. **No AGC or PCM-Free Dictation Bypasses Under Speaker Lock**
   - Chromium `autoGainControl: true` amplifies quiet background TV during auto-relisten, and Android `SpeechRecognizer` yields no raw PCM (`lastUtterancePcm = null`), silently bypassing speaker lock when unlocked. Disable AGC when `verifySpeakerChunk` is active, disable unverified `SpeechRecognizer` bypasses when speaker lock is enabled, gate wake overlays on speaker claim, and block streaming text from confirming speech before speaker verification.

3. **Frameless Electron Floating Controls & Free-Drag Coordinates**
   - Placing an in-app orb near the top edge (`y < 52px`) without `WebkitAppRegion: 'no-drag'` lets Electron's draggable titlebar swallow clicks, and hover-offset shifts dodge the pointer. Keep floating controls below a `52px` top inset with explicit `no-drag`, persist free placement as viewport ratios `(xRatio, yRatio)` with legacy edge migration, and never shift interactive triggers away on hover.

## Cinetic v3 Stüdyo & Dot-Prefixed Worktree Araçları

1. **Dot-Prefixed Worktree Paths & `oxfmt` Verification**
   - Worktrees under hidden parent directories like `~/.orkestra-dev/wt/...` are silently skipped by default `oxfmt --check` ignore traversal; pass `--ignore-path /dev/null` when checking explicit files inside hidden worktrees so formatting regressions are never missed.

2. **Bundled Local Python Runtime & Hidden-Context Parity**
   - When desktop services publish a shared local state file (`~/.local/share/sovra-cinetic/state.json`) consumed by `SessionCell` hidden-context policies, persist atomically (`tmp` + `rename`), await settings persistence (`updateAsync`) before refreshing state from UI toggles, enforce `VITEST` home-directory isolation, and never fall back to `process.cwd()` in MCP tool handlers (packaged Electron defaults to `/`).
