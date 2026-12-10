#!/usr/bin/env python3
"""MinerU Web — portable frontend server.

Serves the static single-page app and reverse-proxies every /v1/* request to a
running MinerU API server (the official `mineru-api` / `mineru-kit api-server`).

Why a proxy? The official MinerU API ships WITHOUT CORS headers, so a browser
served from a different origin/port would be blocked. By serving the frontend
and proxying the API from the SAME origin, it works everywhere:

  * same machine  -> MINERU_API_BASE=http://127.0.0.1:8000   (default)
  * remote mineru -> MINERU_API_BASE=http://gpu-server:8000

Run:
    pip install fastapi uvicorn httpx
    python serve.py            # reads PORT / MINERU_API_BASE / MINERU_API_KEY env
    # or
    PORT=8080 MINERU_API_BASE=http://127.0.0.1:8000 python serve.py

Then open  http://<this-host>:8080
"""
from __future__ import annotations

import logging
import os
from pathlib import Path

import httpx
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s :: %(message)s")
log = logging.getLogger("mineru-web")

MINERU_API_BASE = os.environ.get("MINERU_API_BASE", "http://127.0.0.1:8000").rstrip("/")
MINERU_API_KEY = os.environ.get("MINERU_API_KEY", "").strip()
PORT = int(os.environ.get("PORT", "8080"))
STATIC_DIR = Path(__file__).resolve().parent / "static"

app = FastAPI(title="MinerU Web", docs_url=None, redoc_url=None)

# CORS is permissive on the FRONTEND server (it is same-origin for the browser).
# This only matters if someone serves the static files from another origin.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "Content-Length", "X-Process-Time"],
)

# One long-lived client; the reverse proxy holds streamed responses open, so the
# client must outlive any single request.
_client: httpx.AsyncClient | None = None


def get_client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(timeout=None, follow_redirects=True)
    return _client


_HOP_BY_HOP = {"host", "content-length", "transfer-encoding", "connection", "accept-encoding"}


def _proxy_headers(items) -> dict[str, str]:
    """Forward request headers, dropping hop-by-hop ones; inject the API key only
    if the caller didn't already provide an Authorization header.
    `items` is an iterable of (name, value) tuples (e.g. request.headers.items())."""
    items = list(items or [])
    h = {k: v for k, v in items if k.lower() not in _HOP_BY_HOP}
    has_auth = any(k.lower() == "authorization" for k, _ in items)
    if not has_auth and MINERU_API_KEY:
        h["Authorization"] = f"Bearer {MINERU_API_KEY}"
    return h


@app.get("/api/config")
async def config() -> JSONResponse:
    """Non-secret info the frontend needs. Never expose the API key."""
    return JSONResponse({
        "mineru_api_base": MINERU_API_BASE,
        "server_api_key_configured": bool(MINERU_API_KEY),
    })


@app.get("/api/health")
async def health():
    """Front-end convenience: reach the MinerU server's /v1/health through us."""
    client = get_client()
    try:
        r = await client.get(f"{MINERU_API_BASE}/v1/health", headers=_proxy_headers(None))
        return JSONResponse(r.json(), status_code=r.status_code)
    except httpx.HTTPError as exc:  # noqa: BLE001
        return JSONResponse(
            {"error": "cannot reach MinerU API", "detail": str(exc), "target": MINERU_API_BASE},
            status_code=502,
        )


@app.api_route(
    "/v1/{path:path}",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"],
)
async def v1_proxy(path: str, request: Request):
    """Streaming reverse proxy for the whole /v1 API (incl. large file downloads)."""
    target = f"{MINERU_API_BASE}/v1/{path}"
    query = request.url.query
    if query:
        target = f"{target}?{query}"
    body = await request.body()

    client = get_client()
    req = client.build_request(
        request.method, target, headers=_proxy_headers(request.headers.items()), content=body,
    )
    resp = await client.send(req, stream=True)

    # Hop-by-hop + encoded-length headers must not leak into the response.
    out_headers = {
        k: v for k, v in resp.headers.items()
        if k.lower() not in {"transfer-encoding", "content-encoding", "content-length", "connection"}
    }

    async def gen():
        try:
            async for chunk in resp.aiter_bytes():
                yield chunk
        finally:
            await resp.aclose()

    return StreamingResponse(gen(), status_code=resp.status_code, headers=out_headers)


# Static SPA (mount last so /v1 and /api win).
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")


if __name__ == "__main__":
    import uvicorn
    log.info("MinerU API  -> %s", MINERU_API_BASE)
    log.info("Web UI      -> http://0.0.0.0:%d", PORT)
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="info")
