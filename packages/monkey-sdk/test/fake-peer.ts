import type Peer from 'peerjs';
import { PeerRoom, type PeerRoomCallbacks } from '../src/peer-room.ts';

type Handler = (...args: any[]) => void;

class Emitter {
  private handlers = new Map<string, Handler[]>();

  on(event: string, handler: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }
}

/** Uma ponta do canal de dados. Entrega na hora e clona, como o WebRTC faria. */
export class FakeConnection extends Emitter {
  open = false;
  other: FakeConnection | null = null;
  readonly sent: any[] = [];

  readonly peer: string;

  constructor(peer: string) {
    super();
    this.peer = peer;
  }

  send(data: unknown): void {
    if (!this.open) throw new Error('conexão fechada');
    this.sent.push(structuredClone(data));
    this.other?.emit('data', structuredClone(data));
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
    this.other?.close();
  }
}

/** Servidor de sinalização em memória, com o mesmo comportamento observável do PeerJS. */
export class FakeNetwork {
  readonly peers = new Map<string, FakePeer>();
  readonly created: FakePeer[] = [];
  takenIds = 0;
  private nextId = 1;

  autoId(): string {
    return `guest-${this.nextId++}`;
  }
}

export class FakePeer extends Emitter {
  destroyed = false;
  disconnected = false;
  reconnects = 0;
  readonly connections: FakeConnection[] = [];

  readonly id: string;
  private readonly network: FakeNetwork;

  constructor(network: FakeNetwork, id: string) {
    super();
    this.network = network;
    this.id = id;
    network.created.push(this);
    queueMicrotask(() => {
      if (this.destroyed) return;
      if (network.takenIds > 0) {
        network.takenIds--;
        this.emit('error', Object.assign(new Error('ID ocupado'), { type: 'unavailable-id' }));
        return;
      }
      network.peers.set(id, this);
      this.emit('open', id);
    });
  }

  connect(remoteId: string): FakeConnection {
    const local = new FakeConnection(remoteId);
    this.connections.push(local);
    queueMicrotask(() => {
      const host = this.network.peers.get(remoteId);
      if (!host) {
        this.emit('error', Object.assign(new Error('Sala inexistente'), { type: 'peer-unavailable' }));
        return;
      }
      const remote = new FakeConnection(this.id);
      host.connections.push(remote);
      local.other = remote;
      remote.other = local;
      host.emit('connection', remote);
      remote.open = true;
      local.open = true;
      remote.emit('open');
      local.emit('open');
    });
    return local;
  }

  /** Queda do servidor de sinalização: os canais de dados continuam abertos. */
  dropSignaling(): void {
    this.disconnected = true;
    this.network.peers.delete(this.id);
    this.emit('error', Object.assign(new Error('Lost connection to server.'), { type: 'network' }));
    this.emit('disconnected', this.id);
  }

  reconnect(): void {
    this.reconnects++;
    this.disconnected = false;
    this.network.peers.set(this.id, this);
    this.emit('open', this.id);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.network.peers.delete(this.id);
    for (const conn of this.connections) conn.close();
    this.emit('close');
  }
}

export interface Recorded {
  status: string[];
  messages: any[];
  players: string[][];
}

export class TestRoom extends PeerRoom<any> {
  readonly log: Recorded;
  readonly network: FakeNetwork;

  constructor(network: FakeNetwork, callbacks: PeerRoomCallbacks<any> = {}) {
    const log: Recorded = { status: [], messages: [], players: [] };
    super('jogo-teste', {
      onStatus: (status, detail) => {
        log.status.push(status);
        callbacks.onStatus?.(status, detail);
      },
      onMessage: (env) => {
        log.messages.push(env);
        callbacks.onMessage?.(env);
      },
      onPlayersChange: (players) => {
        log.players.push(players.map((p) => p.name));
        callbacks.onPlayersChange?.(players);
      },
    });
    this.log = log;
    this.network = network;
  }

  peer!: FakePeer;

  protected override createPeer(id?: string): Peer {
    this.peer = new FakePeer(this.network, id ?? this.network.autoId());
    return this.peer as unknown as Peer;
  }
}
