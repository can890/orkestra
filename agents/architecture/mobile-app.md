# Mobil uygulama (Android)

`apps/orkestra-mobile/` (`@orkestra/orkestra-mobile`): Vite + React + Capacitor (Android). Masaüstündeki
Orkestra'ya QR ile eşleşir ve [uzak erişim protokolünü](remote-access.md) konuşur. Bulut yoktur; ajanlar
ve sağlayıcı token'ları masaüstünde kalır. Protokol ve izin listesi tek kaynaktan gelir; bu uygulama
onları yeniden yazmaz: taşıma, şifreleme, el sıkışma ve yeniden bağlanma `@orkestra/wire`'dan
(`@orkestra/wire/remote`, `@orkestra/wire/rpc`, `@orkestra/wire/live`) kullanılır.

## Yerleşim

- `src/core/` — saf, vitest ile testli mantık (React yok):
  - `pairing.ts` QR yükü ayrıştırma/doğrulama; `pairing-store.ts` kayıt + `SecureStore` arayüzü;
    `secure-store.ts` Android Keystore destekli depo (`capacitor-secure-storage-plugin`).
  - `connection-state.ts` durum makinesi ve hata sınıflandırması; `connection-manager.ts`
    `reconnectingTransport` + `connectRemoteTransport` ile adres yedekleme ve otomatik yeniden bağlanma.
  - `wire-client.ts` izinli yordam/konu adları, `Result` açma, canlı konu aboneliği (`ReplicaState`).
  - `mappers.ts` masaüstü yanıtlarından görünüm modellerine gevşek eşleme (`unknown` girdi).
  - `transcript-store.ts`, `conversation-session.ts` sohbet dökümü (geçmiş sayfaları + canlı etkin tur),
    prompt/iptal/izin eylemleri. `app-session.ts` eşleşme yaşam döngüsü.
- `src/ui/` — React ekranları (Türkçe, dar görünüm, ≥44px dokunma hedefi, açık/koyu tema).
  Gezinme `history` API'sidir (Android geri düğmesi WebView geçmişinde geri gider). Düzen ve
  tasarım sistemi için aşağıdaki "Arayüz" bölümüne bakın.
- `src/testing/fake-desktop.ts` — masaüstü yüzeyini taklit eden test denetleyicisi;
  `src/core/e2e.test.ts` gerçek `listenRemoteServer` ile `127.0.0.1` üzerinde uçtan uca sınar.
- `android/` — Capacitor Android projesi (`android/build`, `android/app/build` git'e girmez).

## Arayüz (Sovra Mobil 2.0)

Telefon arayüzü masaüstü kenar çubuğunun kopyası değildir; dokunmatik ve tek elle kullanım için
ayrı kurulmuştur.

- **Gezinme:** alt sekme çubuğu (`TabBar`): Sohbetler · Projeler · Limitler · Ayarlar. Sekme
  geçişi `router.navigateTab` ile yığını `[ana ekran, sekme]` yapar; geri tuşu sekmeler arasında
  gezinmez. Yan çekmece ve kenardan kaydırma yoktur (Android geri hareketiyle çakışıyordu).
- **Sohbetler (gelen kutusu):** `src/core/inbox.ts` (`buildInbox`, testli) sohbetleri görev başına
  tek satıra indirir ve her satırı tek bölüme koyar: Seni bekliyor (onay/soru/hata) → Çalışıyor →
  Sabitlenenler → Bugün/Dün/Bu hafta/Daha eski; ertelenenler en altta kapalı. Proje çipleri süzer.
  Uzun basma satır işlemlerini açar (aç, sabitle, ertele, projeye git).
- **Yeni sohbet:** ana ekrandaki "Ne yaptırmak istersin?" kutusu `NewChatSheet`'i açar: metin, ajan
  ve yer (serbest sohbet ya da proje) seçilir; `tasks.createTask` görevi `initialPrompt` ile açar.
  Metin boşsa aynı yer + ajandaki dokunulmamış "Yeni sohbet" yeniden kullanılır (`App.startChat`).
- **Tasarım sistemi:** `src/styles/tokens.css` (`--sv-*` renk/yazı/köşe/hareket; eski değişken
  adları bunlara bağlıdır), `src/ui/kit.tsx` + `src/styles/kit.css` (TopBar, IconButton, TabBar,
  Sheet, Section, Row, Chip, Button, Option…), ekran stilleri `home.css`, `chat.css`,
  `screens.css`. Giriş `src/styles/index.css`. Alt sayfalar (`Sheet`) Android geri tuşunu
  `overlay-back` ile kendileri kapatır.
- **Eski stiller:** `src/styles/legacy.css` `@layer legacy` içindedir; katmansız yeni kurallar her
  zaman kazanır. Buraya yeni stil eklenmez. Bileşenler yeni sınıflara geçtikçe
  `node dev/prune-legacy-css.mjs --write` kaynakta geçmeyen sınıfların kurallarını siler.
- **Önizleme (geliştirme):** `dev/preview-server.ts` gerçek Wire sunucusunu sahte masaüstü verisiyle
  (`dev/preview-fixtures.ts`) `127.0.0.1:47999`'da açar; tarayıcıdaki Vite uygulaması "Elle Kod"
  sekmesinden eşleşir. Ayrıntı: `dev/README.md`.

## GitHub ile giriş (QR'sız eşleşme)

Eşleşme ekranındaki "GitHub ile giriş yap" düğmesi, masaüstüyle aynı GitHub hesabını kullanarak QR
okutmadan eşleşir. Bağlantı yine yerel ağ/Tailscale üzerindendir; sunucu yoktur.

- `github-device-flow.ts` OAuth cihaz akışı (yalnızca `gist` izni); `github-http.ts` `github.com/login/*`
  uç noktalarını `CapacitorHttp` ile çağırır (bu uç noktalar tarayıcı CORS'una izin vermez; global
  `fetch` yaması açılmaz). `api.github.com` (buluşma belgesi) normal `fetch` ile çağrılır.
- `account-pairing-flow.ts`: belgeyi bulur, masaüstü seçilir (birden çoksa liste), telefon `request`
  yazar, sırrı `deriveAccountPairingSecret({ role: 'device' })` ile türetir ve QR yüküyle aynı
  `PairingPayload` biçimini üretip `AppSession.pair` ile kaydeder. Masaüstü cihazı kaydedip isteği
  belgeden silince bağlanmayı dener (en çok 3 dakika; istek silinmese de 30 sn'de bir dener).
  Kayıt gelmeden yapılan başarısız el sıkışmalar masaüstü hız sınırına (5 hata → kilit) işlendiği için
  her 5 sn kör deneme yapılmaz; belge ETag'li okuma ile izlenir.
- Yapılandırma: `VITE_ORKESTRA_GITHUB_CLIENT_ID` derleme zamanı değişkeni (`github-config.ts`); GitHub
  OAuth uygulamasında "Device Flow" etkin olmalı. Boşsa düğme pasif ve açıklama gösterilir; kodda
  sabit kimlik yoktur.
- Kalıcı olan: yalnızca olağan eşleşme kaydı (güvenli depo). GitHub erişim belirteci, cihaz kodu ve
  ECDH özel anahtarı yalnızca bellektedir (depoya, günlüğe, hata iletisine yazılmaz); akış bitince atılır.

## Arka plan ajan bildirimleri

Telefon, uygulama kapalıyken de eşleşmiş bilgisayarlardaki ajanlar için bildirim gösterir: tur
bitti, hata verdi, onay bekliyor, soru soruyor; ayrıca "çalışan ajanlar" süren etkinlik kartı (son 15
dakikadaki sonuçlar dahil). Bulut/push servisi yoktur (Firebase vb. eklenmez); veri yalnızca
kullanıcının kendi makineleri arasında dolaşır.

- **Host:** `apps/orkestra-desktop/src/core/features/agent-activity/` — ajan durum sinyallerinden
  (`agentStatusService`, masaüstü bildirimlerinin de kaynağı) sohbet başına durum modeli
  (`agent-activity-model.ts`, geçiş → uyarı kararı burada) ve `agentActivity.getSnapshot` +
  `agentActivity.events` akışı. Yalnızca uzak yüzeyde; protokol: [remote-access.md](remote-access.md) §4.5.
  Masaüstü ayarı: Ayarlar → Mobil erişim → "Publish agent activity to paired devices" (varsayılan açık).
- **Telefon (yerel, Java):** `android/app/src/main/java/app/orkestra/mobile/agentnotify/`.
  `AgentActivityService` ön plan servisidir (Android 14+ türü `specialUse`); her bilgisayara
  `HostLink` ile `notifications` yardımcı kanalından bağlanır (ana uygulama oturumunu düşürmez).
  `HostLink` kendi küçük WebSocket (`MiniWebSocket`) ve kripto (`RemoteCrypto`, JS ile bayt bayt
  aynı; JVM testinde Node vektörleriyle doğrulanır) uygulamasını kullanır — WebView yalnızca
  Activity yaşarken çalıştığından JS bağlantı katmanı açılışta/uygulama kaydırılınca çalışamaz.
  `ActivityBook` taşımadan bağımsız model ve karar katmanıdır (tercihler, ön planda açık sohbetin
  susması, tekilleştirme, 15 dk saklama); ileride bir push taşıması aynı `apply*` yöntemlerini çağırır.
  Kanallar (`AgentNotifyChannels`): onay, soru, bitti, hata ayrı; ayrıca süren kart ve servis durumu.
  Açılışta/güncellemede `AgentNotifyBootReceiver` servisi yeniden başlatır.
- **JS:** `src/core/agent-notifications/` (tercihler `localStorage`'da, köprü sarmalayıcıları,
  bilgisayar listesi eşitleme, bildirime dokunma hedefi). Ayarlar ekranında "Ajan bildirimleri"
  bölümü (`src/ui/AgentNotificationsSection.tsx`). Varsayılan **kapalı**; açılınca eşleşme kayıtları
  (sır dahil) köprüyle servise verilir ve servis bunları Android Keystore anahtarıyla şifreli saklar;
  kapatınca servis kopyasını siler. Açıkken uygulamanın eski, bildirim akışına dayalı ajan uyarıları
  gösterilmez (çift bildirim olmasın).
- **Sınırlar:** "Zorla durdur" sonrası uygulama açılana dek bildirim yok; agresif üretici pil
  yöneticileri (Xiaomi/Huawei/Samsung vb.) servisi öldürebilir (ayarlar ekranı pil muafiyeti
  yönlendirmesi gösterir); ekran kapalıyken CPU uykuya geçince ping gecikir ve bağlantı yeniden
  kurulabilir; telefon bilgisayara ağ olarak ulaşamıyorsa (LAN dışı, tünel yok) bildirim gelmez.
- Diller arası uçtan uca test (isteğe bağlı): `ORKESTRA_ANDROID_INTEROP=1` ile
  `apps/orkestra-desktop/src/main/host/remote-access/agent-activity-android-interop.test.ts` gerçek
  sunucuyu açar ve Java `HostLinkInteropTest`'i Gradle ile ona bağlar.

## Sohbet medyası (video, ses, görsel, PDF)

Ajan çıktısındaki medya kartları boyut sınırı olmadan çalışır; JS dosyanın tamamını hiç tutmaz.

- **Yerel vekil (Java):** `android/app/src/main/java/app/orkestra/mobile/mediaproxy/`.
  `MediaStreamServer` yalnızca `127.0.0.1`'de rastgele portta, açılışa özel gizli anahtar yolda
  (`/<token>/<streamId>/<ad>`) `GET`/`HEAD` + `Range` → `206`/`416` sunar; `<video>`, `<audio>`,
  `<img>` ve `MediaMetadataRetriever` bu adresi okur. Bloklar (yeni masaüstünde 2 MiB, eskide 1 MiB)
  `JsRangeBridge` ile JS'ten istenir (`sovra:media-range` olayı → `conversations.readMediaPreview`
  → `SovraNative.mediaRangeResult`), `BlockCache` ile uygulama önbelleğinde (≤ 256 MB, LRU, her
  açılışta temizlenir) tutulur ve 4 blok ileri okunur. İndir/aç/paylaş da aynı yoldan parça parça
  akıtılır (`mediaStreamSave`, ilerleme `sovra:media-save`). Poster karesi, süre ve en-boy
  `mediaStreamProbe` ile vekil üzerinden (yalnızca gereken aralıklar) üretilir.
- **JS:** `src/core/media-stream.ts` (kayıt defteri, aralık köprüsü, hata metinleri),
  `src/ui/MediaPreview.tsx` (akış: kart ekrana gelince açılır, yerel vekil adresi, yedekler,
  hatalar; video `preload="metadata"`, otomatik oynatma yok; tam ekran uygulama içi katmandır çünkü
  Capacitor WebView'ın yerel tam ekranını kapatır).
- **Oynatıcı:** tarayıcının yerel `controls` arayüzü kullanılmaz. `src/ui/MediaPlayer.tsx`
  (`VideoFrame`, `AudioPlayer`) masaüstündeki `packages/chat-ui/.../artifact/media-controls.tsx`
  tasarımının dokunmatik uyarlamasıdır: kapak karesi, ortada oynat düğmesi, başlamadan önce süre
  etiketi; oynarken sarma çubuğu, oynat/duraklat, süre, ses ve büyütme (çubuk oynarken son
  dokunuştan 2,5 sn sonra gizlenir); ses kartında dalga biçimli sarma çubuğu. Oynatma mantığı
  React'ten bağımsız `src/core/media-playback.ts` (`PlaybackController`) içindedir: aynı anda tek
  kaynak çalar, kapak karesi süre 4 sn'den uzunsa %10 ileride (en çok 3 sn) alınır, kaynak yeniden
  bağlanınca kalınan konuma dönülür, süresi bilinmeyen kaynakta sarma kapalıdır.
- **Eski masaüstü:** `readMediaPreview` yanıtında `maxChunkBytes` yoksa sunucu eskidir (80 MB dosya,
  40 MB konum sınırı); kart açık "masaüstünü güncelleyin" mesajı gösterir, beklemede kalmaz.
- Yerel vekil yoksa (tarayıcı/test) dosya Blob olarak yüklenir (yalnızca geliştirme yedeği).

## Sohbet soyu (devir, çatal, bağlam devri)

Masaüstünün `kv` tablosundaki devir kayıtları `conversations.handoff.listAll` ile okunur
(`mapHandoffList`). `fork`, `handoff`, `inline-handoff` ve `context-handoff` kipleri tanınır;
bilinmeyen kipler atlanır. Sohbet başlığının altındaki soy satırı (`describeHandoffLineage`)
"… sohbetinden çatallandı / devredildi / yeni bağlama taşındı" der ve kaynak aynı görevdeyse ona
geçirir. Bağlam devri telefondan başlatılamaz; kayıt yalnızca okunur (bağlamı zaten teslim
edilmiştir, `contextDelivered: true`).

## Kurallar

- Yalnızca `remote-surface.ts` izin listesindeki yordamlar/konular çağrılır (`wire-client.ts`
  `REMOTE_PROCEDURES`/`REMOTE_TOPICS`). Yeni bir uç nokta gerekirse masaüstü izin listesi ve
  `remote-access.md` birlikte güncellenir; mobil tarafta tek başına eklenmez.
- Eşleştirme sırrı yalnızca güvenli depoya yazılır; düz `localStorage`/Preferences yok. Sır
  loglanmaz, hata/arayüz metnine konmaz. Tarayıcıda (yerel olmayan ortam) bellek deposu kullanılır.
- Manifest: `INTERNET`, `POST_NOTIFICATIONS`, `VIBRATE`; arka plan bildirimleri için
  `FOREGROUND_SERVICE(_SPECIAL_USE)`, `RECEIVE_BOOT_COMPLETED`, `ACCESS_NETWORK_STATE`. `usesCleartextTraffic` LAN `ws://` adresleri için gerekir (taşıma
  uygulama katmanında şifreli). `capacitor.config.ts` `androidScheme: 'http'` ile `ws://` karma
  içerik sayılmaz; `localhost` güvenli bağlam olduğundan WebCrypto çalışır.
- Telefondan açılabilen sohbetler yalnızca ACP sohbetleridir; terminal (PTY) oturumları gösterilir
  ama açılamaz.

## Derleme

```bash
export ANDROID_HOME=$HOME/Library/Android/sdk JAVA_HOME=$(/usr/libexec/java_home -v 21)
cd apps/orkestra-mobile
pnpm exec vite build && pnpm exec cap sync android
cd android && ./gradlew assembleDebug --no-daemon && ./gradlew --stop
# yerel (JVM) birim testleri: ./gradlew :app:testDebugUnitTest --no-daemon
# çıktı: android/app/build/outputs/apk/debug/app-debug.apk
```

GitHub girişini açmak için `vite build` öncesinde `VITE_ORKESTRA_GITHUB_CLIENT_ID=<istemci kimliği>` verilir.

Testler: `pnpm exec vitest run` (`apps/orkestra-mobile` içinde); tür denetimi:
`pnpm exec tsgo --noEmit -p tsconfig.json`.
