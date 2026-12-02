FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY equinox_bot ./equinox_bot
ENV EQX_STATE_PATH=/data/state.json EQX_STOP_PATH=/data/STOP
CMD ["python", "-m", "equinox_bot", "run"]
