# Build from the repo root so the bot gets config/treasury.json (the profit split and desk deposits):
#   docker build -f bot/Dockerfile .
# Railway builds this through railway.json at the repo root; mount a volume at /data there (Railway doesn't allow
# a VOLUME line in the Dockerfile, so docker-compose.yml declares its own).
FROM python:3.11-slim
WORKDIR /app/bot
COPY bot/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY bot/equinox_bot ./equinox_bot
COPY config/treasury.json /app/config/treasury.json
# The Elysium edition's public addresses and route shares (the pipeline's ledger lands beside the state file).
COPY config/elysium.json /app/config/elysium.json
# Paper until EQX_MODE=live is set. State, journal and status live under /data/<mode>/ on the volume, so flipping
# to live starts a fresh live ledger; the STOP file is shared.
ENV EQX_CHAIN=elysium EQX_MODE=paper EQX_STATE_PATH=/data/{mode}/state.json EQX_STOP_PATH=/data/STOP PORT=8080
EXPOSE 8080
CMD ["python", "-m", "equinox_bot", "run"]
