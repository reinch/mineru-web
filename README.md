# MinerU Web

A small, portable web front-end for the **official MinerU v1 API**. Upload a
document (PDF, images, Office, EPUB, HTML, OFD, CSV, text), pick one or more
output formats (Markdown, Middle JSON, Structured Content, ZIP — plus
API-key-gated HTML/LaTeX/DOCX), watch a live progress timer, and download the
converted file(s) straight to your computer.

**No build step.** It's a vanilla-JS single-page app served by one small
FastAPI server that also **reverse-proxies** `/v1/*` to your MinerU instance —
which is required because the official `mineru-api` ships **without CORS**, so
the browser must stay same-origin.

```
browser ──► serve.py :8080 ──┬──► static/   (this UI)
                             └──► MINERU_API_BASE  (your mineru-api)
```

## Why the proxy server?

You could point a static HTML file straight at MinerU and it would *look* like
it works — until the browser blocks every `/v1/*` request as cross-origin,
because `mineru-api` only installs GZip + auth middleware, **not** `CORSMiddleware`.
`serve.py` solves that by serving the UI and proxying the API through the same
origin, so it can sit on any laptop/workstation and reach MinerU wherever it
actually runs (e.g. a GPU box).

## What you get

- **Multi-file / batch** upload — drop several files; one job, one progress view.
- **Format picker** — choose any combination of `zip`, `markdown`,
  `middle_json`, `structured_content` (and `html`/`latex`/`docx` when the
  server has an API key).
- **Honest progress** — live elapsed timer, `queued → running → done` stepper,
  per-file status, `N/M files` counter. (MinerU reports file-level progress only;
  there is no page-level percent, so we don't fake one.)
- **Direct download** — each produced format becomes a one-click download.
  Markdown also gets an in-page preview.
- **Server self-describe** — on load it reads `/v1/health` and `/v1/tiers` and
  shows the version, available output formats/sources, and the tier list
  (tagging GPU-backed tiers), so the UI adapts to whatever MinerU build you
  point it at.
- **Cancel** running jobs.
- **Page range** + **OCR mode** + **tier** controls, passed straight through.

## Deploy (on any machine that can reach MinerU)

```bash
cd mineru-web
pip install -r requirements.txt        # fastapi, uvicorn, httpx
python serve.py
```

Then open **http://localhost:8080**.

`serve.py` reads three env vars:

| Var                 | Default                   | Meaning                                  |
|---------------------|---------------------------|------------------------------------------|
| `MINERU_API_BASE`   | `http://127.0.0.1:8000`   | Where your `mineru-api` listens.         |
| `MINERU_API_KEY`    | *(unset)*                 | If set, sent as `Authorization: Bearer`. |
| `PORT`              | `8080`                    | Port the UI + proxy listen on.           |

Examples:

```bash
# MinerU on the same machine
MINERU_API_BASE=http://127.0.0.1:8000 python serve.py

# MinerU on a remote GPU box
MINERU_API_BASE=http://10.0.0.5:8000 python serve.py

# Authenticated remote MinerU
MINERU_API_BASE=http://gpu:8000 MINERU_API_KEY=sk-... python serve.py
```

## Deploy with Docker

### Frontend only — MinerU already running (recommended)

```bash
cd mineru-web
cp .env.example .env          # Windows PowerShell:  copy .env.example .env
# edit .env → MINERU_API_BASE=<where your MinerU v1 API listens>
docker compose up mineru-web --build -d
```

Then open **http://localhost:8080**.

Where to point `MINERU_API_BASE`:

| Your setup | Value |
|---|---|
| Same host, separate MinerU compose (Docker Desktop) | `http://host.docker.internal:<mineru host port>` e.g. `:18080` |
| Remote GPU box | `http://<ip>:<port>` |

The `mineru` service in `docker-compose.yml` is hidden behind the
`with-mineru` profile, so this path never pulls or starts it — no GPU, no
`depends_on`, no local image needed.

### Full stack — no MinerU yet (GPU machine)

```bash
docker compose --profile with-mineru up --build -d
```

Starts the official `mineru:4` v1 API server alongside the frontend; no `.env`
needed (the frontend defaults to `http://mineru:8004` over the compose
network). Model loading takes a few minutes — the UI waits ~60 s, then just
refresh the page once.

### Run `mineru-api` (if you don't have it yet)

```bash
pip install "mineru[core]"          # or your pinned version
mineru-api \
  --host 0.0.0.0 --port 8000 \
  --concurrency 4 --retention-hours 72
```

GPU memory note: running MinerU is the *target machine's* problem. This repo is
only the thin front-end + proxy, so it uses essentially no VRAM.

## Files

| Path                | What |
|---------------------|------|
| `serve.py`          | FastAPI static server + same-origin `/v1/*` reverse proxy. |
| `static/index.html` | The UI markup. |
| `static/style.css`  | The styling. |
| `static/app.js`     | Upload → job → poll → download logic. |
| `requirements.txt`  | `fastapi`, `uvicorn`, `httpx`. |

## How it maps to the MinerU v1 API

1. **Upload** (3-step, resumable): `POST /v1/uploads` → `PUT /v1/uploads/{id}/content` → `POST /v1/uploads/{id}/complete` → `file_id`.
2. **Create job**: `POST /v1/parse/jobs` with `files: [{ source: { type: "file_id", file_id }, page_range }]`, `output_formats[]`, `tier`, `ocr_mode` → `{ job_id, status }`.
3. **Poll**: `GET /v1/parse/jobs/{job_id}` → `status`, `progress{completed,failed,total}`, `started_at`/`finished_at`, per-file status + `duration_ms`.
4. **Download**: `GET /v1/files/{file_id}/content` → the converted bytes.
5. **Cancel**: `DELETE /v1/parse/jobs/{job_id}`.
