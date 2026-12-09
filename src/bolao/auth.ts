// bolao/auth.ts — verificação do token Supabase Auth (GoTrue) para
// as rotas autenticadas do Bolão (etapa B1).
//
// Decisão de design (ver docs/DECISOES.md, seção B1): o backend NUNCA
// recebe nem armazena senha. O front usa o Supabase Auth JS
// diretamente (signUp / signIn / resetPasswordForEmail); o backend só
// verifica o token chamando GET ${SUPABASE_URL}/auth/v1/user com
// `apikey: <anon>` + `Authorization: Bearer <token>`. Esse endpoint é
// autoritativo tanto para JWT HS256 quanto ES256, sem o backend gerir
// segredo JWT nenhum.
//
// Sem SUPABASE_URL ou SUPABASE_ANON_KEY configurados, os endpoints
// autenticados de bolão respondem 503 — o mesmo padrão do INGEST_TOKEN
// ausente no POST /ingest. A anon key é pública (vai no front também)
// — mesmo assim, NUNCA a coloque no repo, no chat ou na PR: ela vai só
// por variável de ambiente.
//
// O verificador é injetável (setAuthVerifier) para os testes usarem
// stub sem rede. O cache em memória (60 s, por hash SHA-256 do token)
// só vale para o verificador padrão; o stub não passa por ele.

import { createHash } from 'node:crypto';

export interface SupabaseUser {
  id: string;
  email: string | null;
}

export type AuthVerifier = (token: string) => Promise<SupabaseUser | null>;

/** Erro interno: auth não configurada (SUPABASE_URL/ANON_KEY ausentes). */
export class SupabaseAuthNotConfigured extends Error {
  constructor() {
    super('autenticacao nao configurada (SUPABASE_URL/SUPABASE_ANON_KEY ausentes)');
    this.name = 'SupabaseAuthNotConfigured';
  }
}

const TOKEN_CACHE_TTL_MS = 60_000;

let customVerifier: AuthVerifier | null = null;
const tokenCache = new Map<string, { user: SupabaseUser; expiresAt: number }>();

/** Injeta um verificador (testes). null restaura o padrão. */
export function setAuthVerifier(verifier: AuthVerifier | null): void {
  customVerifier = verifier;
  tokenCache.clear();
}

export function supabaseAuthConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
}

function tokenCacheKey(token: string): string {
  // O token nunca é usado como chave em claro nem logado: só o hash.
  return createHash('sha256').update(token).digest('hex');
}

async function verifyWithSupabase(token: string): Promise<SupabaseUser | null> {
  const baseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!baseUrl || !anonKey) throw new SupabaseAuthNotConfigured();
  const url = `${baseUrl.replace(/\/$/, '')}/auth/v1/user`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    });
  } catch {
    // Supabase fora do ar / sem rede: token não verificável = 401
    // (o handler mapeia null para 401). Não derruba o endpoint.
    return null;
  }
  if (!res.ok) return null;
  const body = (await res.json()) as { id?: unknown; email?: unknown };
  if (typeof body.id !== 'string' || !body.id) return null;
  return {
    id: body.id,
    email: typeof body.email === 'string' ? body.email : null,
  };
}

/**
 * Verifica o Bearer token e devolve { id (sub), email } ou null quando
 * inválido. Lança SupabaseAuthNotConfigured quando SUPABASE_URL ou
 * SUPABASE_ANON_KEY não estão configurados.
 */
export async function verifySupabaseToken(token: string): Promise<SupabaseUser | null> {
  if (customVerifier) return customVerifier(token);
  const key = tokenCacheKey(token);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.user;
  const user = await verifyWithSupabase(token);
  if (user) {
    tokenCache.set(key, { user, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
  }
  return user;
}
