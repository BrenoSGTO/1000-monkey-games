export interface GameScoreRecord {
  bestScore: number;
  plays: number;
  lastPlayedAt: string;
  extra?: Record<string, number | string>;
}

const PREFIX = 'monkey-slop:score:';

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function getGameScore(slug: string): GameScoreRecord {
  try {
    const raw = localStorage.getItem(`${PREFIX}${slug}`);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<GameScoreRecord> | null;
      if (saved && typeof saved === 'object') {
        return {
          ...saved,
          bestScore: finiteOr(saved.bestScore, 0),
          plays: finiteOr(saved.plays, 0),
          lastPlayedAt: typeof saved.lastPlayedAt === 'string' ? saved.lastPlayedAt : '',
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { bestScore: 0, plays: 0, lastPlayedAt: '' };
}

export function reportGameScore(
  slug: string,
  score: number,
  extra?: Record<string, number | string>,
): GameScoreRecord {
  const prev = getGameScore(slug);
  const next: GameScoreRecord = {
    bestScore: Math.max(prev.bestScore, Math.floor(finiteOr(score, 0))),
    plays: prev.plays + 1,
    lastPlayedAt: new Date().toISOString(),
    extra: extra ? { ...prev.extra, ...extra } : prev.extra,
  };
  try {
    localStorage.setItem(`${PREFIX}${slug}`, JSON.stringify(next));
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined' && window.parent !== window) {
    window.parent.postMessage(
      { source: 'monkey-slop-game', type: 'score', slug, score: next.bestScore },
      '*',
    );
  }
  return next;
}
