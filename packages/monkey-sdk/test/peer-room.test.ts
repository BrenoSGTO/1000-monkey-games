import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRoomCancelled } from '../src/peer-room.ts';
import { FakeNetwork, TestRoom } from './fake-peer.ts';

async function roomWith(guestNames: string[]) {
  const network = new FakeNetwork();
  const host = new TestRoom(network);
  const code = await host.hostRoom('Host');
  const guests: TestRoom[] = [];
  for (const name of guestNames) {
    const guest = new TestRoom(network);
    await guest.joinRoom(code, name);
    guests.push(guest);
  }
  return { network, host, code, guests };
}

const names = (room: TestRoom) => room.getPlayers().map((p) => p.name);

test('host e convidados veem a mesma lista de jogadores', async () => {
  const { host, code, guests } = await roomWith(['Ana', 'Bia']);
  assert.match(code, /^[A-Z2-9]{4}$/);
  assert.deepEqual(names(host), ['Host', 'Ana', 'Bia']);
  assert.deepEqual(names(guests[0]), ['Host', 'Ana', 'Bia']);
  assert.deepEqual(names(guests[1]), ['Host', 'Ana', 'Bia']);
  assert.equal(guests[0].roomCode, code);
  assert.equal(host.getPlayers().filter((p) => p.isHost).length, 1);
});

test('mensagem de convidado chega ao host e aos outros convidados, sem eco', async () => {
  const { host, guests } = await roomWith(['Ana', 'Bia']);
  guests[0].send('pulo', { x: 1 });
  assert.deepEqual(host.log.messages.map((m) => [m.type, m.senderName, m.payload]), [['pulo', 'Ana', { x: 1 }]]);
  assert.equal(guests[1].log.messages[0].senderId, guests[0].localPlayer.id);
  assert.equal(guests[0].log.messages.length, 0);
});

test('convidado não consegue se passar por outro jogador', async () => {
  const { host, guests } = await roomWith(['Ana', 'Bia']);
  guests[0].peer.connections[0].send({
    type: 'pulo',
    senderId: host.localPlayer.id,
    senderName: 'Host',
    timestamp: 1,
    payload: null,
  });
  for (const room of [host, guests[1]]) {
    assert.equal(room.log.messages[0].senderId, guests[0].localPlayer.id);
    assert.equal(room.log.messages[0].senderName, 'Ana');
  }
});

test('convidado não substitui a lista de jogadores nem envia mensagens internas', async () => {
  const { host, guests } = await roomWith(['Ana', 'Bia']);
  const raw = guests[0].peer.connections[0];
  raw.send({ type: '__sdk:roster', payload: [] });
  raw.send({ type: '__sdk:qualquer', payload: 1 });
  assert.deepEqual(names(host), ['Host', 'Ana', 'Bia']);
  assert.deepEqual(names(guests[1]), ['Host', 'Ana', 'Bia']);
  assert.equal(host.log.messages.length, 0);
});

test('dados malformados são descartados sem derrubar a sala', async () => {
  const { host, guests } = await roomWith(['Ana']);
  const raw = guests[0].peer.connections[0];
  for (const junk of [null, 42, 'oi', [], {}, { type: 7 }, { type: '' }]) raw.send(junk);
  host.peer.connections[0].send({ type: '__sdk:roster', payload: 'quebrado' });
  assert.equal(host.log.messages.length, 0);
  assert.deepEqual(names(guests[0]), ['Host', 'Ana']);
});

test('perfil hostil é limpo antes de chegar aos jogos', async () => {
  const { host, guests } = await roomWith(['Ana']);
  guests[0].peer.connections[0].send({
    type: '__sdk:hello',
    payload: { id: 'outro', isHost: true, name: '<img src=x onerror="a()">', color: 'red;"><script>' },
  });
  const ana = host.getPlayers()[1];
  assert.equal(ana.id, guests[0].localPlayer.id);
  assert.equal(ana.isHost, false);
  assert.doesNotMatch(ana.name, /[<>"]/);
  assert.equal(ana.color, '#facc15');
});

test('troca de nome do convidado chega a todos', async () => {
  const { host, guests } = await roomWith(['Ana', 'Bia']);
  guests[0].setPlayerName('Carla');
  for (const room of [host, ...guests]) assert.deepEqual(names(room), ['Host', 'Carla', 'Bia']);
});

test('saída de convidado atualiza a lista de quem ficou', async () => {
  const { host, guests } = await roomWith(['Ana', 'Bia']);
  guests[0].disconnect();
  assert.deepEqual(names(host), ['Host', 'Bia']);
  assert.deepEqual(names(guests[1]), ['Host', 'Bia']);
  assert.equal(guests[0].roomCode, null);
  assert.equal(guests[0].peer.destroyed, true);
});

test('quando o host cai, não sobram jogadores fantasmas nos convidados', async () => {
  const { host, guests } = await roomWith(['Ana', 'Bia']);
  const events: string[] = [];
  guests[0].subscribe((event) => events.push(event));
  host.disconnect();
  assert.deepEqual(names(guests[0]), ['Ana']);
  assert.deepEqual(names(guests[1]), ['Bia']);
  assert.deepEqual(events, ['lost']);
});

test('queda da sinalização mantém a partida e reconecta com o mesmo código', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { network, host, code, guests } = await roomWith(['Ana']);
  const before = [...host.log.status];
  host.peer.dropSignaling();
  assert.deepEqual(host.log.status, before, 'o jogo não deve receber erro');
  guests[0].send('pulo', 1);
  assert.equal(host.log.messages.length, 1);

  t.mock.timers.tick(1_000);
  assert.equal(host.peer.reconnects, 1);
  assert.equal(host.roomCode, code);
  assert.deepEqual(names(host), ['Host', 'Ana'], 'o segundo open não pode zerar a sala');

  const late = new TestRoom(network);
  await late.joinRoom(code, 'Bia');
  assert.deepEqual(names(host), ['Host', 'Ana', 'Bia']);
});

test('depois de sair, a sala não tenta reconectar', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host } = await roomWith([]);
  host.peer.dropSignaling();
  host.disconnect();
  t.mock.timers.tick(120_000);
  assert.equal(host.peer.reconnects, 0);
});

test('código já usado gera outro em vez de falhar', async () => {
  const network = new FakeNetwork();
  network.takenIds = 2;
  const host = new TestRoom(network);
  await host.hostRoom();
  assert.equal(network.created.length, 3);
  assert.ok(network.created.slice(0, 2).every((p) => p.destroyed));
  assert.equal(host.log.status.includes('error'), false);
});

test('sala inexistente rejeita e não deixa o jogo achando que está conectado', async () => {
  const guest = new TestRoom(new FakeNetwork());
  await assert.rejects(guest.joinRoom('ZZZZ'), /Sala inexistente/);
  assert.equal(guest.roomCode, null);
  assert.deepEqual(guest.getPlayers(), []);
  assert.equal(guest.peer.destroyed, true);
  assert.equal(guest.log.status.at(-1), 'error');
});

test('conexão que nunca abre termina por tempo esgotado', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const guest = new TestRoom(new FakeNetwork());
  const joining = guest.joinRoom('AAAA');
  guest.peer.connect = () => ({ on() {} }) as any;
  await Promise.resolve();
  const check = assert.rejects(joining, /Tempo esgotado/);
  t.mock.timers.tick(30_000);
  await check;
  assert.equal(guest.log.status.at(-1), 'error');
});

test('nova tentativa cancela a anterior e ignora os eventos dela', async () => {
  const network = new FakeNetwork();
  const room = new TestRoom(network);
  const first = room.hostRoom();
  const firstPeer = room.peer;
  const second = room.hostRoom();
  await assert.rejects(first, isRoomCancelled);
  const code = await second;
  firstPeer.emit('open', 'antigo');
  firstPeer.emit('error', new Error('antigo'));
  assert.equal(room.roomCode, code);
  assert.equal(firstPeer.destroyed, true);
  assert.equal(room.log.status.filter((s) => s === 'connected').length, 1);
  assert.equal(room.log.status.includes('error'), false);
});

test('disconnect durante a conexão rejeita em vez de deixar a promessa presa', async () => {
  const room = new TestRoom(new FakeNetwork());
  const joining = room.joinRoom('AAAA');
  room.disconnect();
  await assert.rejects(joining, isRoomCancelled);
  assert.equal(room.log.status.at(-1), 'idle');
});

test('código digitado com espaços, traço e minúsculas é aceito', async () => {
  const { network, code } = await roomWith([]);
  const guest = new TestRoom(network);
  await guest.joinRoom(` mky-${code.slice(0, 2).toLowerCase()}-${code.slice(2)} `);
  assert.equal(guest.roomCode, code);
  await assert.rejects(guest.joinRoom('  '), /invalido/);
});

test('o jogo pode sair da sala dentro do próprio callback', async () => {
  const network = new FakeNetwork();
  const host = new TestRoom(network);
  const code = await host.hostRoom();
  const guest: TestRoom = new TestRoom(network, {
    onPlayersChange: (players) => {
      if (players.length === 1 && guest.roomCode) guest.disconnect();
    },
  });
  await guest.joinRoom(code);
  host.disconnect();
  assert.equal(guest.roomCode, null);
  assert.equal(guest.log.status.at(-1), 'idle');
});
