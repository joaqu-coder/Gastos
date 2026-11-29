import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('no hay ids duplicados en index.html', () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const repetidos = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(repetidos, []);
});

test('todo $("id") de app.js existe en index.html', () => {
  const usados = [...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  const existentes = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const huerfanos = [...new Set(usados)].filter((id) => !existentes.has(id));
  assert.deepEqual(huerfanos, []);
});
