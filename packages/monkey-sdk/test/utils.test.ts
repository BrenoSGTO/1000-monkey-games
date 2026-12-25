import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { mulberry32 } from '../src/random.ts';
import { cleanPlayerColor, cleanPlayerName, escapeHtml, parseEnvelope, parseRoster } from '../src/sanitize.ts';
import { getGameScore, reportGameScore } from '../src/scores.ts';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  },
});
beforeEach(() => store.clear());

test('escapeHtml cobre texto, atributo e valores que não são string', () => {
  assert.equal(escapeHtml(`<a b="c" d='e'>&`), '&lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;&amp;');
  assert.equal(escapeHtml(12), '12');
  assert.equal(escapeHtml(undefined), '');
});

test('nome é limitado e mantém acentos, apóstrofo e emoji', () => {
  assert.equal(cleanPlayerName("  Zé D'Ávila 🐒 "), "Zé D'Ávila 🐒");
  assert.equal(cleanPlayerName('a'.repeat(50)).length, 20);
  assert.equal(cleanPlayerName('<>\n'), '');
  assert.equal(cleanPlayerName({}), '');
});

test('cor só aceita hexadecimal', () => {
  assert.equal(cleanPlayerColor('#38bdf8'), '#38bdf8');
  assert.equal(cleanPlayerColor('#abc'), '#abc');
  for (const bad of ['red', '#12', '#38bdf8;x', null]) assert.equal(cleanPlayerColor(bad), '#facc15');
});

test('roster ignora itens inválidos e tem tamanho limitado', () => {
  assert.equal(parseRoster({}), null);
  const roster = parseRoster([null, {}, { id: '' }, { id: 'a"b' }, { id: 'ok', name: 'Ana', isHost: 'sim' }]);
  assert.deepEqual(roster, [{ id: 'ok', name: 'Ana', color: '#facc15', isHost: false }]);
  assert.ok(parseRoster(Array.from({ length: 500 }, (_, i) => ({ id: `p${i}` })))!.length <= 32);
});

test('envelope preserva o payload do jogo', () => {
  const payload = { html: '<b>', lista: [1, 2] };
  assert.equal(parseEnvelope({ type: 'x', senderId: 'a', senderName: 'A', timestamp: 5, payload })!.payload, payload);
  assert.equal(parseEnvelope({ payload }), null);
});

/** Segunda variante que existia em angrybirds e skylines, antes de virar uma só no SDK. */
function oldMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('mulberry32 gera a mesma sequência das cópias antigas', () => {
  for (const seed of [0, 1, 99, 123456, 2 ** 31, 2 ** 32 - 1, -5]) {
    const now = mulberry32(seed);
    const old = oldMulberry32(seed);
    for (let i = 0; i < 2000; i++) assert.equal(now(), old());
  }
});

test('recorde guarda o maior valor e conta partidas', () => {
  reportGameScore('jogo', 10.9, { fase: 1 });
  reportGameScore('jogo', 4, { fase: 2 });
  const score = getGameScore('jogo');
  assert.equal(score.bestScore, 10);
  assert.equal(score.plays, 2);
  assert.deepEqual(score.extra, { fase: 2 });
});

test('recorde corrompido ou pontuação inválida não quebra o portal', () => {
  for (const raw of ['null', '{', '[]', '{"bestScore":null}', '{"bestScore":"9"}']) {
    store.set('monkey-slop:score:jogo', raw);
    assert.equal(getGameScore('jogo').bestScore, 0);
  }
  assert.equal(reportGameScore('jogo', Number.NaN).bestScore, 0);
});
