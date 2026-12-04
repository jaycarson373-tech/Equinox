# Build from the repo root so the bot gets config/treasury.json (the profit split and desk deposits):
#   docker build -f bot/Dockerfile .
FROM python:3.11-slim
WORKDIR /app/bot
COPY bot/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY bot/equinox_bot ./equinox_bot
COPY config/treasury.json /app/config/treasury.json
# State, journal, status and the STOP file live on a volume, so they survive restarts and redeploys.
ENV EQX_STATE_PATH=/data/state.json EQX_STOP_PATH=/data/STOP PORT=8080
VOLUME /data
EXPOSE 8080
CMD ["python", "-m", "equinox_bot", "run"]
