import type { PeerEnvelope, PlayerProfile } from './types.ts';

/**
 * Tudo que chega pelo WebRTC foi escrito por outra pessoa. Vários jogos montam placares com
 * innerHTML, então nome e cor são limpos aqui, uma vez, antes de chegar em qualquer jogo.
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapa um valor para uso em innerHTML (texto ou atributo). Use em todo campo vindo da rede. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

export const MAX_NAME_LENGTH = 20;
export const MAX_ROSTER_SIZE = 32;
export const DEFAULT_PLAYER_NAME = 'Macaco';
export const DEFAULT_PLAYER_COLOR = '#facc15';

/** Remove caracteres de controle e os que quebram HTML (`<`, `>`, `"`). Retorna '' se não sobrar nada. */
export function cleanPlayerName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .slice(0, 200)
    .replace(/[\u0000-\u001f\u007f<>"]/g, '')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

export function cleanPlayerColor(value: unknown): string {
  return typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)
    ? value
    : DEFAULT_PLAYER_COLOR;
}

/** Perfil enviado por um jogador. Id e isHost são decididos por quem recebe, nunca pelo remetente. */
export function parseProfile(value: unknown, id: string, isHost: boolean): PlayerProfile {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<PlayerProfile>;
  return {
    id,
    name: cleanPlayerName(raw.name) || DEFAULT_PLAYER_NAME,
    color: cleanPlayerColor(raw.color),
    isHost,
  };
}

/** Lista de jogadores enviada pelo host. Retorna null se não for uma lista. */
export function parseRoster(value: unknown): PlayerProfile[] | null {
  if (!Array.isArray(value)) return null;
  const out: PlayerProfile[] = [];
  for (const item of value.slice(0, MAX_ROSTER_SIZE)) {
    const id = (item as Partial<PlayerProfile> | null)?.id;
    if (typeof id !== 'string' || !id || id.length > 100 || /[<>"]/.test(id)) continue;
    out.push(parseProfile(item, id, (item as PlayerProfile).isHost === true));
  }
  return out;
}

/** Confere o formato do envelope. O payload continua sendo responsabilidade de cada jogo. */
export function parseEnvelope(value: unknown): PeerEnvelope<unknown> | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<PeerEnvelope<unknown>>;
  if (typeof raw.type !== 'string' || !raw.type) return null;
  return {
    type: raw.type,
    senderId: typeof raw.senderId === 'string' ? raw.senderId : '',
    senderName: cleanPlayerName(raw.senderName) || DEFAULT_PLAYER_NAME,
    timestamp: typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp) ? raw.timestamp : Date.now(),
    payload: raw.payload,
  };
}
