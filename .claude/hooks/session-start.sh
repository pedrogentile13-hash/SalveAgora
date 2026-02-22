#!/bin/bash
set -euo pipefail

# Only run in remote (web) environments
if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-/home/user/SalveAgora}"

cd "$PROJECT_DIR"

echo "==> Instalando dependências npm..."
npm install

echo "==> Verificando yt-dlp..."
if ! command -v yt-dlp &>/dev/null; then
  echo "==> Instalando yt-dlp..."
  pip3 install yt-dlp --quiet
fi

echo "==> Iniciando servidor SalveAgora na porta 3000..."
# Kill any previous instance
pkill -f "node.*server.js" 2>/dev/null || true

# Start server in background, log to file
nohup node "$PROJECT_DIR/server.js" > /tmp/salveagora.log 2>&1 &

# Wait until it's ready
echo "==> Aguardando servidor..."
for i in $(seq 1 15); do
  if curl -s http://localhost:3000/ > /dev/null 2>&1; then
    echo "==> Servidor rodando em http://localhost:3000"
    break
  fi
  sleep 1
done
