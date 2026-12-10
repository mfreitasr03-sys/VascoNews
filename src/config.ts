import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export interface SourceConfig {
  slug: string;
  name: string;
  type: 'rss' | 'youtube';
  feed_url: string;
  site_url: string;
  category: string;
  fetch_interval_minutes?: number;
  active: boolean;
  note?: string;
  channel_handle?: string;
  channel_id?: string;
  // Filtro de Fonte (só Netvasco, migration 010): veículos primários
  // aceitos no marcador "Fonte:" do item ("ge", "x", "lance", "uol",
  // "gazeta"). Ausente = sem filtro (todas as matérias entram).
  allowed_fonte?: string[];
}

export interface AppConfig {
  databaseUrl: string;
  redisUrl: string | undefined;
  port: number;
  youtubeApiKey: string | undefined;
  ingestIntervalMinutes: number;
  maxExcerptChars: number;
  // Etapa 3.5: retenção de artigos em dias (env DATA_RETENTION_DAYS,
  // padrão 30). Artigos com published_at mais antigo que o prazo são
  // removidos (DELETE direto, sem arquivo) ao fim de cada rodada de
  // ingestão — ver src/ingest/retention.ts.
  dataRetentionDays: number;
  sources: SourceConfig[];
  sourcesPath: string;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadSources(sourcesPath: string): SourceConfig[] {
  const raw = readFileSync(sourcesPath, 'utf8');
  const doc = JSON.parse(raw) as { sources?: SourceConfig[] };
  const sources = doc.sources ?? [];
  for (const s of sources) {
    if (!s.slug || !s.name || !['rss', 'youtube'].includes(s.type)) {
      throw new Error(`Fonte inválida em ${sourcesPath}: ${JSON.stringify(s)}`);
    }
  }
  return sources;
}

export function loadConfig(): AppConfig {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sourcesPath =
    process.env.SOURCES_PATH ?? path.join(root, 'config', 'sources.config.json');
  return {
    databaseUrl:
      process.env.DATABASE_URL ??
      'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news',
    redisUrl: process.env.REDIS_URL,
    port: envInt('PORT', 3000),
    youtubeApiKey: process.env.YOUTUBE_API_KEY || undefined,
    ingestIntervalMinutes: envInt('INGEST_INTERVAL_MINUTES', 10),
    maxExcerptChars: envInt('MAX_EXCERPT_CHARS', 280),
    dataRetentionDays: envInt('DATA_RETENTION_DAYS', 30),
    sources: loadSources(sourcesPath),
    sourcesPath,
  };
}
