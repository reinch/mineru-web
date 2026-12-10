# MinerU Web — thin FastAPI proxy + static UI.
# Deliberately small: no GPU, no models. All the heavy parsing happens in the
# sibling "mineru" service; this container just serves the UI and reverse-
# proxies /v1/* to it (MinerU ships without CORS, so the browser must be
# same-origin).
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080

WORKDIR /app

# Install deps first so the Python layer is cached across code changes.
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The app itself.
COPY serve.py .
COPY static/ static/

EXPOSE 8080

# Default assumes MinerU runs as a sibling compose service named "mineru" on
# port 8004 (where MinerU's /v1 API listens). Point MINERU_API_BASE anywhere
# else to use an external MinerU.
ENV MINERU_API_BASE=http://mineru:8004

CMD ["python", "serve.py"]
