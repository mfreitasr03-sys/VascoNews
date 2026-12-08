#!/usr/bin/env bash
# check-sources.sh — verifica as fontes do Vasco News na máquina de quem roda.
#
# Uso:
#   bash scripts/check-sources.sh [--help] [--timeout N] [--only-active]
#
# O que faz, fonte por fonte (lendo config/sources.config.json):
#   - RSS: faz GET no feed_url (seguindo redirects) e verifica HTTP 200 + conteúdo RSS/Atom
#     válido (contém <rss, <feed, <item ou <entry) e conta os <item>/<entry>.
#   - YouTube: se YOUTUBE_API_KEY estiver definida, resolve o channel_id
#     via YouTube Data API v3 (channels.list forHandle). Sem a chave, a
#     fonte é marcada como "skipped — sem YOUTUBE_API_KEY" e não é erro.
#
# Saída: uma linha por fonte (OK / FALHA / INATIVA / SKIP) e um resumo final.
# Código de saída: 0 se todas as fontes ATIVAS passaram; 1 caso contrário
# (fontes inativas nunca derrubam a saída — elas só são listadas).
#
# Pré-requisitos: curl e python3 (para ler o JSON e contar itens).
# Não faz scraping de páginas: só busca feeds RSS e a API oficial do YouTube.
set -u

TIMEOUT=20
ONLY_ACTIVE=0

usage() {
  cat <<'EOF'
check-sources.sh — verifica as fontes do Vasco News na máquina de quem roda.

Uso:
  bash scripts/check-sources.sh [--help] [--timeout N] [--only-active]

O que faz, fonte por fonte (lendo config/sources.config.json):
  - RSS: faz GET no feed_url (seguindo redirects) e verifica HTTP 200 +
    conteúdo RSS/Atom válido (contém <rss, <feed, <item ou <entry) e conta
    os <item>/<entry>.
  - YouTube: se YOUTUBE_API_KEY estiver definida, resolve o channel_id
    via YouTube Data API v3 (channels.list forHandle). Sem a chave, a
    fonte é marcada como "skipped — sem YOUTUBE_API_KEY" e não é erro.

Saída: uma linha por fonte (OK / FALHA / INATIVA / SKIP) e um resumo final.
Código de saída: 0 se todas as fontes ATIVAS passaram; 1 caso contrário
(fontes inativas nunca derrubam a saída — elas só são listadas).

Pré-requisitos: curl e python3 (para ler o JSON e contar itens).
Não faz scraping de páginas: só busca feeds RSS e a API oficial do YouTube.
EOF
  echo "Opções:"
  echo "  --timeout N     timeout em segundos por requisição (padrão: 20)"
  echo "  --only-active   verifica só as fontes com active=true"
  echo "  --help          mostra esta ajuda"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --timeout) TIMEOUT="$2"; shift 2 ;;
    --only-active) ONLY_ACTIVE=1; shift ;;
    *) echo "Opção desconhecida: $1" >&2; usage >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$ROOT/config/sources.config.json"

command -v curl >/dev/null 2>&1 || { echo "ERRO: curl não encontrado." >&2; exit 2; }
command -v python3 >/dev/null 2>&1 || { echo "ERRO: python3 não encontrado." >&2; exit 2; }
[ -f "$CONFIG" ] || { echo "ERRO: não achei $CONFIG" >&2; exit 2; }

TMPDIR_WORK="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

# Lista as fontes como linhas TSV: slug | name | type | feed_url | active | handle
python3 - "$CONFIG" <<'PY' > "$TMPDIR_WORK/sources.tsv"
import json, sys
doc = json.load(open(sys.argv[1]))
for s in doc.get("sources", []):
    print("\t".join([
        s.get("slug", ""), s.get("name", ""), s.get("type", ""),
        s.get("feed_url", ""), "true" if s.get("active") else "false",
        s.get("channel_handle", ""),
    ]))
PY

ok=0; fail=0; skipped=0; inactive=0
echo "Vasco News — check-sources ($(date '+%Y-%m-%d %H:%M:%S %Z'))"
echo "Config: $CONFIG | timeout: ${TIMEOUT}s | YOUTUBE_API_KEY: ${YOUTUBE_API_KEY:+definida}"
[ -z "${YOUTUBE_API_KEY:-}" ] && echo "(sem YOUTUBE_API_KEY — fontes YouTube serão apenas marcadas como SKIP)"
echo

while IFS="$(printf '\t')" read -r slug name type feed_url active handle; do
  [ -z "$slug" ] && continue
  if [ "$active" != "true" ]; then
    inactive=$((inactive + 1))
    [ "$ONLY_ACTIVE" = "1" ] && continue
    printf '[INATIVA] %-22s %s\n' "$slug" "$name"
    continue
  fi

  if [ "$type" = "youtube" ]; then
    if [ -z "${YOUTUBE_API_KEY:-}" ]; then
      skipped=$((skipped + 1))
      printf '[SKIP]    %-22s %s (handle %s — sem YOUTUBE_API_KEY, channel_id não resolvido)\n' "$slug" "$name" "$handle"
      continue
    fi
    handle_clean="${handle#@}"
    body="$TMPDIR_WORK/yt.json"
    code=$(curl -s -o "$body" -w "%{http_code}" --max-time "$TIMEOUT" \
      "https://www.googleapis.com/youtube/v3/channels?part=id&forHandle=${handle_clean}&key=${YOUTUBE_API_KEY}")
    if [ "$code" = "200" ]; then
      cid=$(python3 -c "import json,sys; d=json.load(open('$body')); print(d['items'][0]['id'] if d.get('items') else '')" 2>/dev/null)
      if [ -n "$cid" ]; then
        ok=$((ok + 1))
        printf '[OK]      %-22s %s (handle %s -> channel_id %s)\n' "$slug" "$name" "$handle" "$cid"
      else
        fail=$((fail + 1))
        printf '[FALHA]   %-22s %s (handle %s — API 200 mas nenhum canal encontrado)\n' "$slug" "$name" "$handle"
      fi
    else
      fail=$((fail + 1))
      printf '[FALHA]   %-22s %s (handle %s — YouTube API HTTP %s)\n' "$slug" "$name" "$handle" "$code"
    fi
    continue
  fi

  # RSS
  body="$TMPDIR_WORK/feed.xml"
  code=$(curl -s -L -o "$body" -w "%{http_code}" --max-time "$TIMEOUT" \
    -A "VascoNews/0.1 (check-sources; agregador independente, sem vinculo oficial)" "$feed_url")
  if [ "$code" != "200" ]; then
    fail=$((fail + 1))
    printf '[FALHA]   %-22s %s (HTTP %s em %s)\n' "$slug" "$name" "$code" "$feed_url"
    continue
  fi
  if ! grep -q -i -E '<rss|<feed|<item|<entry' "$body"; then
    fail=$((fail + 1))
    printf '[FALHA]   %-22s %s (HTTP 200 mas conteúdo não é RSS/Atom)\n' "$slug" "$name"
    continue
  fi
  items=$(grep -o -i -E '<item[ >]|<entry[ >]' "$body" | wc -l | tr -d ' ')
  ok=$((ok + 1))
  printf '[OK]      %-22s %s (HTTP 200, %s itens)\n' "$slug" "$name" "$items"
done < "$TMPDIR_WORK/sources.tsv"

echo
echo "Resumo: $ok OK, $fail FALHA(S) em fontes ativas, $skipped SKIP (YouTube sem chave), $inactive inativa(s)."
if [ "$fail" -gt 0 ]; then
  echo "Resultado: FALHOU — ative/corrija as fontes com FALHA antes de rodar a ingestão."
  exit 1
fi
echo "Resultado: OK — todas as fontes ativas responderam com RSS/Atom válido."
exit 0
