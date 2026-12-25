import Peer, { type DataConnection } from 'peerjs';
import { cleanPlayerName, parseEnvelope, parseProfile, parseRoster } from './sanitize.ts';
import type { PeerEnvelope, PlayerProfile } from './types.ts';

const MONKEY_COLORS = [
  '#facc15',
  '#4ade80',
  '#fb7185',
  '#38bdf8',
  '#f97316',
  '#c084fc',
];

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const CONNECT_TIMEOUT_MS = 30_000;
const HOST_CODE_ATTEMPTS = 4;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export type PeerRoomStatus = 'idle' | 'connecting' | 'connected' | 'error';

/** `lost`: o host caiu e este convidado ficou sozinho na sala. */
export type PeerRoomEvent = PeerRoomStatus | 'lost';

export interface PeerRoomCallbacks<TMessage = unknown> {
  onStatus?: (status: PeerRoomStatus, detail?: string) => void;
  onPlayersChange?: (players: PlayerProfile[]) => void;
  onMessage?: (envelope: PeerEnvelope<TMessage>) => void;
}

function randomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function randomMonkeyName(): string {
  const adjectives = ['Calvo', 'Vesgo', 'Maluco', 'Careca', 'Tonto', 'Surtado', 'Banguela', 'Zoiudo'];
  const nouns = ['Chimp', 'Macaco', 'Gorila', 'Sagui', 'Babuino', 'Orangotango'];
  const a = adjectives[Math.floor(Math.random() * adjectives.length)];
  const n = nouns[Math.floor(Math.random() * nouns.length)];
  return `${n} ${a}`;
}

/** Uma tentativa de criar/entrar em sala. Eventos de sessões antigas são ignorados. */
interface RoomSession {
  peer: Peer | null;
  /** true depois que a sala abriu (host) ou o canal com o host abriu (convidado). */
  established: boolean;
  settle: { resolve: () => void; reject: (err: Error) => void } | null;
  connectTimer?: ReturnType<typeof setTimeout>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnectAttempts: number;
}

function cancelledError(): Error {
  const err = new Error('Conexao cancelada');
  err.name = 'AbortError';
  return err;
}

/** A promessa de hostRoom/joinRoom foi trocada por outra tentativa ou por disconnect(). */
export function isRoomCancelled(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export class PeerRoom<TMessage = unknown> {
  private readonly gameSlug: string;
  private session: RoomSession | null = null;
  private connections = new Map<string, DataConnection>();
  private players = new Map<string, PlayerProfile>();
  private callbacks: PeerRoomCallbacks<TMessage>;
  private eventListeners = new Set<(event: PeerRoomEvent, detail?: string) => void>();
  private readonly onPageHide = () => this.closeSession();

  public roomCode: string | null = null;
  public localPlayer: PlayerProfile;

  constructor(gameSlug: string, callbacks: PeerRoomCallbacks<TMessage> = {}) {
    this.gameSlug = gameSlug.replace(/[^a-z0-9-]/gi, '').toLowerCase();
    this.callbacks = callbacks;
    this.localPlayer = {
      id: `local-${Math.random().toString(36).slice(2, 8)}`,
      name: randomMonkeyName(),
      color: MONKEY_COLORS[Math.floor(Math.random() * MONKEY_COLORS.length)],
      isHost: false,
    };
  }

  /** Ponto de troca para testes: cria a conexão com o servidor de sinalização. */
  protected createPeer(id?: string): Peer {
    const options = { config: { iceServers: ICE_SERVERS } };
    return id ? new Peer(id, options) : new Peer(options);
  }

  getPlayers(): PlayerProfile[] {
    return Array.from(this.players.values());
  }

  /** Escuta mudanças da sala sem ocupar os callbacks do jogo. Retorna a função que cancela. */
  subscribe(listener: (event: PeerRoomEvent, detail?: string) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private emitStatus(status: PeerRoomStatus, detail?: string): void {
    this.callbacks.onStatus?.(status, detail);
    this.emitEvent(status, detail);
  }

  private emitEvent(event: PeerRoomEvent, detail?: string): void {
    for (const listener of this.eventListeners) listener(event, detail);
  }

  private emitPlayers(): void {
    this.callbacks.onPlayersChange?.(this.getPlayers());
  }

  setPlayerName(name: string): void {
    const clean = cleanPlayerName(name);
    if (!clean) return;
    this.localPlayer.name = clean;
    if (!this.players.has(this.localPlayer.id)) return;
    this.players.set(this.localPlayer.id, { ...this.localPlayer });
    if (this.localPlayer.isHost) {
      this.broadcastRoster();
    } else {
      this.emitPlayers();
      this.sendHello();
    }
  }

  private toPeerId(code: string): string {
    return `mky-${this.gameSlug}-${code}`;
  }

  async hostRoom(playerName?: string): Promise<string> {
    this.disconnect();
    if (playerName) this.localPlayer.name = cleanPlayerName(playerName) || this.localPlayer.name;

    const session = this.startSession();
    let code = '';

    return new Promise<string>((resolve, reject) => {
      session.settle = { resolve: () => resolve(code), reject };

      const open = (attempt: number) => {
        code = randomCode();
        this.emitStatus('connecting', `Abrindo sala ${code}...`);
        if (session !== this.session) return;
        const peer = this.createPeer(this.toPeerId(code));
        session.peer = peer;

        peer.on('open', (id) => {
          if (session !== this.session || session.peer !== peer) return;
          session.reconnectAttempts = 0;
          // O PeerJS emite 'open' de novo ao reconectar: a sala continua a mesma.
          if (session.established) return;
          this.roomCode = code;
          this.localPlayer.id = id;
          this.localPlayer.isHost = true;
          this.players.clear();
          this.players.set(id, { ...this.localPlayer });
          this.establish(session, `Host da sala ${code}`);
          if (session === this.session) this.emitPlayers();
        });

        peer.on('connection', (conn) => {
          if (session !== this.session) {
            conn.close();
            return;
          }
          this.attachConnection(session, conn);
        });

        peer.on('disconnected', () => {
          if (session.peer === peer) this.scheduleReconnect(session);
        });

        peer.on('error', (err) => {
          if (session !== this.session || session.peer !== peer) return;
          // Com a sala aberta, falha de sinalização ou de um convidado não derruba quem já joga.
          if (session.established) return;
          if (err.type === 'unavailable-id' && attempt < HOST_CODE_ATTEMPTS) {
            session.peer = null;
            peer.destroy();
            open(attempt + 1);
            return;
          }
          this.failSession(session, err, 'Erro WebRTC');
        });
      };
      open(1);
    });
  }

  async joinRoom(rawCode: string, playerName?: string): Promise<void> {
    this.disconnect();
    if (playerName) this.localPlayer.name = cleanPlayerName(playerName) || this.localPlayer.name;

    const code = rawCode.trim().toUpperCase().replace(/^MKY-/, '').replace(/[^A-Z0-9]/g, '');
    if (!code) throw new Error('Codigo de sala invalido');

    const session = this.startSession();

    return new Promise<void>((resolve, reject) => {
      session.settle = { resolve, reject };
      this.emitStatus('connecting', `Entrando na sala ${code}...`);
      if (session !== this.session) return;
      const peer = this.createPeer();
      session.peer = peer;

      peer.on('open', (id) => {
        if (session !== this.session || session.established) return;
        this.localPlayer.id = id;
        this.localPlayer.isHost = false;
        this.players.clear();
        this.players.set(id, { ...this.localPlayer });

        const conn = peer.connect(this.toPeerId(code), { reliable: true });
        if (!conn) return;
        this.attachConnection(session, conn, () => {
          this.roomCode = code;
          this.sendHello();
          this.establish(session, `Conectado na sala ${code}`);
        });
        conn.on('error', (err) => {
          if (!session.established) this.failSession(session, err, 'Falha ao conectar na sala');
        });
      });

      peer.on('error', (err) => {
        // Depois de entrar, os dados vão direto para o host e a sinalização não faz mais falta.
        if (!session.established) this.failSession(session, err, 'Falha ao conectar na sala');
      });
    });
  }

  private startSession(): RoomSession {
    const session: RoomSession = {
      peer: null,
      established: false,
      settle: null,
      reconnectAttempts: 0,
    };
    session.connectTimer = setTimeout(() => {
      this.failSession(session, new Error('Tempo esgotado ao conectar na sala'), '');
    }, CONNECT_TIMEOUT_MS);
    this.session = session;
    // Fechar a aba avisa os outros na hora, em vez de esperar o ICE expirar.
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
    return session;
  }

  private establish(session: RoomSession, detail: string): void {
    session.established = true;
    clearTimeout(session.connectTimer);
    const settle = session.settle;
    session.settle = null;
    this.emitStatus('connected', detail);
    settle?.resolve();
  }

  private failSession(session: RoomSession, err: Error, fallback: string): void {
    if (session !== this.session) return;
    const settle = session.settle;
    session.settle = null;
    this.closeSession();
    this.emitStatus('error', err.message || fallback);
    settle?.reject(err);
  }

  /** Mantém o código da sala válido para novos convidados quando a sinalização cai. */
  private scheduleReconnect(session: RoomSession): void {
    if (session !== this.session || !session.established) return;
    clearTimeout(session.reconnectTimer);
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** session.reconnectAttempts);
    session.reconnectAttempts++;
    session.reconnectTimer = setTimeout(() => {
      const peer = session.peer;
      if (session !== this.session || !peer || peer.destroyed || !peer.disconnected) return;
      peer.reconnect();
    }, delay);
  }

  private attachConnection(session: RoomSession, conn: DataConnection, onOpen?: () => void): void {
    conn.on('open', () => {
      if (session !== this.session) {
        conn.close();
        return;
      }
      const previous = this.connections.get(conn.peer);
      this.connections.set(conn.peer, conn);
      if (previous && previous !== conn) previous.close();
      onOpen?.();
    });

    conn.on('data', (raw) => {
      if (session !== this.session || this.connections.get(conn.peer) !== conn) return;
      const env = parseEnvelope(raw);
      if (!env) return;
      if (this.localPlayer.isHost) this.handleGuestMessage(conn, env);
      else this.handleHostMessage(env);
    });

    conn.on('close', () => {
      // Uma conexão já substituída por outra do mesmo jogador não o remove da sala.
      if (session !== this.session || this.connections.get(conn.peer) !== conn) return;
      this.connections.delete(conn.peer);
      if (this.localPlayer.isHost) {
        if (this.players.delete(conn.peer)) this.broadcastRoster();
        return;
      }
      // Os convidados só falam entre si através do host: sem ele, ninguém mais está acessível.
      this.players.clear();
      this.players.set(this.localPlayer.id, { ...this.localPlayer });
      this.emitEvent('lost', 'O host saiu da sala');
      this.emitPlayers();
    });
  }

  private handleGuestMessage(conn: DataConnection, env: PeerEnvelope<unknown>): void {
    if (env.type === '__sdk:hello') {
      this.players.set(conn.peer, parseProfile(env.payload, conn.peer, false));
      this.broadcastRoster();
      return;
    }
    // Mensagens internas só partem do host.
    if (env.type.startsWith('__sdk:')) return;

    // A identidade vem da conexão, não do que o remetente escreveu.
    env.senderId = conn.peer;
    env.senderName = this.players.get(conn.peer)?.name ?? env.senderName;

    for (const [peerId, other] of this.connections) {
      if (peerId !== conn.peer && other.open) other.send(env);
    }
    this.callbacks.onMessage?.(env as PeerEnvelope<TMessage>);
  }

  private handleHostMessage(env: PeerEnvelope<unknown>): void {
    if (env.type === '__sdk:roster') {
      const roster = parseRoster(env.payload);
      if (!roster) return;
      this.players.clear();
      for (const p of roster) this.players.set(p.id, p);
      this.emitPlayers();
      return;
    }
    if (env.type.startsWith('__sdk:')) return;
    this.callbacks.onMessage?.(env as PeerEnvelope<TMessage>);
  }

  private sendHello(): void {
    this.sendEnvelope('__sdk:hello', { ...this.localPlayer });
  }

  private broadcastRoster(): void {
    this.emitPlayers();
    this.sendEnvelope('__sdk:roster', this.getPlayers());
  }

  send(type: string, payload: TMessage): void {
    this.sendEnvelope(type, payload);
  }

  private sendEnvelope(type: string, payload: unknown): void {
    if (this.connections.size === 0) return;
    const envelope: PeerEnvelope<unknown> = {
      type,
      senderId: this.localPlayer.id,
      senderName: this.localPlayer.name,
      timestamp: Date.now(),
      payload,
    };
    for (const conn of this.connections.values()) {
      if (conn.open) conn.send(envelope);
    }
  }

  getShareUrl(): string {
    if (!this.roomCode || typeof window === 'undefined') return '';
    const url = new URL(window.location.href);
    url.searchParams.set('room', this.roomCode);
    return url.toString();
  }

  getRoomFromUrl(): string | null {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('room');
  }

  /** Fecha tudo sem avisar o jogo. Zerar `session` antes faz os eventos de fechamento serem ignorados. */
  private closeSession(): void {
    const session = this.session;
    this.session = null;
    const open = Array.from(this.connections.values());
    this.connections.clear();
    this.players.clear();
    this.roomCode = null;
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
    if (!session) return;

    clearTimeout(session.connectTimer);
    clearTimeout(session.reconnectTimer);
    for (const conn of open) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    try {
      session.peer?.destroy();
    } catch {
      // ignore
    }
    session.settle?.reject(cancelledError());
    session.settle = null;
  }

  disconnect(): void {
    this.closeSession();
    this.emitStatus('idle');
    this.emitPlayers();
  }
}
