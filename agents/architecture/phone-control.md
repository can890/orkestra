# Telefon kontrolü (`orkestra-phone`)

Masaüstündeki ajanların, eşleşmiş Android telefonu **kablosuz** kullanabilmesi: ekran görüntüsü
alma, ekrandaki öğeleri okuma, dokunma, kaydırma, yazma, uygulama açma. Masaüstündeki
"Bilgisayar kullanımı" (`orkestra-computer`) özelliğinin telefon karşılığıdır.

Taşıma yeni değildir: telefonun yerel arka plan servisi (`AgentActivityService` → `HostLink`)
masaüstüne zaten şifreli `notifications` yardımcı kanalıyla bağlanır (LAN / Tailscale / wss
tünel; bkz. `remote-access.md` §4.5). Telefon kontrolü aynı oturumu kullanır; ADB, USB ya da
bulut yoktur.

## 1. Rıza ve kilitler

- **Telefonda açık rıza (varsayılan KAPALI).** Sovra → Ayarlar → "Telefon kontrolü" anahtarı
  açılmadan telefon komut konusuna hiç abone olmaz.
- **Android erişilebilirlik servisi** (`PhoneControlAccessibilityService`) kullanıcı tarafından
  Android Ayarlar → Erişilebilirlik'ten açılır. Kapalıyken her komut açıklayıcı hatayla döner.
- Kontrol açıkken telefonda kalıcı bir bildirim görünür ("Telefon kontrolü açık", son eylem,
  **Durdur** düğmesi). Durdur, anahtarı kapatır ve aboneliği hemen bırakır.
- Telefon parola alanına (`AccessibilityNodeInfo.isPassword()`) yazmayı reddeder.
- **Güvenli pencere kilidi** (`SecureWindowGuard`, APK 1.2.92+): ekran görüntüsü Android'in
  "güvenli pencere" hatasıyla dönerse (bankacılık, parola yöneticisi, doğrulayıcı), o uygulama ön
  planda kaldığı sürece `ui_tree`, `tap`, `long_press`, `swipe` ve `type_text` reddedilir; böylece
  ekran görüntüsü alınamayan içerik erişilebilirlik ağacından metin olarak da okunamaz. `press`,
  `open_app` ve yeni `screenshot` serbesttir (uygulamadan çıkılabilsin); ön plandaki uygulama
  değişince ya da ekran görüntüsü yeniden alınabilince kilit kalkar. Sınır: kilit ancak bir ekran
  görüntüsü denemesinden sonra devreye girer.
- Masaüstü aracı yalnızca yerel (SSH olmayan) ACP sohbetlerine ve en az bir eşleşmiş cihaz
  telefon kontrolünü açık bildirmişse eklenir (§4).

## 2. Koordinat uzayı ("ekran koordinatları")

Tüm koordinatlar (ekran görüntüsü pikselleri, `ui_tree` sınırları, `tap`/`swipe` girdileri) aynı
ölçeklenmiş uzaydadır:

- `scale = min(1, 720 / min(gerçekGenişlik, gerçekYükseklik))` (gerçek = fiziksel ekran pikseli,
  geçerli yönelimde, sistem çubukları dahil).
- Ekran koordinatı = gerçek piksel × `scale` (yuvarlanır). Telefon girdiyi `/ scale` ile geri
  çevirir. Durumsuzdur: telefon her komutta `scale`'i yeniden hesaplar.
- Dikey 1220×2712 ekran → 720×1600 ekran koordinatı.

## 3. Wire sözleşmesi (`phoneControl` alanı, yalnızca `notifications` kanalı)

Masaüstü bu alanı **oturum başına** kurar: hangi cihazın çağırdığını bilir. Bu yüzden girdi ve
olaylarda cihaz kimliği taşınmaz. `@orkestra/wire/remote/node` sunucusunun `channelControllers`
değeri bir denetleyici ya da `(info: RemoteSessionInfo) => Controller` fabrikası olabilir.

### 3.1 `phoneControl.commands` (eventStream, anahtar yok)

Telefon, kontrol açıksa `welcome` sonrasında `{"kind":"attach","topic":"phoneControl.commands"}`
ile abone olur. Bu abonelik başarısız olursa (eski masaüstü) bildirim oturumu **düşürülmez**.
Olay (`update.delta.event`):

```json
{"type":"command","id":"<uuid>","tool":"tap","args":{"x":360,"y":820},"issuedAt":1764240000000}
```

### 3.2 `phoneControl.hello` (procedure)

Telefon abone olduktan hemen sonra ve durum değişince çağırır:

```json
{"enabled":true,"accessibility":true,"device":{"model":"Pixel 9","android":"16","width":720,"height":1600,"scale":0.5902}}
```

Çıktı: `{"accepted":true}`. Masaüstü cihazın telefon kontrolü durumunu (kalıcı olarak `enabled`)
ve canlı durumunu (bağlı mı, erişilebilirlik açık mı, ekran boyutu) tutar. `enabled:false`
gelirse cihaz kontrol dışı sayılır.

### 3.3 `phoneControl.respond` (procedure)

Telefon her komutu yürütüp sonucu gönderir:

```json
{"id":"<uuid>","ok":true,"text":"Tapped (360, 820).","image":{"data":"<base64>","mimeType":"image/jpeg","width":720,"height":1600}}
{"id":"<uuid>","ok":false,"error":"Accessibility service is off. Ask the user to enable Sovra in Settings > Accessibility."}
```

Sınırlar: `text` ≤ 64 KiB, `error` ≤ 2 KiB, `image.data` ≤ 4 MiB base64 (JPEG ya da PNG). Bilinmeyen
`id` sessizce yok sayılır (`{"accepted":false}`). Masaüstü bir komutu en çok 25 sn bekler, sonra
zaman aşımı hatası verir.

### 3.4 Masaüstü davranışı (uygulama notları)

- Girdi doğrulaması izin listesinde ve sözleşmede yapılır; ihlal `CONTRACT_MISMATCH` döner.
  Masaüstü hoşgörülüdür: `hello.device` ve `respond.image.width/height` isteğe bağlıdır;
  `ok:true` yanıtında `text` ve `image` ikisi de yoksa ajana "Done." gösterilir.
- `respond` yalnızca komutu alan oturumdan kabul edilir; başka oturumdan, zaman aşımından sonra ya da
  oturum kapandıktan sonra gelen yanıt `{"accepted":false}` alır.
- Komutlar cihaz başına sıralıdır: telefon aynı anda tek komut alır (yanıt ya da zaman aşımı
  gelmeden sonraki gönderilmez).
- `hello` `enabled:false` derse bekleyen komutlar hemen reddedilir. Oturum kapanınca (bağlantı
  koptu, yerine yenisi geldi, cihaz iptal edildi) bekleyen komutlar "phone disconnected" hatasıyla
  reddedilir.
- `args`: masaüstü yalnızca ajanın verdiği isteğe bağlı alanları gönderir (varsayılanları telefon
  uygular); koordinatlar ve süreler tam sayıya yuvarlanır; `type_text` her zaman `replace`
  (boolean) taşır; `open_app.name` ve `list_apps.query` kırpılır, boş `query` gönderilmez.
- Kalıcı durum: `kv` tablosunda `phone-control:state` (cihaz başına yalnızca `enabled`); cihaz
  iptal edilince silinir. Masaüstü cihaz listesi `phoneControl: {enabled, connected,
  accessibility} | null` gösterir.

## 4. Araçlar (`orkestra-phone` MCP sunucusu)

| Araç | Girdi | Telefonun yaptığı |
| --- | --- | --- |
| `screenshot` | — | `takeScreenshot` → ölçekli JPEG (kalite ~70); metin: boyut + ön plandaki paket |
| `ui_tree` | — | Etkin pencerelerdeki görünür düğümler: metin/açıklama/kimlik/sınıf, tıklanabilir/düzenlenebilir/kaydırılabilir/seçili bayrakları, sınırlar ve merkez (ekran koordinatı). Düz metin, ≤ 64 KiB |
| `tap` | `x`, `y` | `dispatchGesture` tek dokunuş |
| `long_press` | `x`, `y`, `duration_ms?` (300–3000, vars. 600) | Uzun basma |
| `swipe` | `from_x`, `from_y`, `to_x`, `to_y`, `duration_ms?` (50–3000, vars. 300) | Kaydırma |
| `type_text` | `text` (≤ 2000), `replace?` (vars. false) | Odaktaki düzenlenebilir alana `ACTION_SET_TEXT` (replace değilse mevcut metne ekler). Odak yoksa ya da parola alanıysa hata |
| `press` | `key`: `back` \| `home` \| `recents` \| `notifications` \| `quick_settings` \| `enter` \| `lock_screen` | Genel eylem; `enter` için odaktaki alanda `ACTION_IME_ENTER` |
| `open_app` | `package?` ya da `name?` (biri zorunlu) | Başlatıcı niyetiyle açar; ad eşleşmezse en yakın adayları listeler |
| `list_apps` | `query?` | Başlatıcıda görünen uygulamalar (etiket + paket), ≤ 200 |
| `wait` | `seconds` (0.1–10) | Yalnızca masaüstünde bekler (telefona gitmez) |

Ekran kapalıysa ya da kilitliyse (`PowerManager.isInteractive()` / `KeyguardManager`) eylemler
"ekran kapalı/kilitli, kullanıcıdan açmasını iste" hatası döner.

## 5. Kod yerleşimi

- Wire sunucu fabrikası: `packages/wire/src/remote/node/server.ts`.
- Masaüstü: `apps/orkestra-desktop/src/core/features/phone-control/` — `api/contract.ts`
  (sözleşme ve sınırlar), `node/phone-control-hub.ts` (oturum başına denetleyici, komut merkezi,
  kalıcı `enabled`), `node/kv-persistence.ts`, `node/phone-agent-tools.ts` +
  `node/phone-tool-definitions.ts` (`orkestra-phone`, araç sunucusu kimliği `phone`);
  `remote-access/node/remote-surface.ts` `REMOTE_PHONE_CONTROL_*` izin listesi;
  `remote-access/node/remote-access-service.ts` `attachPhoneControl`; `main/bootstrap/boot/agent-tools.ts`
  ve `phases/services.ts` bağlama (araç yalnızca ACP sohbet listesinde).
- Android: `apps/orkestra-mobile/android/.../phonecontrol/` (erişilebilirlik servisi, komut
  yürütücü, ölçek); `agentnotify/HostLink.java` aboneliği; ayar köprüsü ve
  `SettingsScreen.tsx` anahtarı.
