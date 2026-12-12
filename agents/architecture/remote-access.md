# Uzak erişim (mobil geçit) protokolü

Telefon uygulaması, masaüstündeki Orkestra'ya ağ üzerinden doğrudan bağlanır (aynı yerel ağ ya da
Tailscale). Sunucu/bulut yoktur; ajanlar ve sağlayıcı token'ları masaüstünde kalır. Bu belge
istemcinin **tek kaynağıdır**; istemci bu belgeye göre yazılır.

Kod yerleşimi:

- Taşıma ve şifreleme: `packages/wire/src/remote/` (`@orkestra/wire/remote` istemci + ortak,
  `@orkestra/wire/remote/node` sunucu).
- Masaüstü servisi, izin listesi, QR yükü: `apps/orkestra-desktop/src/core/features/remote-access/`.
- İzin listesinin tek kaynağı: `node/remote-surface.ts`. Bu belgedeki liste onunla eşleşmek
  zorundadır (`remote-surface.test.ts` denetler).

## 1. Genel bakış

1. Kullanıcı masaüstünde **Ayarlar → Mobil erişim** sayfasından özelliği açar (varsayılan
   **kapalı**; kapalıyken hiçbir port dinlenmez) ve "QR kodu oluştur" der.
2. Telefon QR'ı okur (§2), adreslerden birine WebSocket açar, el sıkışır (§4), sonra normal
   `@orkestra/wire` konuşmasını (call/attach/snapshot/...) şifreli çerçeveler içinde yürütür (§5).
3. Masaüstü yalnızca bir izin listesini sunar (§7). Listede olmayan her şey reddedilir.
4. Kullanıcı cihazı iptal edince açık bağlantı hemen kapanır ve sır silinir (§8).

İstemci TypeScript ise `@orkestra/wire/remote` içindeki `connectRemoteTransport` el sıkışmayı ve
şifrelemeyi eksiksiz yapar; §4-§6 başka dilde yazan ya da kütüphaneyi denetleyen içindir.

## 2. QR yük şeması

QR içeriği boşluksuz UTF-8 **JSON metnidir** (başka önek yok). Elle giriş için "Kodu kopyala"
düğmesi aynı metni panoya koyar. Şema (`api/pairing-payload.ts`, zod ile doğrulanır):

```json
{"k":"orkestra-pair","v":1,"h":"<masaüstü uuid>","n":"Ornek-Mac","a":["192.168.1.20","100.101.102.103"],"p":51234,"d":"<cihaz uuid>","s":"<43 karakter base64url>"}
```

| Alan | Anlam |
| --- | --- |
| `k` | Her zaman `"orkestra-pair"`. Başka değer: bu QR bizim değil, reddet. |
| `v` | Protokol sürümü, şimdilik `1`. Bilmediğin sürümde eşleşme yapma. |
| `h` | Masaüstü kimliği (`hostId`). Telefon bağlantıları buna göre saklar/ayırt eder. |
| `n` | Masaüstü adı (görüntüleme). |
| `a` | Aday IPv4 adresleri, en çok 6: önce LAN (10/8, 172.16/12, 192.168/16), sonra Tailscale (100.64.0.0/10). Sırayla dene. |
| `p` | WebSocket portu (1–65535). |
| `d` | Bu eşleştirmeye ayrılmış **cihaz kimliği** (`deviceId`, `^[A-Za-z0-9_-]{8,64}$`). El sıkışmada kullanılır. |
| `s` | 32 baytlık **eşleştirme sırrı**, base64url (dolgusuz, tam 43 karakter). Gizlidir. |

Kurallar:

- QR **10 dakika** geçerlidir ve yalnızca bir cihaz içindir; ilk başarılı el sıkışmada cihaz
  "eşleşmiş" olur ve sır kalıcı cihaz anahtarına dönüşür (süre sınırı kalkar). Süresi dolan ya da
  iptal edilen eşleştirmeyle bağlanmak `AUTH_FAILED` verir.
- Telefon `d`, `s`, `h` ve adresleri **güvenli depoda** (Android Keystore ile şifreli) saklar. `s`
  loglanmaz, hata mesajına konmaz, ekranda gösterilmez.
- Her bağlantıda sunucunun gönderdiği `welcome.addresses`/`welcome.port` (§4) ile kayıtlı adresler
  güncellenir (DHCP ile IP değişirse). Port değişirse yeniden eşleşmek gerekir.
- QR en çok 331 bayt (QR sürüm 14, düzey M) olacak şekilde üretilir.

## 3. Taşıma

- WebSocket, **düz `ws://`** (şifreleme uygulama katmanındadır): `ws://<adres>:<port>/orkestra-remote/v1`.
  IPv6 adres köşeli parantezle yazılır. Yol dışındaki istekler reddedilir.
- Android/Capacitor: WebView'ın `ws://` (cleartext) trafiğine izin vermesi gerekir
  (`android:usesCleartextTraffic="true"` ya da `network_security_config` ile özel ağ adresleri).
- Alt protokol/başlık gerekmez. WebSocket `binaryType = "arraybuffer"`.
- Bağlantı öncesi (el sıkışma) çerçeveleri **metin** (JSON), el sıkışma sonrası çerçeveler
  **ikili**dir. Sunucuda sıkıştırma (permessage-deflate) kapalıdır.
- Üst sınır: tek WebSocket mesajı 4 MiB (`REMOTE_MAX_FRAME_BYTES`). Aşan Wire yanıtı sunucuda
  `SERIALIZATION` hatasına çevrilir; geçmiş sayfalarını küçük tut (`limit` ≤ 50).
- Her cihaz için aynı anda **tek** ana oturum: yeni bağlantı eskisini `4409` ile kapatır. Buna ek
  olarak her cihaz, ana oturumu düşürmeden **yardımcı kanal** başına bir oturum açabilir (§4.5);
  aynı kanalın yeni oturumu yalnızca o kanalın eski oturumunu `4409` ile kapatır.
- Sunucu sınırları: en çok 8 eşzamanlı ana oturum (yardımcı kanal oturumları ayrıca kanal başına
  8), 32 bekleyen el sıkışma (adres başına 6).
- Kimlik doğrulama öncesi korumalar (`ws-listener.ts`, sırrı bilmeyen istemciye karşı): en çok 128
  TCP bağlantısı (yerel ağ adresi başına 24, loopback yani tünel süreci için 64); yükseltme isteğini
  8 sn içinde tamamlamayan bağlantı kapatılır; el sıkışma bitene dek bağlantı başına en çok 8 KiB
  ham veri kabul edilir (büyük çerçeve tamponlanmaz); reddedilen soket kapanış yanıtı gelmese de
  2 sn sonra zorla kapatılır. WebSocket olmayan istek `426` alır.
- Tünel (ör. `cloudflared`) arkasında tüm internet istemcileri `127.0.0.1` olarak görünür. Eş adresi
  loopback ise hız sınırı anahtarı tünelin yazdığı `CF-Connecting-IP` (yoksa `X-Forwarded-For`'un
  son halkası) olur ve `tunnel:<ip>` biçiminde günlüğe geçer; loopback dışındaki eşlerde bu
  başlıklara güvenilmez.

## 4. El sıkışma ve anahtar türetme

Tüm baytlar **base64url** (RFC 4648 §5, dolgusuz) olarak JSON'da taşınır.

### 4.1 Adımlar

1. **İstemci → sunucu** (metin, ≤ 512 bayt):
   `{"t":"hello","v":1,"deviceId":"<d>","clientNonce":"<base64url 32 bayt>"}`
   `clientNonce` her bağlantıda yeni, kriptografik rastgele 32 bayttır.
2. **Sunucu → istemci** (metin): `{"t":"challenge","v":1,"serverNonce":"<base64url 32 bayt>"}`.
   Cihaz bilinmese de, iptal edilmiş de olsa sunucu **aynı şekilde** `challenge` döner (cihazın
   var olup olmadığı sızmaz); reddetme 3. adımdan sonra olur.
3. İki taraf anahtarları türetir (§4.2). İstemci kimlik doğrulama çerçevesini gönderir:
   **İstemci → sunucu** (ikili, şifreli, sayaç 0), düz metni UTF-8 JSON:
   `{"t":"auth","v":1,"deviceId":"<d>","clientName":"Pixel 9","platform":"android"}`
   (`clientName`, `platform` isteğe bağlı; ≤ 64 karakter, masaüstü listesinde görünür).
4. Sunucu çerçeveyi çözer. Çözülemezse/`deviceId` uyuşmazsa **`AUTH_FAILED`** (§6). Başarıda
   **Sunucu → istemci** (ikili, şifreli, sayaç 0):
   `{"t":"welcome","v":1,"hostId":"…","hostName":"…","addresses":["192.168.1.20"],"port":51234}`
5. **İstemci `welcome` çerçevesini çözüp doğrulamadan hiçbir Wire mesajı göndermez.** Bu, sunucunun
   sırrı bildiğini kanıtlar (sahte sunucu yanıt üretemez). Doğrulanamazsa bağlantıyı kapat ve
   hata olarak `AUTH_FAILED` ele al.

"Her tarafın ilk şifreli çerçevesi anahtar sahipliğini kanıtlar": istemcinin `auth`'u istemciyi,
sunucunun `welcome`'ı sunucuyu doğrular. Sunucu, `auth` doğrulanmadan önce hiçbir şifreli çerçeve
göndermez ve hiçbir Wire mesajı işlemez.

### 4.1.1 Yardımcı kanallar (`channel`)

`auth` çerçevesi isteğe bağlı `"channel":"<ad>"` taşıyabilir (`^[a-z][a-zA-Z0-9-]{0,31}$`). Üç
yardımcı kanal vardır:

- **`notifications`** — telefonun arka plan bildirim ve telefon kontrolü servisi (§4.5).
- **`heySovra`** — telefonun arka plan Hey Sovra uyandırma servisi (§4.6).
- **`heySovraWatch`** — akıllı saatin (Wear OS / Galaxy Watch) bağımsız Hey Sovra sesli asistan ve görev takip kanalı (§4.7).

Aynı cihaz, ana oturumunun yanında `notifications`, `heySovra` ve `heySovraWatch` kanallarını **eşzamanlı** açık
tutabilir; bir kanaldaki yeni oturum yalnızca aynı kanalın eski oturumunu `4409` ile kapatır. Kanal
isteyen istemciyi sunucu `welcome` içinde aynı `"channel"` alanını yansıtarak kabul eder; sunmadığı
kanal için `PROTOCOL` (`4400`) ile reddeder. Kanalı tanımayan **eski sunucu** alanı yok sayar ve
`welcome`'da yansıtmaz: istemci bunu görünce bağlantıyı **hemen kapatmalıdır** (aksi halde ana
oturumun yerine geçmiş olur). Bozuk kanal adı `AUTH_FAILED` sayılır.

### 4.2 Anahtar türetme (standart HKDF-SHA256)

```
secret       = base64url_decode(QR.s)                   // 32 bayt
salt         = clientNonce ‖ serverNonce                // 64 bayt (bayt birleştirme)
key_c2s      = HKDF-SHA256(ikm=secret, salt=salt, info=UTF8("orkestra-remote/v1 c2s"), L=32)
key_s2c      = HKDF-SHA256(ikm=secret, salt=salt, info=UTF8("orkestra-remote/v1 s2c"), L=32)
```

İstemci `key_c2s` ile **şifreler**, `key_s2c` ile **çözer**; sunucu tersini yapar. WebCrypto:
`importKey("raw", secret, "HKDF", false, ["deriveKey"])` ardından
`deriveKey({name:"HKDF",hash:"SHA-256",salt,info}, base, {name:"AES-GCM",length:256}, false, ["encrypt","decrypt"])`.
Anahtarlar çıkarılamaz (`extractable:false`) türetilir; sır ve anahtarlar asla loglanmaz.

### 4.3 Çerçeve biçimi (el sıkışma sonrası her ikili WebSocket mesajı)

```
frame      = counter(8 bayt, big-endian, işaretsiz) ‖ ciphertext ‖ tag(16 bayt)
nonce(12)  = direction(4 bayt, big-endian) ‖ counter(8 bayt, big-endian)
direction  = 0x00000001 (istemci→sunucu)   0x00000002 (sunucu→istemci)
AEAD       = AES-256-GCM, AAD = counter'ın 8 baytı, tag 128 bit
```

- Sayaç her yönde **0'dan** başlar, her çerçevede **tam 1** artar (el sıkışmanın `auth`/`welcome`
  çerçeveleri 0'dır; ilk Wire/ping çerçevesi 1).
- Alıcı, beklenen sayaçtan farklı bir çerçeveyi (**tekrar, atlanmış, sırasız**) ya da etiketi
  doğrulanmayan çerçeveyi reddeder ve bağlantıyı `4401` ile kapatır. Aynı nonce ile iki kez
  şifreleme yapılmaz (sayaç yeniden kullanılmaz; yeni bağlantıda yeni nonce'lar → yeni anahtarlar).
- Aralık: sayaç 2^53−1'i geçemez (pratikte sınırsız).
- Bir bağlantıda kayıttan oynatma yeni bağlantıda işe yaramaz: anahtarlar `serverNonce`'a bağlıdır.

### 4.4 Şifreli çerçevenin düz metni (el sıkışma sonrası, sayaç ≥ 1)

UTF-8 JSON, üç tür:

- `{"t":"wire","m":<WireMessage>}` — Wire mesajı (§5).
- `{"t":"ping"}` — istemci her **25 sn**'de gönderir; sunucu `{"t":"pong"}` döner.
- `{"t":"pong"}`.

70 sn boyunca karşıdan hiçbir çerçeve gelmezse bağlantı ölü sayılıp kapatılır (iki yan da).
Çözülemeyen/tanınmayan düz metin bağlantıyı `4400` ile kapatır.

### 4.5 Arka plan bildirim kanalı (`notifications`)

Telefonun yerel (Java) ön plan servisi, ana uygulama kapalıyken de eşleşmiş her bilgisayara bu
kanaldan bağlanır. Kanal oturumu yalnızca ajan etkinliği akışını (`remote-surface.ts`
`REMOTE_NOTIFICATIONS_*`): `agentActivity.getSnapshot` ve `agentActivity.events`; ve telefon kontrolü
bağlıysa `phoneControl.*` alanını (`REMOTE_PHONE_CONTROL_*`, aşağıda) görür; `heySovra.*` dahil
başka her yol `UNKNOWN_PROCEDURE`/`UNKNOWN_TOPIC` ile reddedilir. Aynı eşleştirme sırrıyla açıldığı
için ek bir yetki sınırı değildir; amaç sürekli açık bağlantının yüzeyini küçültmektir. Cihaz iptali
(§8) ana ve tüm yardımcı kanal oturumlarını `4403` ile kapatır. Masaüstü cihaz listesi kanal
bağlantısını ayrıca gösterir (`notificationsConnected`).

Akış: istemci önce `attach` (`agentActivity.events`), sonra `call` (`agentActivity.getSnapshot`)
gönderir; snapshot'taki `revision`'dan eski olayları yok sayar. Olaylar `update.delta.event`
içindedir: `upsert` (`entry` + `alert`), `remove`, `publishing` (masaüstü ayarı değişti → snapshot
yeniden çekilir). Kayıt alanları: `conversationId`, `projectId`, `taskId`, `state`
(`working` | `needs-approval` | `asked-question` | `finished` | `failed`), `title`, `projectName`,
`providerName`, `preview` (≤ 240 karakter, tek satır), `stateChangedAt`, `startedAt`, `revision`.
Snapshot en çok 40 kayıt ve 64 KiB'tır; biten/başarısız sonuçlar host'ta 30 dk tutulur. Sohbet
içeriği, dosya yolu ya da komut çıktısı taşınmaz. Masaüstü ayarı **Ayarlar → Mobil erişim →
"Publish agent activity to paired devices"** (varsayılan açık) kapatılınca snapshot boş döner ve
olay gönderilmez (yalnızca tek bir `publishing:false` olayı).

**Telefon kontrolü** (`orkestra-phone`; tam sözleşme [`phone-control.md`](phone-control.md)): aynı
kanal ayrıca `phoneControl.commands` (eventStream, anahtar yok), `phoneControl.hello` ve
`phoneControl.respond` sunar. Bu alan yalnızca bu kanalda ve **oturum başına** kurulur
(`channelControllers` değeri `(info: RemoteSessionInfo) => Controller` fabrikasıdır; oturumun
`deviceId`'si denetleyiciye bağlanır, oturum kapanınca denetleyici `dispose` edilir ve bekleyen
komutlar "phone disconnected" hatasıyla reddedilir). Telefon, kontrol açıksa `welcome` sonrasında
`attach phoneControl.commands` yapar ve `hello` çağırır; bu abonelik başarısız olursa (eski
masaüstü) bildirim oturumu düşürülmez. Girdiler izin listesinde sözleşme şemasıyla korunur
(`respond.text` ≤ 64 KiB, `respond.error` ≤ 2 KiB, `respond.image.data` ≤ 4 MiB base64 JPEG/PNG);
ihlal `CONTRACT_MISMATCH`. Ana oturum bu alanı hiç görmez. Masaüstü cihaz listesi durumu
`phoneControl: {enabled, connected, accessibility} | null` olarak gösterir; `enabled` kalıcıdır ve
cihaz iptal edilince silinir.

### 4.6 Arka plan Hey Sovra uyandırma kanalı (`heySovra`)

Telefonun arka plan Hey Sovra uyandırma servisi (`HeySovraWakeService`), bildirim servisiyle aynı
cihazda çakışmadan (`4409` düşmesi olmadan) bağlanabilmek için ayrı `heySovra` yardımcı kanalını
kullanır. Bu kanal (`remote-surface.ts` `REMOTE_HEY_SOVRA_*`) yalnızca sıkı şema korumalı
`heySovra.processVoiceClip`, `heySovra.transcribePartial`, `heySovra.verifySpeaker`,
`heySovra.sendMessage`, `heySovra.claimWake`, `heySovra.cancelListen`, `heySovra.getSyncSnapshot`,
`heySovra.mergeSyncSnapshot`, `heySovra.resolveConfirmation` ve `heySovra.resolveAgentPermission`
yordamlarını ve `heySovra.events` canlı akışını açar.
Diğer tüm `heySovra.*`, `agentActivity.*`, `phoneControl.*` ve ana yüzey uç noktaları
`UNKNOWN_PROCEDURE`/`UNKNOWN_TOPIC` ile reddedilir. Cihaz iptali (§8) bu kanalın oturumunu da
`4403` ile kapatır.

### 4.7 Akıllı saat Hey Sovra kanalı (`heySovraWatch`)

Wear OS akıllı saat uygulaması (ör. Galaxy Watch 8 Classic), telefon üzerinden otomatik eşitlenen
eşleşme kaydıyla veya kendi eşleşmesiyle bağlandığında telefonun `heySovra` veya `notifications`
servislerini `4409` ile düşürmemek için `heySovraWatch` yardımcı kanalını kullanır. Bu kanal
(`remote-surface.ts` `REMOTE_HEY_SOVRA_WATCH_*`) yalnızca `heySovra.processVoiceClip`,
`heySovra.verifySpeaker`, `heySovra.sendMessage`, `heySovra.claimWake`, `heySovra.cancelListen`,
`heySovra.getState`, `heySovra.newConversation` ve `heySovra.setSettings`
yordamlarını ve biten görev bildirimlerini anında saate ulaştıran `heySovra.events` canlı akışını
açar.

## 5. Wire konuşması

`wire` zarfı içindeki `m`, `@orkestra/wire`'ın `WireMessage` türüdür (JSON). Tür tanımı:
`packages/wire/src/api/protocol.ts`. İstemci için en kolay yol `@orkestra/wire/rpc` kullanmaktır:

```ts
import { connect, client, reconnectingTransport } from '@orkestra/wire/rpc';
import { connectRemoteTransport, base64UrlDecode, RemoteHandshakeError } from '@orkestra/wire/remote';

const secret = base64UrlDecode(payload.s)!; // Uint8Array(32)
const transport = reconnectingTransport(async () => {
  for (const address of payload.a) {
    try {
      return await connectRemoteTransport({
        address, port: payload.p, deviceId: payload.d, secret,
        clientName: 'Pixel 9', platform: 'android',
      });
    } catch (error) {
      if (error instanceof RemoteHandshakeError && !error.retryable) throw error;
    }
  }
  throw new Error('Masaüstüne ulaşılamadı');
}, { shouldRetry: (error) => !(error instanceof RemoteHandshakeError && !error.retryable) });
await transport.ready();
const connection = connect(transport);
```

`connect(transport)` döndürdüğü bağlantıyla `domainClient` benzeri istemciler kurulur; masaüstü
sözleşmeleri `apps/orkestra-desktop/src/core/features/*/api/` altındadır (yol adları §7).

Wire yolları `alan.uç.nokta` biçimindedir (ör. `conversations.acp.sendPrompt`); canlı konular
`konuKimliği` ya da `konuKimliği|<anahtar JSON>` (ör.
`conversations.acp.session.state|{"conversationId":"…"}`).

Uzak oturumda **yoktur**: ikili (blob) kanallar ve dosya yükleme/indirme. `blob-*` mesajları ve
`call.upload` taşıyan çağrılar bağlantıyı `4400` ile kapatır.

Reddedilen çağrı: `result` mesajı `ok:false`, `code:"UNKNOWN_PROCEDURE"` (yordam) ya da
`UNKNOWN_TOPIC` (canlı konu) ile döner; girdi izin kuralına uymuyorsa `CONTRACT_MISMATCH`.

## 6. Hata kodları

Şifre çözülmeden önce sunucu tek bir metin çerçevesi gönderebilir, ardından bağlantıyı kapatır:

`{"t":"error","code":"<KOD>","message":"…","retryAfterMs":30000}`

| Kod | WebSocket kapanış kodu | Anlam | İstemci davranışı |
| --- | --- | --- | --- |
| `AUTH_FAILED` | 4401 | Yanlış sır, bilinmeyen/iptal/süresi dolmuş cihaz, bozuk/tekrar edilmiş çerçeve | **Yeniden deneme yok.** Kullanıcıya "yeniden eşleştir" göster |
| `RATE_LIMITED` | 4429 | Başarısız denemeler çok fazla (adres ya da cihaz başına) | `retryAfterMs` sonra dene |
| `VERSION_UNSUPPORTED` | 4426 | `hello.v` desteklenmiyor | Uygulamayı/masaüstünü güncelle |
| `PROTOCOL` | 4400 | Bozuk hello/zarf, yasak mesaj | Hata; yeniden deneme anlamsız |
| `BUSY` | 4503 | Bekleyen el sıkışma/oturum sınırı | Kısa beklemeyle yeniden dene |

Yalnızca kapanış kodu olarak görülenler: `4403` (cihaz **iptal edildi**; sır silindi → eşleşmeyi
sil), `4408` (el sıkışma 10 sn'de bitmedi), `4409` (aynı cihazın yeni oturumu eskisini değiştirdi),
`4413` (çerçeve çok büyük), `1001` (masaüstü özelliği kapattı / boşta zaman aşımı).

Hız sınırı: 60 sn içinde 5 başarısız el sıkışma → adres (ve ayrıca cihaz kimliği) 30 sn kilitlenir;
her tekrarda iki katına çıkar (üst sınır 15 dk). Başarılı el sıkışma sayacı sıfırlar. El sıkışma
10 sn içinde tamamlanmalıdır.

## 7. İzinli yüzey (`remote-surface.ts`)

**Varsayılan reddet.** Aşağıdaki liste tamdır; yeni uç noktalar kendiliğinden eklenmez. Hiçbir
koşulda açılmaz: secret'lar/token'lar, SSH kimlik bilgileri, hesap/sağlayıcı oturum açma, terminal
ve PTY, dosya okuma/yazma, ayar değiştirme, proje/görev oluşturma-silme, MCP, entegrasyonlar,
`remoteAccess` (eşleştirme) alanı.

### 7.1 İzinli yordamlar (`call`)

| Yol | Not |
| --- | --- |
| `projects.resolveRepositoryDestination` | `{host:{type:"local"}, name}`; yeni yerel proje klasörü yolu |
| `projects.createProject` | `{type:"local", name, path, initGitRepository?}`; yeni yerel proje başlatır |
| `projects.ensureFreeChatProject` | Projesiz serbest sohbetler için dahili çalışma alanını hazırlar |
| `tasks.createTask` | `{id(uuid), projectId, taskConfig(ACP), workspaceConfig}`; yeni görev ve ilk ACP sohbetini başlatır |
| `tasks.deleteTask` | `{projectId, taskId}`; telefondan sohbeti siler. Uzak yüzey seçenekleri zorlar: yalnız sohbet kayıtları silinir, worktree ve dal korunur |
| `tasks.moveTaskToProject` | `{taskId, toProjectId, chatTitle?(1..200), createdProject?}`; sohbet görevini başka bir projeye taşır |
| `tasks.taskList.rename` | `{key:{projectId}, input:{taskId, newName(1..200)}, mutationId?}` (veya kısa biçim `{projectId, taskId, newName}`); görev adını değiştirir |
| `mementos.getSidebarSnoozes` | yok | Etkin görev ertelemelerini listeler |
| `mementos.patchSidebarSnooze` | sıkı | Bir görevi 30 dakika, 2 saat veya 24 saat erteler ya da erken uyandırır |
| `conversations.getConversations` | Tüm sohbetler |
| `conversations.getConversationsForTask` | `{projectId, taskId}` |
| `conversations.getConversationsForProject` | `{projectId}` |
| `conversations.createConversation` | `{id(uuid), projectId, taskId, provider, title, type:"acp", initialPrompt?}`; yeni ACP sohbeti başlatır |
| `conversations.renameConversation` | `{conversationId, name(1..200)}`; sohbet başlığını günceller |
| `conversations.markConversationSeen` | `{conversationId}` |
| `conversations.readMediaPreview` | `{conversationId, uri, offset?, maxBytes?}`; hassas yollar hariç parçalı salt-okunur okuma. Dosya boyutu sınırı yok (`offset` serbest); çağrı başına `maxBytes` ≤ 8 MiB (base64 ile 16 MiB çerçeveye sığar). Yanıttaki `maxChunkBytes` yeni sunucuyu belirtir; yoksa eski sunucu (80 MB dosya / 40 MB konum sınırı). Uzak (SSH) çalışma alanındaki sohbetlerde dosya Mac'te değil sohbetin hostunda okunur (files runtime `offset` → SFTP → sıralı akış; yalnızca istenen aralık); host telefondan değil sohbetten gelir, aynı hassas yol listesi gerçek (symlink çözülmüş) yola da uygulanır; eksik dosya `Dosya bulunamadı (<SSH bağlantı adı>).` |
| `conversations.sideChat.get` | `{conversationId, before?}`; ana sohbete ait ortak yan sohbet geçmişi, sayfa başına 40 mesaj |
| `conversations.sideChat.send` | `{conversationId, text}`; soru 1–12000 karakter |
| `conversations.sideChat.clear` | `{conversationId}`; yalnız yan sohbet geçmişini temizler |
| `conversations.acp.attach` | `{conversationId}`; oturumu (gerekirse) başlatıp bağlar |
| `conversations.acp.loadHistory` | `{conversationId, before?, limit}`; `1 ≤ limit ≤ 200` |
| `conversations.acp.sendPrompt` | `{conversationId, promptId(uuid), prompt:{text, mobileDelivery?, mobileImages?(≤4 × 512 KB), mobileFiles?(≤3 × 2 MiB, izinli MIME + PDF sihirli bayt kontrolü)}, placement?:"auto"\|"queue"\|"steer"}`; **`hiddenContext` ve ham `attachments` yok** |
| `conversations.acp.editQueuedPrompt` | `{conversationId, id, input:{text(1..100000)}}` (veya kısa biçim `{conversationId, id, text}`); sıradaki mesajı yerinde düzenler (`hiddenContext` ve `attachments` kapalı) |
| `conversations.acp.cancelTurn` | `{conversationId}` |
| `conversations.acp.deleteQueuedPrompt` | `{conversationId, id}`; henüz gönderilmemiş sıradaki mesajı kaldırır (telefon "Sil"/"Düzenle") |
| `conversations.acp.changeQueuePromptOrder` | `{conversationId, ids[≤200]}`; sırayı değiştirir (telefon "Şimdi gönder": öne al, sonra `cancelTurn`) |
| `conversations.acp.setOption` | `{conversationId, key:"model"\|"mode"\|"effort"\|"collaborationMode", value}`; oturum model/mod/efor seçeneğini değiştirir |
| `conversations.acp.cancelSubagent` | `{conversationId, runId(uuid)}`; çalışan alt ajanı durdurur |
| `conversations.acp.resolvePermission` | `{conversationId, requestId, optionId}` |
| `conversations.acp.resolveElicitation` | `{conversationId, requestId, action:"accept"\|"decline"\|"cancel", content?}`; ajan etkileşimli soru/seçenek/form isteğini yanıtlar |
| `conversations.handoff.listAll` | Devir/çatal kayıtları ve geçersiz kılınmış sohbet eşlemeleri |
| `conversations.handoff.put` | `{conversationId, record}`; devir/çatal soy kaydı yazar (gizli/yol alanı yok) |
| `conversations.handoff.markSuperseded` | `{oldConversationId, newConversationId}`; önceki sohbeti devredilmiş işaretler |
| `conversations.orchestra.register` | `{conversationId, projectId, taskId, settings}`; Ajan Takımı (Orkestra) oturumunu sıkı şemayla kaydeder (`maxParallel ≤ 6`, sınırlı metin alanları) |
| `conversations.orchestra.get` | `{conversationId}`; aktif Ajan Takımı oturumunu döner (`workers[].worktreePath` uzak istemcide temizlenir) |
| `conversations.orchestra.board` | `{conversationId}`; Ajan Takımı ortak mesaj panosunu okur |
| `conversations.orchestra.postBoard` | `{conversationId, author?, to?, kind?, text(1–4000)}`; ortak mesaj panosuna not ekler |
| `conversations.orchestra.cancelWorker` | `{conversationId, workerId}`; çalışan Ajan Takımı işçisini durdurur |
| `conversations.orchestra.mergeWorker` | `{conversationId, workerId, cleanup?}`; izole işçi dalını birleştirir (**`allowOffLimits` kapalıdır**, koruma duvarı aşılamaz) |
| `conversations.orchestra.mergeAllWorkers` | `{conversationId, cleanup?}`; bekleyen işçi dallarını sırayla birleştirir (**`allowOffLimits` kapalıdır**) |
| `conversations.checkpoints.list` | `{conversationId}`; sohbetin dosya kontrol noktalarını (geri sarma) listeler |
| `conversations.checkpoints.preview` | `{conversationId, seq}`; belirtilen kontrol noktasına geri dönmenin önizlemesi |
| `conversations.checkpoints.restore` | `{conversationId, seq}`; çalışma ağacını belirtilen kontrol noktasına geri sarar |
| `conversations.loops.list` | `{conversationId}`; sohbete bağlı aktif ve geçmiş zamanlayıcı/döngüleri listeler |
| `conversations.loops.create` | `{conversationId, kind, intervalMs(15sn–24sa), prompt(1–4000), maxRuns?(1–100)}`; yeni döngü/zamanlayıcı oluşturur |
| `conversations.loops.pause` | `{id}`; sohbet döngüsünü duraklatır |
| `conversations.loops.resume` | `{id}`; duraklatılmış sohbet döngüsünü sürdürür |
| `conversations.loops.cancel` | `{id}`; sohbet döngüsünü iptal eder |
| `conversations.loops.triggerNow` | `{id}`; sohbet döngüsünü hemen tetikler |
| `conversations.workflows.list` | Kayıtlı iş akışlarını listeler (salt okunur; `save`/`delete` kapalıdır) |
| `conversations.workflows.listRuns` | `{taskId?}?`; iş akışı çalıştırmalarını listeler |
| `conversations.workflows.startRun` | `{projectId, taskId, workflowId, input(≤10000), autoApprove, maxConcurrency(1–4), isolateWorktrees?}`; kayıtlı iş akışını çalıştırır |
| `conversations.workflows.cancelRun` | `{runId}`; çalışan iş akışını iptal eder |
| `conversations.codeWorkflows.status` | Kod iş akışları durumu (`folder` yerel yolu uzak istemcide boşaltılır; `hooks` ve `openFolder` kapalıdır) |
| `conversations.codeWorkflows.listRuns` | `{limit?(1–200)}?`; kod iş akışı çalıştırmalarını listeler |
| `conversations.codeWorkflows.start` | `{workflow, input(≤100000), key?(≤500)}`; kod iş akışı başlatır |
| `conversations.codeWorkflows.answer` | `{runId, name, choice, reason?(≤4000)}`; bekleyen kod iş akışı sorusunu yanıtlar |
| `conversations.codeWorkflows.pause` | `{runId}`; çalışan kod iş akışını duraklatır |
| `conversations.codeWorkflows.resume` | `{runId}`; duraklatılmış kod iş akışını sürdürür |
| `conversations.codeWorkflows.cancel` | `{runId, reason?(≤1000)}`; kod iş akışını iptal eder |
| `automations.list` | `{projectId?}?`; kayıtlı otomasyonları listeler (`create`/`update`/`delete`/`getWebhookInfo`/`rotateWebhookSecret` kapalıdır) |
| `automations.listRuns` | `{projectId, automationId, status?, before?, limit?(1–100)}`; otomasyon çalıştırmalarını listeler |
| `automations.startRun` | `{projectId, automationId}`; otomasyonu elle tetikler |
| `automations.cancelRun` | `{projectId, automationId, runId}`; çalışan otomasyonu iptal eder |
| `automations.adoptRun` | `{automationId, runId}`; otomasyon çalıştırmasını sohbet görevi olarak sahiplenir |
| `agents.listMetadata` | Ajan/sağlayıcı listesi (ad, ikon vb.) |
| `agents.listRemoteCatalog` | Temizlenmiş yerel ajan ve model kataloğu (`id, name, installed, supportsAcp, models[]`; ayar, ortam değişkeni, dosya yolu ve API anahtarı yok) |
| `agents.colabQwenStatus` | Yerel Colab Qwen 4 çalışma durumu, donanım, kredi bakiyesi ve saatlik tüketim bilgisi (`{refresh?, refreshHardware?}?`) |
| `agents.colabQwenStart` | Colab yapay zekâ makinesini arka planda başlatır (`{variant?, family?:"qwen"\|"deepseek"\|"deepseek41", gpu?(11 katman), account?(1..32)}?`) |
| `agents.colabQwenStop` | Açık Colab Qwen 4 makinesini ve yerel tüneli hemen durdurup güncel bakiyeyi döndürür |
| `agents.colabAiStop` | Colab sanal makinesini açık tutarak yalnızca yapay zekâ model sunucusunu durdurur ve VRAM'i boşaltır |
| `agents.colabAiStart` | Açık Colab makinesinde yapay zekâ model sunucusunu yeniden başlatır (`{variant?, family?:"qwen"\|"deepseek"\|"deepseek41"}?`) |
| `agents.colabComputeStart` | Yapay zekâ sunucusu olmadan saf işlem gücü (compute-only) Colab makinesi başlatır (`{gpu?(11 katman), account?(1..32)}?`) |
| `agents.colabComputeConfig` | Otomatik iş aktarma modunu, otomatik ölçeklemeyi ve boşta kalma sürelerini günceller (`{offloadMode?("hybrid"\|"colab_all"\|"off"), autoOffloadEnabled?, autoScaleEnabled?, computeIdleTimeoutMinutes?(5–720), aiIdleTimeoutMinutes?(5–720)}`) |
| `agents.colabWorkStart` | `{gpu(11 katman), account?, slotId?, add?}`; yeni veya mevcut Colab çalışma alanını başlatır |
| `agents.colabWorkClose` | `{slotId, moveJobsTo?}`; Colab çalışma alanını kapatır, istenirse çalışan işleri taşır |
| `agents.colabWorkSetDefault` | `{slotId}`; komutların varsayılan gideceği Colab çalışma alanını seçer |
| `agents.colabWorkDismiss` | `{slotId}`; durmuş/hatalı Colab çalışma alanı kartını kaldırır |
| `agents.colabWorkspaceJobs` | Açık Colab çalışma alanlarındaki çalışan ve son işleri listeler |
| `agents.colabWorkStop` | Varsayılan Colab çalışma alanını durdurur |
| `agents.colabWorkAdopt` | `{stopAi?}?`; ana yapay zekâ makinesini kapatmadan çalışma alanına çevirir |
| `agents.colabWorkShareMain` | `{shared}`; ana yapay zekâ makinesini ortak çalışma alanı olarak açar/kapatır |
| `agents.colabWorkToMain` | Çalışma alanını ana makine rolüne geçirir |
| `agents.colabAssignMedia` | `{presetId?}?`; ana Colab makinesini Medya Stüdyosu rolüne atar |
| `mediaStudio.catalog` | Medya Stüdyosu destekli model katalog ve varsayılanlarını döndürür (`pickImage`, `revealOutput`, `openComfyUi`, `downloadCustomLora` kapalıdır) |
| `mediaStudio.status` | `{workspace?, refresh?}?`; Medya Stüdyosu durumu (`activeGeneration.output.filePath` temizlenir) |
| `mediaStudio.bootstrap` | `{workspace?, spawnDedicatedGpu?, pauseAiIfNeeded?}?`; ComfyUI sunucusunu kurar/başlatır |
| `mediaStudio.stopServer` | `{workspace?}?`; Medya Stüdyosu ComfyUI sunucusunu durdurur |
| `mediaStudio.assignMainMachine` | `{presetId?}?`; ana makineyi Medya Stüdyosu'na atar |
| `mediaStudio.toggleAiOnMain` | `{action:"pause"\|"resume"}`; ana makinede yapay zekâ motorunu duraklatır/sürdürür |
| `mediaStudio.downloadPreset` | `{presetId, includeFastLora?, workspace?}`; katalogdan model önayarını indirir |
| `mediaStudio.deletePreset` | `{presetId, workspace?, keepFilesFor?}`; kurulu model önayarını siler |
| `mediaStudio.generate` | Sıkı üretim isteği (ham disk yolları kapalı; `mobileReferenceImages` ≤ 2 ve `mobileStartImage` ≤ 512 KB base64 PNG/JPEG/WebP güvenli önbelleğe yazılır; yanıtta `output.filePath` temizlenir) |
| `mediaStudio.cancelGeneration` | `{jobId?}?`; çalışan görsel/video üretimini iptal eder |
| `mediaStudio.listGallery` | Üretilen galeri öğelerini listeler (tüm öğelerde `filePath` temizlenir) |
| `mediaStudio.deleteGalleryItem` | `{id}`; tekil galeri öğesini siler |
| `mediaStudio.readGalleryMedia` | `{id, offset?, maxBytes?(1024..8MiB)}`; yalnızca kayıtlı galeri kimliğiyle sınırlı, parçalı base64 galeri medya okuması |
| `agents.accountUsage` | `{host, providerId}` salt okunur kullanım |
| `usageLimits.get` | `{host, providerIds[], force?}` kullanım limitleri |
| `usageLimits.consumeResetCredit` | `{host, providerId, creditId?, idempotencyKey?}`; sağlayıcı limit sıfırlama kredisini tüketir |
| `usageLimits.getLedgerSummary` | `{rangeDays?(1–90)}?`; son N günün kullanım ve maliyet özeti (`clearLedger` ve `recordUsage` kapalıdır) |
| `usageLimits.getConversationStats` | `{conversationId}`; tekil sohbetin kümülatif token ve maliyet kırılımı |
| `skills.listRemoteInstalled` | Yerel hostta kurulu yeteneklerin temizlenmiş özeti (`id, name, description?, group?`; dosya yolu yok, kurulum/silme kapalı) |
| `search.searchMessages` | `{query(1–200), projectId?, taskId?, limit?(1–30)}`; genel sohbet mesajı araması (çalışma alanı dosya içeriği araması kapalı) |
| `promptLibrary.get` | Kayıtlı istem kütüphanesi listesini döndürür |
| `promptLibrary.update` | `{prompts[≤100]}`; istem kütüphanesini sıkı şemayla günceller |
| `projectMemory.getState` | `{projectId}`; proje hafızasının etkin durumunu ve girdi özetlerini okur |
| `projectMemory.read` | `{projectId, name}`; tekil proje hafızası girdisini okur |
| `projectMemory.setEnabled` | `{projectId, enabled}`; proje hafızasını açar/kapatır |
| `projectMemory.write` | `{projectId, name(1–128 temiz ad), description(1–400), content(≤24000)}`; proje hafızasına kayıt yazar |
| `projectMemory.remove` | `{projectId, name(1–128 temiz ad)}`; proje hafızasından kayıt siler (`promptContext` kapalıdır) |
| `atlas.getStatus` | `{refresh?}?`; Atlas durumu (`settings.executable` ve `cli.executable` yerel yolları temizlenir) |
| `atlas.search` | `{query(1–400), limit?(1–20)}`; Atlas notlarında arama yapar |
| `atlas.projectHistory` | `{projectId}`; proje için Atlas oturum geçmişini döner |
| `atlas.writeCard` | `{conversationId}`; sohbet için Atlas oturum kartı yazar |
| `atlas.conversationState` | `{conversationId}`; sohbetin Atlas kart yazım/atlama durumunu döner |
| `atlas.setSkipped` | `{conversationId, skipped}`; sohbeti Atlas kart yazımından hariç tutar/çıkarır |
| `subagentRouting.preview` | `{refresh?}?`; akıllı alt ajan yönlendirme önizleme tablosu (`snapshotFile` yerel yolu uzak istemcide boşaltılır) |
| `sourceControl.checkout.getChangedFiles` | `{workspaceId, target}` çalışma ağacı / stage değişen dosyalar (salt okunur) |
| `sourceControl.checkout.getFileHunks` | `{workspaceId, path, scope}` tekil dosya hunk diff parçaları (salt okunur) |
| `sourceControl.checkout.model.stage` | `{key:{workspaceId}, input:{paths[1..500]}}` (veya kısa biçim `{workspaceId, paths}`); dosyaları stage'e alır |
| `sourceControl.checkout.model.unstage` | `{key:{workspaceId}, input:{paths[1..500]}}` (veya kısa biçim `{workspaceId, paths}`); dosyaları stage'den çıkarır |
| `sourceControl.checkout.model.stageAll` | `{key:{workspaceId}, input?:{}}` (veya `{workspaceId}`); tüm değişiklikleri stage'e alır |
| `sourceControl.checkout.model.unstageAll` | `{key:{workspaceId}, input?:{}}` (veya `{workspaceId}`); tüm stage'i geri alır |
| `sourceControl.checkout.model.commit` | `{key:{workspaceId}, input:{message(1..8000)}}` (veya `{workspaceId, message}`); commit oluşturur (**`amend` ve `noVerify` kapalıdır**) |
| `sourceControl.checkout.push.start` | `{workspaceId, options?:{remote?}}`; push işini başlatır (**`force`, `forceWithLease` ve `credentials` kapalıdır**) |
| `sourceControl.checkout.push.cancel` | `{jobId}`; çalışan push işini iptal eder |
| `sourceControl.review.list` | `{workspaceId}` bağlı projenin kayıtlı depolarındaki açık PR'lar |
| `sourceControl.review.files` | `{workspaceId, url}` PR değişiklikleri, dosya revizyonları ve hesap kapsamlı inceleme işaretleri |
| `sourceControl.review.hunks` | `{workspaceId, url, path, revision}` belirtilen revizyonun PR diff parçaları |
| `sourceControl.review.setViewed` | `{workspaceId, url, path, revision, account, viewed}` dosyanın inceleme durumunu değiştirir. `account` dosya yanıtındaki opak hesap kimliğidir |
| `pullRequests.getPullRequestsForHead` | `{repositoryUrl, headRepositoryUrl, headRefName}`; mevcut dal için açık PR'ları bulur |
| `pullRequests.getPullRequestByUrl` | `{repositoryUrl, url}`; kayıtlı depodaki belirli PR URL'sinin önbellek kaydını okur (taslak PR kontrolü / "Hazıra Çek" için) |
| `pullRequests.createPullRequest` | `{repositoryUrl, headRepositoryUrl?, head, base, title, body?, draft}`; yeni PR oluşturur |
| `pullRequests.markReadyForReview` | `{repositoryUrl, number}`; taslak PR'ı incelemeye hazır işaretler |
| `pullRequests.mergePullRequest` | `{repositoryUrl, number, options:{strategy, commitHeadOid?}}`; PR'ı birleştirir (**`bypassRequirements` kapalıdır**) |
| `pullRequests.setPullRequestAutoMerge` | `{repositoryUrl, number, enabled, strategy}`; PR otomatik birleştirmeyi açar/kapatır |
| `previewServers.listForWorkspace` | `{projectId, workspaceId}`; çalışma alanındaki önizleme sunucularını listeler (`forwardManual` kapalıdır) |
| `previewServers.restart` | `{id}`; önizleme sunucusunu yeniden başlatır |
| `previewServers.stop` | `{id}`; önizleme sunucusunu durdurur |
| `artifactShares.list` | Etkin yerel ağ paylaşımlarını listeler |
| `artifactShares.create` | `{name, entry, files[1..20]}`; geçici yerel ağ paylaşımı oluşturur (toplam ≤ 5 MiB) |
| `artifactShares.revoke` | `{id}`; etkin ağ paylaşımını iptal eder |
| `issues.checkAllConnections` | Bağlı issue sağlayıcılarının bağlantı durumunu kontrol eder |
| `issues.listIssues` | `{provider, options}`; seçili sağlayıcıdan issue listeler (`projectPath` kapalıdır) |
| `issues.searchIssues` | `{provider, options:{..., searchTerm}}`; issue arar (`projectPath` kapalıdır) |
| `issues.getIssueContext` | `{provider, options:{..., identifier}}`; tekil issue bağlamını getirir (`projectPath` kapalıdır) |
| `machines.getMachines` | Uzak makinelerin temizlenmiş listesi (**yalnızca `{id, name, host}`**; kullanıcı adı, anahtar yolu, parola, port ve tüm SSH ayarları soyulur) |
| `machines.getMachineMetrics` | `{machineId?}?`; makinenin CPU/RAM sağlık metrikleri |
| `storageCleanup.getUsage` | Depolama kullanımı özeti (`categories[].paths` uzak istemcide boşaltılır) |
| `storageCleanup.preview` | Depolama temizliği kuru çalıştırma önizlemesi (`entries[].path` temizlenir) |
| `storageCleanup.runNow` | Depolama temizliğini çalıştırır (`entries[].path` temizlenir) |
| `storageCleanup.getLastReport` | Son depolama temizliği raporu (`entries[].path` temizlenir) |
| `logHealth.runDoctor` | Sistem/ajan sağlık doktoru kontrolünü çalıştırır (`revealLogFile` kapalıdır) |
| `notifications.feed.markRead` | Bildirim durumu |
| `notifications.feed.markAllRead` | Bildirim durumu |
| `notifications.feed.dismiss` | Bildirim durumu |
| `textGeneration.generatePromptSuggestions` | `{lastUserText?, lastAssistantText, projectName?, taskName?, activity?}`; son tur bağlamından kısa takip önerileri üretir (salt okunur) |
| `voice.getRemoteStatus` | Temizlenmiş sesli okuma durumu (`effectiveTtsProvider`, `localTts` ses/mod listesi ve güvenli TTS tercihleri; API anahtarı, yerel dosya yolu ve STT/mikrofon alanı yok) |
| `voice.synthesizeRemote` | `{text(1–2000), voiceId?, emotion?}`; masaüstü TTS motoruyla üretilen sesi base64 + `mimeType` olarak döner (ham ses ≤ 2.5 MiB) |
| `voice.setPreferences` | `{localTtsVoice?, localTtsEmotion?, ttsPlaybackRate?(0.75–2.25), autoSpeakReplies?}`; yalnızca güvenli sesli okuma tercihlerini günceller (STT/sağlayıcı/yol alanları reddedilir) |
| `heySovra.getState` | `{channel?:"mobile"}?`; Hey Sovra mobil kanal durumu ve geçmişi (ses baytları hariç; uzak çağrıda `channel` her zaman `"mobile"` olarak zorlanır) |
| `heySovra.sendMessage` | `{text(1..4000), source?, includeAudio?, preferredProvider?, targetConversationId?}`; Hydrogen yönlendiricisine mesaj gönderir; soru yanıtlar, hedef projede yeni görev açar, sıfırdan yeni proje başlatır veya mevcut göreve devam/geliştirme talimatı (`steer`) iletir |
| `heySovra.processVoiceClip` | `{pcm16Base64(16..2400000), sampleRate?(8000..48000), mode:"wake-check"\|"command", source, includeAudio?, targetConversationId?}`; yerel Türkçe STT ile uyandırma/komut çözer ve opsiyonel sesli yanıt döner. Arka plan `heySovra` ve `heySovraWatch` yardımcı kanallarında da sıkı şema korumasıyla açık (`notifications` kanalında kapalı) |
| `heySovra.transcribePartial` | `{pcmBase64(16..2400000), sampleRate?(8000..48000), channel?:"mobile"}`; konuşma sürerken kanal kilidini bloklamadan hızlı canlı ara transkript (`{text}`) üretir (en çok 3 sn). Arka plan `heySovra` yardımcı kanalında da sıkı şema korumasıyla açık |
| `heySovra.clearHistory` | `{channel?:"mobile"}?`; yalnızca mobil Hey Sovra mini sohbet geçmişini temizler |
| `heySovra.newConversation` | `{channel?:"mobile"}?`; mobil kanalda mevcut konuşmayı son 24 saatlik arşivde bırakıp yeni boş konuşma başlatır |
| `heySovra.selectConversation` | `{conversationId(1..128), channel?:"mobile"}`; mobil kanalda son 24 saatteki kayıtlı bir konuşmaya geçer |
| `heySovra.cancelListen` | `{channel?:"mobile"}?`; mobil Hey Sovra dinleme durumunu (`listening`/`wake-detected`) temiz biçimde boşta durumuna döndürür |
| `heySovra.clearError` | `{channel?:"mobile"}?`; mobil Hey Sovra kanalındaki son hata bilgisini temizler |
| `heySovra.setSettings` | `{autoSpeakReplies?, announceTaskCompletions?, taskAnnouncementMode?, atlasAccessEnabled?, autoRelistenOnClarify?, streamingTtsEnabled?, speakerLockEnabled?, speakerLockStrictness?, dispatchProvider?, dispatchModel?, dispatchEffort?, dispatchPermissionMode?, channel?:"mobile"}` (en az bir tercih zorunlu); uzak oturumda yalnızca izinli mobil tercihlerini değiştirir (arka plan servisi, görev kapsamı veya model ayarına izin verilmez) |
| `heySovra.verifySpeaker` | `{pcm16Base64(16..2400000), sampleRate?(8000..48000)}`; ses klibini kayıtlı ses parmak iziyle doğrular (`enrollSpeaker` ve `clearSpeakerProfile` kapalıdır). Arka plan `heySovra` ve `heySovraWatch` yardımcı kanallarında da sıkı şema korumasıyla açık (`notifications` kanalında kapalı) |
| `heySovra.claimWake` | `{channel?:"mobile", source?, leaseMs?}`; cihazlar arası Tek Beyin uyandırma hakemliği (Mac daemon susturma ve çift yanıt engelleme). Arka plan `heySovra` yardımcı kanalında da açık |
| `heySovra.suppressDaemon` | `{ms(500..60000)}`; Mac yerel uyandırma daemon'ını belirtilen süre boyunca geçici olarak susturur |
| `heySovra.getSyncSnapshot` | yok; sır ve ses baytı içermeyen Tek Beyin konuşma ve görev eşitleme anlık görüntüsünü döner. Arka plan `heySovra` yardımcı kanalında da açık |
| `heySovra.mergeSyncSnapshot` | `HeySovraSyncSnapshot`; Mac ve Huawei arasında monoton zaman damgalı LWW Tek Beyin durum birleştirmesi yapar. Arka plan `heySovra` yardımcı kanalında da açık |
| `heySovra.resolveConfirmation` | `{id, approved, channel?:"mobile"}`; bekleyen güvenlik onayını onaylar veya iptal eder (`channel` her zaman `"mobile"` zorlanır). Arka plan `heySovra` yardımcı kanalında da açık |
| `heySovra.resolveAgentPermission` | `{requestId, conversationId, approved, channel?:"mobile"}`; bekleyen ajan izin isteğini onaylar veya reddeder (`channel` her zaman `"mobile"` zorlanır). Arka plan `heySovra` yardımcı kanalında da açık |
| `heySovra.captureScreenContext` | yok; masaüstü ekranından küçültülmüş güvenli ekran görüntüsü eki yakalar |
| `heySovra.readClipboardContext` | yok; masaüstü panosundaki metin veya görseli güvenli ek olarak okur |
| `heySovra.vacuumGetConfig` | `{scanLan?}?`; kayıtlı akıllı süpürge özetini (ham token gizli) ve ev ağı adayını döner |
| `heySovra.vacuumStartQrPairing` | yok; Xiaomi Cloud QR / bağlantı giriş oturumu başlatır |
| `heySovra.vacuumPollQrPairing` | `{sessionId}`; devam eden Xiaomi eşleştirme durumunu sorgular |
| `heySovra.vacuumSelectDevice` | `{did}`; Xiaomi hesabından dönen cihazlar arasında süpürgeyi seçer |
| `heySovra.vacuumSaveManualConfig` | `{ip, token, name?, model?}`; yerel IP ve 32 hex cihaz anahtarıyla süpürgeyi kaydeder |
| `heySovra.vacuumClearConfig` | yok; kayıtlı süpürge bağlantısını kaldırır |
| `heySovra.vacuumAction` | `{action, fanLevel?, mopMode?, waterLevel?}`; yerel ağ üzerinden süpürge komutu yürütür |
| `heySovra.smartHomeGetState` | yok; bağlı akıllı ev sağlayıcılarını (maskeli) ve keşfedilen cihaz listesini döner |
| `heySovra.smartHomeStartXiaomiQr` | yok; Xiaomi Home (hava temizleyici vb.) için QR giriş oturumu başlatır |
| `heySovra.smartHomeStartSmartLifeQr` | `{userCode}`; Smart Life / Tuya QR eşleştirme oturumu başlatır |
| `heySovra.smartHomePollQr` | `{sessionId}`; Xiaomi veya Smart Life QR eşleştirme durumunu sorgular |
| `heySovra.smartHomeStartGoogleHomeOAuth` | `{clientId, clientSecret, redirectPort?}`; Google Home tek Gmail OAuth2 giriş oturumu başlatır |
| `heySovra.smartHomePollGoogleHomeOAuth` | `{sessionId}`; devam eden Google Home OAuth2 giriş durumunu sorgular |
| `heySovra.smartHomeConnectSmartThings` | `{accessToken, refreshToken?, clientId?, clientSecret?}`; Samsung SmartThings hesabını bağlar |
| `heySovra.smartHomeConnectHaierHon` | `{email, password}`; Haier hOn (çamaşır/kurutma) hesabını bağlar |
| `heySovra.smartHomeConnectBekoHomeWhiz` | `{username, password}`; Beko HomeWhiz (bulaşık makinesi) hesabını bağlar |
| `heySovra.smartHomeConfigureIcsee` | `{enabled, name?, localIp?, appPackage?}`; iCSee Home mama kabı telefon köprüsünü ayarlar |
| `heySovra.smartHomeDisconnectProvider` | `{provider}`; seçilen akıllı ev sağlayıcı bağlantısını kaldırır |
| `heySovra.smartHomeAction` | `{target, action, mode?, fanLevel?, portions?, zone?, temperature?}`; akıllı ev cihazına komut gönderir |
| `agentActivity.getSnapshot` | Ajan etkinliği snapshot'ı (yalnızca uzak yüzeyde; §4.5). Arka plan `notifications` kanalında da açık |
| `phoneControl.hello` | **Yalnızca `notifications` kanalında**, oturum başına (§4.5, `phone-control.md` §3.2): `{enabled, accessibility, device?:{model, android, width, height, scale}}` → `{accepted}` |
| `phoneControl.respond` | **Yalnızca `notifications` kanalında**, oturum başına (§4.5, `phone-control.md` §3.3): `{id, ok:true, text?, image?}` ya da `{id, ok:false, error}`; `text` ≤ 64 KiB, `error` ≤ 2 KiB, `image.data` ≤ 4 MiB base64. Bilinmeyen `id` → `{accepted:false}` |

`host` değeri `{"type":"local","id":"local"}` biçimindedir (yerel masaüstü).

### 7.2 İzinli canlı konular (`snapshot`/`attach`)

| Konu | Anahtar | İçerik |
| --- | --- | --- |
| `projects.projectList.list` | yok | Projeler |
| `tasks.taskList.list` | `{projectId}` | Görevler |
| `tasks.taskStats.stats` | `{projectId}` | Görev istatistikleri |
| `conversations.events` | yok | Sohbet yaşam döngüsü olayları (event stream) |
| `conversations.acp.sessions.list` | `{host, projectId}` | Oturum özetleri |
| `conversations.acp.session.state` | `{conversationId}` | Oturum durumu ve transkript |
| `conversations.acp.session.config` | `{conversationId}` | Oturum seçenekleri (salt okunur) |
| `conversations.acp.session.usage` | `{conversationId}` | Kullanım |
| `conversations.acp.session.plan` | `{conversationId}` | Plan |
| `conversations.acp.session.agents` | `{conversationId}` | Alt ajanlar. Codex’in opak talimat belirteçleri okunabilir durum metniyle gösterilir |
| `conversations.acp.session.activeTurn` | `{conversationId}` | Süren tur (bekleyen izin istekleri burada) |
| `agents.auth.list` | `{host}` | Bağlı sağlayıcı hesapları ve oturum durumu (token yok) |
| `sourceControl.repository.model.remotes` | `{projectId}` | Projenin Git uzak depoları (tüm URL'lerden gömülü kullanıcı adı / parola / token soyulur) |
| `sourceControl.checkout.push` | `{jobId}` | Canlı push işi ilerlemesi ve sonucu |
| `sourceControl.checkout.model.status` | `{workspaceId}` | Çalışma ağacı Git durum özeti |
| `sourceControl.checkout.model.head` | `{workspaceId}` | Çalışma ağacı dal ve upstream bilgisi |
| `logHealth.report.report` | yok | Günlük sağlığı raporu (`logFilePath` uzak istemcide her zaman `null` olarak temizlenir) |
| `notifications.feed.list` | yok | Bildirim akışı |
| `notifications.delivery` | yok | Bildirim teslim olayları |
| `heySovra.events` | yok | Hey Sovra durum, uyandırma, canlı metin akışı (`reply-delta`), yanıt, ses ve görev başlatma canlı olay akışı |
| `agentActivity.events` | yok | Ajan etkinliği olayları (yalnızca uzak yüzeyde; §4.5). Arka plan `notifications` kanalında da açık |
| `phoneControl.commands` | yok | **Yalnızca `notifications` kanalında**, oturum başına: masaüstü → telefon komutları `{type:"command", id, tool, args, issuedAt}` (§4.5, `phone-control.md` §3.1) |

Bilerek **yok**: `conversations.acp.session.terminals`, `…mcpServers`, `…terminalOutput`
(komut/çıktı ve MCP yapılandırması taşıyabilir).

### 7.3 Tipik akışlar

- Ana ekran: `projects.projectList.list` → proje seç → `tasks.taskList.list|{"projectId":…}` →
  görev seç → `conversations.getConversationsForTask`.
- Sohbeti aç: `conversations.acp.attach`, `conversations.acp.loadHistory` (eskiye doğru
  `before` imleciyle), canlı için `conversations.acp.session.state|{"conversationId":…}` ve
  `…activeTurn`.
- Prompt gönder: `conversations.acp.sendPrompt` (tur sürerken `placement:"auto"` kuyruğa alır; telefon çalışan tura `placement:"steer"` ile canlı yönlendirme gönderir, yönlendiremeyen ajanlarda sunucu turu iptal edip yeni mesajı önce çalıştırır).
- İzin isteği: `activeTurn`/`state` içindeki bekleyen istek `requestId` ve `options[].optionId`
  taşır → `conversations.acp.resolvePermission`.
- Hesaplar: `agents.auth.list|{"host":{"type":"local","id":"local"}}` + `usageLimits.get`.

## 8. Cihaz yönetimi ve iptal

- Masaüstü **Ayarlar → Mobil erişim**: aç/kapat, QR üret, eşleşmiş cihaz listesi, tek tek iptal.
- İptal sırası: önce sır silinir (yeniden bağlanamaz), sonra o cihazın açık oturumu hemen
  `4403` ile kapatılır. Özelliği kapatmak dinleyiciyi kapatır, tüm oturumları `1001` ile bitirir
  ve bekleyen eşleştirmeleri siler; eşleşmiş cihazlar kalır.
- En çok 10 cihaz; aynı anda en çok 3 bekleyen QR.
- Port ilk açılışta rastgele seçilip saklanır (49152–65000); çakışırsa yenisi seçilir. Sunucu her
  bağlantıda güncel adreslerini `welcome` içinde bildirir.

## 9. Güvenlik özeti ve tehdit modeli

- **Kimin neyi yapabildiği:** Eşleşmiş bir telefon, §7'deki yüzeyi kullanabilir; yani sohbetleri
  okuyabilir ve ajanlara prompt/izin yanıtı gönderebilir. **Ajanlar bu bilgisayarda komut
  çalıştırabildiği için, eşleşmiş bir cihaz fiilen "ajana komut verebilen" yetkisi taşır.** Cihazı
  kaybeden kullanıcı onu masaüstünden hemen iptal etmelidir.
- **Korunan:** ağ dinleyicisi (pasif/aktif; içerik şifreli ve kimliği doğrulanmış, AES-256-GCM),
  tekrar/sırasız/kurcalanmış çerçeve, yanlış sır, sır tahmini (hız sınırı), kimlik doğrulamasız Wire
  erişimi (el sıkışmadan önce hiçbir Wire mesajı işlenmez), izin listesi dışı uç noktalar,
  iptal edilen cihazın açık bağlantısı.
- **Korunmayan:** (1) QR/eşleştirme kodunu ele geçiren saldırgan (10 dk içinde eşleşebilir);
  (2) telefonun ya da masaüstünün ele geçirilmesi; (3) trafik analizi (boyut/zaman, adresler);
  (4) servis reddi (pre-auth bağlantı sınırları var ama engellemez); (5) ileri gizlilik yok: sır
  sızarsa kaydedilmiş geçmiş trafik çözülebilir (anahtarlar sırdan ve nonce'lardan türer);
  (6) `0.0.0.0` dinleme: açıkken tüm arayüzlerden bağlantı kabul edilir (kimlik doğrulaması şart,
  yine de güvenmediğin ağlarda özelliği kapat); (7) paylaşılan ağda başkası mesajları okuyamaz ama
  `ws://` olduğu için port taraması bağlantı noktasını görür.

## 10. GitHub hesabıyla eşleşme (QR'sız)

Ayar: **Ayarlar → Mobil erişim → "GitHub hesabıyla eşleş"** (varsayılan kapalı; yalnızca mobil erişim
açıkken açılabilir). Kod: `node/account-pairing-coordinator.ts`; ortak çekirdek
`packages/wire/src/remote/account-pairing*.ts` (belge biçimi, ECDH anahtarları, gist deposu).

- **Akış:** masaüstü kalıcı bir ECDH(P-256) anahtar çifti üretir ve kendi kaydını (ad, adresler, port,
  açık anahtar) varsayılan GitHub hesabının gizli bir gist'ine yazar. Aynı hesapla giriş yapan telefon
  belgeye bir `request` (kendi açık anahtarı + `deviceId`) yazar. Masaüstü belgeyi 30 sn'de bir okur;
  geçerli isteği `registerDerivedDevice` ile **bekleyen eşleşme** olarak kaydeder (QR'daki gibi 10 dk,
  aynı sınırlar, aynı sır anahtarı) ve isteği belgeden siler. Telefon sırrı kendi ucunda türetir ve
  §4'teki el sıkışmayla bağlanır; sonrası QR eşleşmesiyle aynıdır.
- **Güven modeli:** belgeye yalnızca hesap sahibi yazabilir; belgede görünen istek aynı hesaptan gelmiştir.
  Belge gizli değil, listelenmemiştir: adresini bilen okuyabilir. Eşleştirme sırrı hiçbir zaman belgeye
  ya da ağa yazılmaz; iki uç ECDH → HKDF ile ayrı ayrı türetir. Hesabın belirteci ele geçirilirse
  saldırgan eşleşme isteği yazabilir (QR'ın ele geçirilmesiyle aynı sınıf risk, §9).
- **Belgeye yazılanlar:** masaüstü kimliği, ad, yerel ağ/Tailscale adresleri, port, açık anahtar,
  güncellenme zamanı; telefon isteği: `deviceId`, ad, platform, açık anahtar, zaman. Özel anahtar
  `SecretStore`'da (`remoteAccess.accountPairing.hostKey`) kalır; kalıcı durumda yalnızca
  `accountPairing: { enabled, gistId, publicKey }` bulunur (eski kayıtlarda yoktur, geriye uyumlu).
- **Yayın:** ayar açılınca, port/adres değişince ve 24 saatten eskiyse kayıt yazılır; belge zaten
  güncelse yeniden yazılmaz. Yoklama ETag'li koşullu istektir (değişmediyse yanıt 304).
- **Kapatma:** ayar ya da mobil erişim kapanınca yoklama durur ve kayıt belgeden silinir (belge yoksa
  oluşturulmaz). Ayar kapanırken ayrıca özel anahtar silinir, `publicKey`/`gistId` temizlenir.
- **Durumlar** (`getAccountPairingState`): `off`, `waiting-remote-access`, `no-account` (bağlı GitHub
  hesabı yok), `missing-scope` (belirtecin `gist` izni yok), `unauthorized` (belirteç geçersiz), `error`
  (ağ/hız sınırı; 30 sn'den başlayıp en çok 5 dk'ya çift katlanarak yeniden dener), `active`.
  `missing-scope` ve `unauthorized` durumunda yoklama durur; ayarı değiştirmek ya da "Şimdi kontrol et"
  yeniden başlatır.
- **Uzak yüzey:** bu özellik `remote-surface.ts` izin listesine **hiçbir şey eklemez**. Ayar yordamları
  (`getAccountPairingState`, `setAccountPairingEnabled`, `checkAccountPairingNow`) yalnızca yerel
  renderer'a açık `remoteAccess` domain'indedir; yeni dinleyici açılmaz.
