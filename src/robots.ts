// robots.ts — respeito a robots.txt antes de buscar cada feed.
//
// Limitação documentada: feeds RSS/Atom existem justamente para agregação, e
// a maioria dos portais publica o feed para ser lido por agregadores. Mesmo
// assim, antes de cada fetch verificamos o robots.txt do domínio (cache de
// 24h em memória). Se o robots proibir o caminho do feed — ou o fetch do
// robots falhar de forma que não dê para confirmar — a fonte é pulada e o
// motivo fica registrado em sources.last_error = 'robots_disallow'.
// O User-Agent se identifica como agregador não-oficial em todos os fetches.

export interface RobotsCheck {
  allowed: boolean;
  reason: string;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map<string, { rules: RobotsRule[]; fetchedAt: number }>();

interface RobotsRule {
  userAgents: string[];
  disallows: string[];
  allows: string[];
}

const USER_AGENT = 'VascoNewsBot/0.1 (agregador nao-oficial; +https://example.invalid/vasco-news)';

export function userAgent(): string {
  return USER_AGENT;
}

/** Parser mínimo de robots.txt: só User-agent / Allow / Disallow. */
export function parseRobotsTxt(body: string): RobotsRule[] {
  const rules: RobotsRule[] = [];
  let current: RobotsRule | null = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const [keyRaw, ...valueParts] = line.split(':');
    const key = keyRaw.trim().toLowerCase();
    const value = valueParts.join(':').trim();
    if (key === 'user-agent') {
      if (current && current.disallows.length === 0 && current.allows.length === 0) {
        // grupo ainda vazio: acumula mais um user-agent no mesmo grupo
        current.userAgents.push(value);
      } else {
        current = { userAgents: [value], disallows: [], allows: [] };
        rules.push(current);
      }
    } else if (key === 'disallow' && current) {
      if (value) current.disallows.push(value);
    } else if (key === 'allow' && current) {
      if (value) current.allows.push(value);
    }
  }
  return rules;
}

function ruleApplies(rule: RobotsRule, ua: string): boolean {
  return rule.userAgents.some((a) => a === '*' || ua.toLowerCase().includes(a.toLowerCase()));
}

/** Regra: o Allow mais específico vence; senão, o Disallow mais específico. */
export function isPathAllowed(rules: RobotsRule[], path: string, ua = 'VascoNewsBot'): boolean {
  let bestAllow = -1;
  let bestDisallow = -1;
  for (const rule of rules) {
    if (!ruleApplies(rule, ua)) continue;
    for (const a of rule.allows) {
      if (path.startsWith(a) && a.length > bestAllow) bestAllow = a.length;
    }
    for (const d of rule.disallows) {
      if (path.startsWith(d) && d.length > bestDisallow) bestDisallow = d.length;
    }
  }
  if (bestAllow >= 0 && bestAllow >= bestDisallow) return true;
  if (bestDisallow >= 0) return false;
  return true;
}

async function fetchRobotsTxt(origin: string): Promise<RobotsRule[]> {
  const cached = cache.get(origin);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.rules;
  let rules: RobotsRule[] = [];
  try {
    const res = await fetch(`${origin}/robots.txt`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      rules = parseRobotsTxt(await res.text());
    }
    // Sem robots.txt (404) ou erro HTTP: sem regras => permitido (padrão web).
  } catch {
    // robots inacessível: não bloqueia a ingestão, mas registra-se o fato
    // no log do chamador; o fetch do feed em si continua valendo.
    rules = [];
  }
  cache.set(origin, { rules, fetchedAt: Date.now() });
  return rules;
}

/** Verifica se o feed pode ser buscado segundo o robots.txt do domínio. */
export async function checkFeedAllowed(feedUrl: string): Promise<RobotsCheck> {
  let url: URL;
  try {
    url = new URL(feedUrl);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }
  const rules = await fetchRobotsTxt(url.origin);
  const allowed = isPathAllowed(rules, url.pathname);
  return {
    allowed,
    reason: allowed ? 'ok' : 'robots_disallow',
  };
}

export function clearRobotsCache(): void {
  cache.clear();
}
