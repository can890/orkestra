/**
 * Eski stil katmanını (src/styles/legacy.css) budar: kaynak kodda (src/**\/*.ts,tsx) hiç geçmeyen
 * bir sınıfa bağlı seçicileri siler, boş kalan kural ve @media bloklarını kaldırır.
 *
 *   node dev/prune-legacy-css.mjs          # yalnızca rapor
 *   node dev/prune-legacy-css.mjs --write  # dosyayı yerinde güncelle
 *
 * Güvenli varsayımlar: `is-*` / `has-*` değiştiricileri (kaynakta `is-${…}` ile dinamik üretilir)
 * tek başına ölü sayılmaz; sınıfsız seçiciler (html, body, [data-theme]…) ve @keyframes korunur.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, '..');
const require = createRequire(join(appRoot, 'package.json'));
const postcss = require('postcss');

const write = process.argv.includes('--write');
const cssPath = join(appRoot, 'src/styles/legacy.css');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx?|mts)$/.test(name) && !/\.test\./.test(name)) out.push(full);
  }
  return out;
}

const tokens = new Set();
for (const file of walk(join(appRoot, 'src'))) {
  for (const match of readFileSync(file, 'utf8').matchAll(/[A-Za-z0-9_-]+/g)) tokens.add(match[0]);
}

const isModifier = (cls) => /^(is|has)-/.test(cls);
function selectorAlive(selector) {
  const classes = [...selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]);
  return classes.every((cls) => isModifier(cls) || tokens.has(cls));
}

const root = postcss.parse(readFileSync(cssPath, 'utf8'));
let removedSelectors = 0;
let removedRules = 0;
const before = root.toString().split('\n').length;

root.walkRules((rule) => {
  if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
  const alive = rule.selectors.filter(selectorAlive);
  removedSelectors += rule.selectors.length - alive.length;
  if (alive.length === 0) {
    rule.remove();
    removedRules += 1;
  } else if (alive.length !== rule.selectors.length) {
    rule.selectors = alive;
  }
});

// İçi boşalan @media / @supports bloklarını temizle (katman bloğunun kendisi kalır).
let changed = true;
while (changed) {
  changed = false;
  root.walkAtRules((at) => {
    if (at.name === 'layer') return;
    if (at.nodes && at.nodes.filter((n) => n.type !== 'comment').length === 0) {
      at.remove();
      changed = true;
    }
  });
}

const output = root.toString().replace(/\n{3,}/g, '\n\n');
const after = output.split('\n').length;
console.log(
  `legacy.css: ${removedRules} kural ve ${removedSelectors} seçici ölü; ${before} → ${after} satır`
);
if (write) {
  writeFileSync(cssPath, output);
  console.log('Yazıldı.');
}
