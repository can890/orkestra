import {
  defaultDesktopAppPermissions,
  type DesktopAppIconSpec,
  type DesktopAppPermissions,
  type DesktopAppWindowOptions,
} from '../api';

export interface DesktopAppStarterTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: DesktopAppIconSpec;
  readonly permissions: DesktopAppPermissions;
  readonly window: Partial<DesktopAppWindowOptions>;
  readonly html: string;
}

export const DESKTOP_APP_ICON_CHOICES: readonly {
  readonly label: string;
  readonly emoji: string;
  readonly accentColor: string;
  readonly backgroundColor: string;
}[] = [
  { label: 'Siparişler', emoji: '📋', accentColor: '#ea580c', backgroundColor: '#241813' },
  { label: 'Zamanlayıcı', emoji: '⏱️', accentColor: '#10b981', backgroundColor: '#0f241d' },
  { label: 'Gönderi', emoji: '📦', accentColor: '#f59e0b', backgroundColor: '#261d0f' },
  { label: 'Bildirim', emoji: '🔔', accentColor: '#ef4444', backgroundColor: '#281316' },
  { label: 'Asistan', emoji: '✨', accentColor: '#6366f1', backgroundColor: '#171933' },
  { label: 'Pano', emoji: '📊', accentColor: '#3b82f6', backgroundColor: '#101d32' },
  { label: 'Terminal', emoji: '⚡', accentColor: '#14b8a6', backgroundColor: '#0e2424' },
  { label: 'Notlar', emoji: '📝', accentColor: '#ec4899', backgroundColor: '#291321' },
];

export const DESKTOP_APP_STARTER_TEMPLATES: readonly DesktopAppStarterTemplate[] = [
  {
    id: 'orders-tracker',
    name: 'Sipariş Takibi',
    description:
      'Günün gönderilecek siparişlerini takip et, menü çubuğunda kalan sayıyı gör ve hazır olunca masaüstü bildirimi al.',
    icon: { emoji: '📋', accentColor: '#ea580c', backgroundColor: '#241813' },
    permissions: {
      ...defaultDesktopAppPermissions('app'),
      notifications: true,
      menuBar: true,
      aiAndConnectors: true,
    },
    window: { width: 520, height: 640, startInMenuBar: true },
    html: `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #14171d; color: #f3f4f6; }
  .header { background: linear-gradient(135deg, #ea580c, #c2410c); padding: 18px 20px; display: flex; align-items: center; justify-content: space-between; }
  .header h1 { margin: 0; font-size: 18px; letter-spacing: 0.02em; }
  .pill { background: rgba(0,0,0,0.28); padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .wrap { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }
  .row { display: flex; gap: 8px; }
  input { flex: 1; background: #1e232d; border: 1px solid #303746; color: #f9fafb; border-radius: 8px; padding: 10px 12px; font-size: 14px; outline: none; }
  input:focus { border-color: #ea580c; }
  button { background: #ea580c; color: #fff; border: 0; border-radius: 8px; padding: 10px 14px; font-size: 13px; font-weight: 600; cursor: pointer; }
  button.secondary { background: #232936; color: #e5e7eb; border: 1px solid #343d4f; }
  button:hover { filter: brightness(1.08); }
  .list { display: flex; flex-direction: column; gap: 8px; }
  .item { display: flex; align-items: center; gap: 10px; padding: 11px 12px; border-radius: 10px; background: #1b2029; border: 1px solid #2b3240; }
  .item.done { opacity: 0.6; text-decoration: line-through; }
  .item input[type=checkbox] { width: 18px; height: 18px; flex: 0 0 auto; accent-color: #ea580c; cursor: pointer; }
  .item span { flex: 1; font-size: 14px; }
  .del { background: transparent; color: #9ca3af; padding: 4px 8px; font-size: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 6px; border-top: 1px solid #262c38; }
  .status { font-size: 12px; color: #9ca3af; min-height: 18px; }
</style>
</head>
<body>
  <div class="header">
    <h1>📋 Sipariş Takibi</h1>
    <span class="pill" id="badge">0 bekliyor</span>
  </div>
  <div class="wrap">
    <form class="row" id="form">
      <input id="input" placeholder="Yeni sipariş ekle (ör. #1048 · Kadıköy kargo)..." />
      <button type="submit">Ekle</button>
    </form>
    <div class="list" id="list"></div>
    <div class="actions">
      <button type="button" class="secondary" id="notifyBtn">🔔 Bildirim gönder</button>
      <button type="button" class="secondary" id="aiBtn">✨ AI gün özeti</button>
    </div>
    <div class="status" id="status"></div>
  </div>
<script>
(async function() {
  const desktop = window.sovra ? window.sovra.use('desktop') : null;
  const listEl = document.getElementById('list');
  const badgeEl = document.getElementById('badge');
  const statusEl = document.getElementById('status');
  const form = document.getElementById('form');
  const input = document.getElementById('input');

  let orders = (desktop && (await desktop.storage.get('orders'))) || [
    { id: '1', text: '#1041 · Ahmet Yılmaz — Hızlı kargo', done: false },
    { id: '2', text: '#1042 · Deniz Kaya — Paketleme kontrolü', done: false },
    { id: '3', text: '#1043 · Merve Demir — Fatura kesildi', done: true }
  ];

  async function syncMenuBar() {
    const pending = orders.filter((o) => !o.done).length;
    badgeEl.textContent = pending + ' bekliyor';
    if (!desktop) return;
    try {
      await desktop.menuBar.setTitle(pending > 0 ? '📋 ' + pending : '📋 ✓');
      await desktop.menuBar.setMenu([
        { id: 'summary', label: pending + ' bekleyen sipariş', enabled: false },
        { id: 'notify', label: 'Hatırlatma bildirimi gönder' }
      ]);
    } catch {}
  }

  async function save() {
    if (desktop) await desktop.storage.set('orders', orders);
    render();
    await syncMenuBar();
  }

  function render() {
    listEl.innerHTML = '';
    orders.forEach((order, idx) => {
      const div = document.createElement('div');
      div.className = 'item' + (order.done ? ' done' : '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = order.done;
      cb.addEventListener('change', async () => {
        orders[idx].done = cb.checked;
        await save();
        if (orders.every((o) => o.done) && desktop) {
          desktop.notifications.send({
            title: 'Gönderilecek siparişler hazır',
            body: 'Tüm siparişler tamamlandı!'
          }).catch(() => {});
        }
      });
      const label = document.createElement('span');
      label.textContent = order.text;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.textContent = 'Sil';
      del.addEventListener('click', () => {
        orders.splice(idx, 1);
        void save();
      });
      div.append(cb, label, del);
      listEl.appendChild(div);
    });
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    orders.unshift({ id: String(Date.now()), text, done: false });
    input.value = '';
    void save();
  });

  document.getElementById('notifyBtn').addEventListener('click', async () => {
    if (!desktop) return;
    const pending = orders.filter((o) => !o.done).length;
    try {
      await desktop.notifications.send({
        title: 'Gönderilecek siparişler',
        body: pending > 0 ? pending + ' sipariş gönderim bekliyor.' : 'Bekleyen sipariş kalmadı!'
      });
      statusEl.textContent = 'Masaüstü bildirimi gönderildi.';
    } catch (e) {
      statusEl.textContent = e.message;
    }
  });

  document.getElementById('aiBtn').addEventListener('click', async () => {
    if (!desktop) return;
    statusEl.textContent = 'AI özeti hazırlanıyor…';
    try {
      const prompt = 'Şu sipariş listesini 2 kısa Türkçe cümleyle özetle ve öncelik öner:\\n' +
        orders.map((o) => (o.done ? '[Tamam] ' : '[Bekliyor] ') + o.text).join('\\n');
      const res = await desktop.ai.complete({ prompt, maxTokens: 160 });
      statusEl.textContent = res.text;
    } catch (e) {
      statusEl.textContent = e.message;
    }
  });

  if (desktop) {
    desktop.menuBar.onMenuClick((item) => {
      if (item.id === 'notify') document.getElementById('notifyBtn').click();
    });
  }

  render();
  await syncMenuBar();
})();
</script>
</body>
</html>`,
  },
  {
    id: 'menubar-pomodoro',
    name: 'Menü Çubuğu Pomodoro',
    description:
      'Pencere kapansa bile menü çubuğunda geri sayan, süre dolunca bildirim gönderen ve her zaman üstte kalabilen odak sayacı.',
    icon: { emoji: '⏱️', accentColor: '#10b981', backgroundColor: '#0f241d' },
    permissions: {
      ...defaultDesktopAppPermissions('app'),
      notifications: true,
      menuBar: true,
      alwaysOnTop: true,
      aiAndConnectors: false,
    },
    window: { width: 380, height: 420, alwaysOnTop: true, startInMenuBar: true },
    html: `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1714; color: #ecfdf5; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  .card { width: 100%; max-width: 320px; text-align: center; padding: 24px; }
  .timer { font-size: 64px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -0.03em; margin: 16px 0; color: #34d399; }
  .row { display: flex; gap: 10px; justify-content: center; margin-top: 14px; }
  button { border: 0; border-radius: 10px; padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer; background: #10b981; color: #052e16; }
  button.sec { background: #1e2924; color: #d1fae5; border: 1px solid #2c4036; }
  .meta { font-size: 12px; color: #86efac; opacity: 0.85; margin-top: 14px; }
</style>
</head>
<body>
  <div class="card">
    <div style="font-size:13px;opacity:0.75">ODAK OTURUMU</div>
    <div class="timer" id="display">25:00</div>
    <div class="row">
      <button id="toggle">Başlat</button>
      <button class="sec" id="reset">Sıfırla</button>
    </div>
    <div class="row">
      <button class="sec" id="pin">📌 Üstte tut</button>
    </div>
    <div class="meta" id="meta">Pencereyi kapatsan da menü çubuğunda saymaya devam eder.</div>
  </div>
<script>
(async function() {
  const desktop = window.sovra ? window.sovra.use('desktop') : null;
  let seconds = 25 * 60;
  let running = false;
  let pinned = true;
  let timerId = null;

  const display = document.getElementById('display');
  const toggleBtn = document.getElementById('toggle');
  const pinBtn = document.getElementById('pin');

  function fmt(s) {
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }

  function updateUi() {
    const text = fmt(seconds);
    display.textContent = text;
    toggleBtn.textContent = running ? 'Duraklat' : 'Başlat';
    if (desktop) {
      desktop.menuBar.setTitle(running ? '⏱ ' + text : '⏱').catch(() => {});
    }
  }

  function tick() {
    if (seconds > 0) {
      seconds -= 1;
      updateUi();
      return;
    }
    running = false;
    clearInterval(timerId);
    updateUi();
    if (desktop) {
      desktop.notifications.send({
        title: 'Pomodoro tamamlandı!',
        body: '25 dakikalık odak oturumu bitti. Kısa bir mola zamanı.'
      }).catch(() => {});
    }
  }

  toggleBtn.addEventListener('click', () => {
    running = !running;
    if (running) timerId = setInterval(tick, 1000);
    else clearInterval(timerId);
    updateUi();
  });

  document.getElementById('reset').addEventListener('click', () => {
    running = false;
    clearInterval(timerId);
    seconds = 25 * 60;
    updateUi();
  });

  pinBtn.addEventListener('click', async () => {
    pinned = !pinned;
    pinBtn.textContent = pinned ? '📌 Üstte tut' : '📌 Üstte tutma';
    if (desktop) await desktop.app.setAlwaysOnTop(pinned).catch(() => {});
  });

  if (desktop) {
    await desktop.menuBar.enable({
      title: '⏱ 25:00',
      items: [
        { id: 'toggle', label: 'Başlat / Duraklat' },
        { id: 'reset', label: '25:00 Sıfırla' }
      ]
    }).catch(() => {});
    desktop.menuBar.onMenuClick((item) => {
      if (item.id === 'toggle') toggleBtn.click();
      if (item.id === 'reset') document.getElementById('reset').click();
    });
  }
  updateUi();
})();
</script>
</body>
</html>`,
  },
  {
    id: 'ai-meeting-prep',
    name: 'Toplantı Hazırlık Asistanı',
    description:
      'Gündem notlarını kalıcı tutar, Sovra AI ile tek tıkla eylem listesi çıkarır ve bağlı MCP servislerini görüntüler.',
    icon: { emoji: '✨', accentColor: '#6366f1', backgroundColor: '#171933' },
    permissions: {
      ...defaultDesktopAppPermissions('app'),
      notifications: true,
      menuBar: false,
      aiAndConnectors: true,
    },
    window: { width: 640, height: 620 },
    html: `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #11131b; color: #eef2ff; font-family: -apple-system, BlinkMacSystemFont, sans-serif; padding: 20px; }
  h1 { margin: 0 0 6px; font-size: 19px; }
  p.sub { margin: 0 0 16px; font-size: 13px; color: #9ca3af; }
  textarea { width: 100%; min-height: 150px; background: #1a1e2e; border: 1px solid #2d3450; border-radius: 10px; color: #f8fafc; padding: 12px; font-size: 14px; resize: vertical; }
  .bar { display: flex; gap: 8px; margin: 12px 0; }
  button { background: #6366f1; color: #fff; border: 0; border-radius: 8px; padding: 9px 14px; font-size: 13px; font-weight: 600; cursor: pointer; }
  button.sec { background: #1f2438; border: 1px solid #323a58; color: #dbeafe; }
  .out { white-space: pre-wrap; background: #161926; border: 1px solid #272d45; border-radius: 10px; padding: 14px; font-size: 13.5px; line-height: 1.55; min-height: 120px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
  .chip { background: #1e2336; border: 1px solid #313a59; border-radius: 999px; padding: 3px 10px; font-size: 11px; color: #a5b4fc; }
</style>
</head>
<body>
  <h1>✨ Toplantı Hazırlık Asistanı</h1>
  <p class="sub">Notlarını yaz, tek tıkla Sovra AI ile gündem ve eylem maddelerine dönüştür.</p>
  <textarea id="notes" placeholder="Toplantı ham notları, müşteri talepleri veya karar taslakları..."></textarea>
  <div class="bar">
    <button id="summarize">AI ile gündem & eylem çıkar</button>
    <button class="sec" id="loadConnectors">Bağlayıcıları yenile</button>
  </div>
  <div class="out" id="output">Henüz özet üretilmedi.</div>
  <div class="chips" id="connectors"></div>
<script>
(async function() {
  const desktop = window.sovra ? window.sovra.use('desktop') : null;
  const notes = document.getElementById('notes');
  const output = document.getElementById('output');
  const connectorsEl = document.getElementById('connectors');

  if (desktop) {
    const saved = await desktop.storage.get('notes');
    if (typeof saved === 'string') notes.value = saved;
  }
  notes.addEventListener('input', () => {
    if (desktop) desktop.storage.set('notes', notes.value).catch(() => {});
  });

  async function refreshConnectors() {
    if (!desktop) return;
    try {
      const list = await desktop.connectors.list();
      connectorsEl.innerHTML = list.length
        ? list.map((s) => '<span class="chip">🔌 ' + s.name + '</span>').join('')
        : '<span class="chip">Bağlı MCP servisi yok</span>';
    } catch (e) {
      connectorsEl.innerHTML = '<span class="chip">' + e.message + '</span>';
    }
  }

  document.getElementById('summarize').addEventListener('click', async () => {
    if (!desktop) return;
    const text = notes.value.trim();
    if (!text) return;
    output.textContent = 'Sovra AI özet hazırlıyor…';
    try {
      const res = await desktop.ai.complete({
        systemPrompt: 'Kısa, net Türkçe toplantı gündemi ve eylem maddeleri hazırla.',
        prompt: text,
        maxTokens: 400
      });
      output.textContent = res.text;
    } catch (e) {
      output.textContent = 'Hata: ' + e.message;
    }
  });

  document.getElementById('loadConnectors').addEventListener('click', refreshConnectors);
  void refreshConnectors();
})();
</script>
</body>
</html>`,
  },
];
