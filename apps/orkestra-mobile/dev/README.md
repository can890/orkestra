# Mobil önizleme (geliştirme)

Telefon ya da gerçek Mac olmadan arayüzü tarayıcıda gerçek verilerle görmek için. Uygulama
paketine girmez.

```bash
cd apps/orkestra-mobile

# 1) Sahte masaüstü (gerçek Wire uzak sunucusu, 127.0.0.1:47999)
NODE_OPTIONS=--conditions=development ../../node_modules/.bin/tsx dev/preview-server.ts
#    Eşleşme kodu: stdout'taki PAIRING= satırı ve /tmp/sovra-preview-payload.json

# 2) Uygulama
../../node_modules/.bin/vite --port 5173 --strictPort --host 127.0.0.1
#    http://127.0.0.1:5173 → "Elle Kod" sekmesine kodu yapıştır → "Eşleştir"
```

- Örnek veriler `dev/preview-fixtures.ts` içindedir: çalışan, onay bekleyen ve soru soran
  sohbetler, limitler, bildirimler, zengin bir sohbet dökümü.
- Tarayıcıda güvenli depo bellektedir; sayfa yenilenince yeniden eşleşmek gerekir.
- Telefon boyutunda otomatik ekran görüntüsü için repo dışındaki puppeteer betiği kullanılabilir
  (`~/.orkestra-dev/tools/sovra-preview/shoot.mjs`); dış ağ isteklerini engeller.
- Eski stilleri budamak: `node dev/prune-legacy-css.mjs` (rapor) / `--write` (uygula).
