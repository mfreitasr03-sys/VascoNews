// Cache opcional: Redis quando REDIS_URL aponta para um servidor acessível,
// com fallback automático para cache em memória (Map com TTL).
// O app funciona sem Redis; o Redis só acelera as respostas da API.

import { Redis } from 'ioredis';

interface Entry {
  value: string;
  expiresAt: number;
}

export class Cache {
  private redis: Redis | null = null;
  private memory = new Map<string, Entry>();
  private redisAvailable = false;

  constructor(redisUrl: string | undefined) {
    if (!redisUrl) return;
    try {
      this.redis = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null, // não retentar: fallback em memória assume
        enableReadyCheck: false,
      });
      this.redis.on('error', () => {
        this.redisAvailable = false;
      });
      this.redis.on('ready', () => {
        this.redisAvailable = true;
      });
      void this.redis.connect().catch(() => {
        this.redisAvailable = false;
      });
    } catch {
      this.redis = null;
    }
  }

  async get(key: string): Promise<string | null> {
    if (this.redis && this.redisAvailable) {
      try {
        return await this.redis.get(key);
      } catch {
        // cai para memória
      }
    }
    const entry = this.memory.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.memory.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (this.redis && this.redisAvailable) {
      try {
        await this.redis.set(key, value, 'EX', ttlSeconds);
        return;
      } catch {
        // cai para memória
      }
    }
    this.memory.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  /**
   * Invalida as chaves com o prefixo (ex.: 'articles:' / 'videos:').
   * Usado pela retirada imediata (POST /admin/takedowns): sem isso, o
   * conteúdo retirado continuaria sendo servido do cache por até 60s
   * (TTL das listas) — a despublicação tem que ser imediata, não "em
   * até um minuto". Memória: apaga direto; Redis: SCAN + DEL em lotes.
   * Best-effort: falhar aqui nunca derruba a retirada (o TTL cobre).
   */
  async deletePrefix(prefix: string): Promise<void> {
    for (const key of [...this.memory.keys()]) {
      if (key.startsWith(prefix)) this.memory.delete(key);
    }
    if (this.redis && this.redisAvailable) {
      try {
        const stream = this.redis.scanStream({ match: `${prefix}*`, count: 100 });
        const keys: string[] = [];
        for await (const batch of stream) {
          keys.push(...(batch as string[]));
        }
        if (keys.length > 0) {
          await this.redis.del(...keys);
        }
      } catch {
        // cai para o TTL — a retirada já vale no banco
      }
    }
  }

  backend(): 'redis' | 'memory' {
    return this.redis && this.redisAvailable ? 'redis' : 'memory';
  }

  async close(): Promise<void> {
    if (this.redis) {
      this.redis.disconnect();
      this.redis = null;
    }
    this.memory.clear();
  }
}
