#!/usr/bin/env bash
# Quick bootstrap script for AWS Lightsail (Ubuntu 24.04 LTS, 1 GB RAM / 40 GB SSD / 2 TB transfer).
# Usage:
#   DOMAIN=desk.yourdomain.com PUBLIC_IP=1.2.3.4 sudo bash deploy/setup-lightsail.sh
set -euo pipefail

DOMAIN="${DOMAIN:-}"
PUBLIC_IP="${PUBLIC_IP:-}"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"

if [[ -z "$DOMAIN" || -z "$PUBLIC_IP" ]]; then
  echo "Usage: DOMAIN=desk.yourdomain.com PUBLIC_IP=YOUR_STATIC_IP sudo bash deploy/setup-lightsail.sh"
  exit 1
fi

TURN_SECRET="$(openssl rand -hex 32)"

echo "1/5 Installing Node.js 20, Caddy, and coturn..."
apt-get update -y
apt-get install -y curl gnupg coturn caddy
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

echo "2/5 Installing app dependencies..."
cd "$APP_DIR"
npm install --omit=dev --omit=optional

echo "3/5 Configuring coturn..."
sed -e "s|REPLACE_WITH_OPENSSL_RAND_HEX_32|${TURN_SECRET}|g" \
    -e "s|desk.yourdomain.com|${DOMAIN}|g" \
    -e "s|REPLACE_WITH_PUBLIC_STATIC_IP|${PUBLIC_IP}|g" \
    "$APP_DIR/deploy/turnserver.conf.example" > /etc/turnserver.conf
sed -i 's/^#*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn || true
systemctl enable --now coturn
systemctl restart coturn

echo "4/5 Configuring systemd service for Remote Desk server..."
cat >/etc/systemd/system/synergyshare.service <<EOF
[Unit]
Description=Remote Desk (SynergyShare) Signaling Server
After=network.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
Environment=PORT=8080
Environment=TURN_URL=turn:${DOMAIN}:3478
Environment=TURN_SECRET=${TURN_SECRET}
ExecStart=/usr/bin/node ${APP_DIR}/server/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now synergyshare

echo "5/5 Configuring Caddy (HTTPS + wss://)..."
sed "s|desk.yourdomain.com|${DOMAIN}|g" "$APP_DIR/deploy/Caddyfile" > /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy

echo ""
echo "============================================"
echo " Remote Desk Server is LIVE!"
echo " Viewer URL : https://${DOMAIN}"
echo " Host flag  : npm run host -- --server wss://${DOMAIN}/ws --alias my-pc"
echo " TURN URL   : turn:${DOMAIN}:3478"
echo "============================================"
