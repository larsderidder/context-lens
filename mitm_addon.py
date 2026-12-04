"""
mitmproxy addon for Context Lens.

Captures LLM API requests passing through mitmproxy and forwards them
to Context Lens's ingest API for visualization.

This addon is used for Codex (subscription mode) and other tools that
connect directly to their APIs over HTTPS and cannot be redirected to
a custom base URL. The CLI starts mitmproxy automatically when needed.

Manual usage:
    context-lens background start
    mitmdump -p 8888 -s mitm_addon.py
    https_proxy=http://localhost:8888 SSL_CERT_FILE=~/.mitmproxy/mitmproxy-ca-cert.pem codex "prompt"

View at http://localhost:4041

Environment variables:
  CONTEXT_LENS_INGEST_URL  - ingest endpoint (default: "http://localhost:4041/api/ingest")
  CONTEXT_LENS_SESSION_ID  - explicit session ID override for grouping (default: "")
                             when unset, falls back to headers is available, ie X-Claude-Code-Session-Id
"""

import json
import os
import re
import time
import urllib.request
from mitmproxy import ctx, http

# WebSocket state: keyed by flow id, stores pending request bodies
# so we can pair response.create (client) with response.completed (server).
_ws_pending: dict[str, dict] = {}

INGEST_URL = os.environ.get("CONTEXT_LENS_INGEST_URL", "http://localhost:4041/api/ingest")
CONTEXT_LENS_SESSION_ID = os.environ.get("CONTEXT_LENS_SESSION_ID", "").strip()

# When set, all captures are attributed to this tool regardless of which
# API endpoint they hit. Set by the CLI when launching a specific tool.
CONTEXT_LENS_SOURCE = os.environ.get("CONTEXT_LENS_SOURCE", "").strip() or None


class _NoIngestRedirect(urllib.request.HTTPRedirectHandler):
    """Keep captures at the explicitly configured ingestion endpoint."""

    def redirect_request(
        self, req: urllib.request.Request, fp: object, code: int, msg: str, headers: object, newurl: str
    ) -> None:
        """Reject redirects rather than disclose captures to another destination."""
        return None


_INGEST_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoIngestRedirect())


def running() -> None:
    """Publish the bound forward-proxy address after mitmproxy starts its listeners."""
    ready_path = os.environ.get("CONTEXT_LENS_MITM_READY_FILE")
    if not ready_path:
        return

    proxyserver = ctx.master.addons.get("proxyserver")
    addresses = {
        (address[0], address[1])
        for server in proxyserver.servers
        if server.mode.type_name in ("regular", "upstream")
        for address in server.listen_addrs
        if address[0] == "127.0.0.1" and 0 < address[1] <= 65535
    }
    if len(addresses) != 1:
        raise RuntimeError("Expected one loopback forward-proxy listener")

    host, port = addresses.pop()
    payload = {"version": 1, "pid": os.getpid(), "host": host, "port": port}
    temporary_path = ready_path + ".tmp"
    # The CLI owns a private directory. Rename only after the whole record is written.
    fd = os.open(temporary_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as ready_file:
        json.dump(payload, ready_file)
    os.replace(temporary_path, ready_path)


def _post_capture(payload: bytes) -> None:
    """Deliver captures directly, independent of inherited provider proxy settings."""
    req = urllib.request.Request(INGEST_URL, data=payload, headers={"Content-Type": "application/json"})
    with _INGEST_OPENER.open(req, timeout=5):
        pass


# Patterns to capture: (host_substring, path_substring) -> (provider, source)
# More specific patterns must come before generic ones.
CAPTURE_PATTERNS = [
    # Codex subscription (specific tool identity, keep as-is)
    ("chatgpt.com", "/backend-api/codex/responses", "chatgpt", "codex"),
    # z.ai API — OpenAI-compatible chat completions
    ("api.z.ai", "/api/coding/paas/v4/chat/completions", "openai", "zai"),
    ("api.z.ai", "/api/paas/v4/chat/completions", "openai", "zai"),
    # Cline OAuth (routes through api.cline.bot, not directly to Anthropic)
    # Uses Anthropic message format with OpenRouter-style model IDs.
    ("api.cline.bot", "/v1/messages", "anthropic", "cline"),
    # GitHub Copilot chat completions (OpenAI-compatible format)
    ("api.individual.githubcopilot.com", "/chat/completions", "openai", "copilot"),
    ("api.githubcopilot.com", "/chat/completions", "openai", "copilot"),
    ("api.individual.githubcopilot.com", "/responses", "openai", "copilot"),
    ("api.githubcopilot.com", "/responses", "openai", "copilot"),
    # OpenAI API — source left as None so detectSource can identify the tool
    # from headers/system prompts (opencode, aider, etc.)
    ("api.openai.com", "/v1/responses", "openai", None),
    ("api.openai.com", "/v1/chat/completions", "openai", None),
    # Anthropic API — same: leave source unset for tool detection
    ("api.anthropic.com", "/v1/messages", "anthropic", None),
    # PPQ.ai OpenAI-compatible chat completions
    ("api.ppq.ai", "/chat/completions", "openai", "ppq"),
]

# Catch-all path patterns: match any host with these path substrings.
# Used for OpenAI-compatible providers (OpenCode Zen, OpenRouter, etc.)
CATCHALL_PATH_PATTERNS = [
    ("/v1/chat/completions", "openai"),
    ("/v1/messages", "anthropic"),
    ("/v1/responses", "openai"),
]


# AI Code's REST gateways expose Gemini payloads, not their control-plane RPCs.
GEMINI_CODE_ASSIST_HOSTS = {
    "cloudcode-pa.googleapis.com",
    "aicode.googleapis.com",
    "businessaicode.googleapis.com",
    "businessaicode.us.rep.googleapis.com",
    "businessaicode.eu.rep.googleapis.com",
    "businessaicode.mtls.googleapis.com",
}
VERTEX_HOSTS = {
    "aiplatform.googleapis.com",
    "aiplatform.us.rep.googleapis.com",
    "aiplatform.eu.rep.googleapis.com",
    "aiplatform.mtls.googleapis.com",
}
VERTEX_REGIONAL_HOST = re.compile(r"[a-z]+-[a-z]+[0-9]+-aiplatform\.googleapis\.com")
GEMINI_MODEL_PATH = re.compile(r"/v1(?:beta1?|alpha|main)?/models/[^/:]+:(?:generateContent|streamGenerateContent)")
AGY_GATEWAY_MODEL_PATH = re.compile(r"(?:/[^/?#]+)*" + GEMINI_MODEL_PATH.pattern)
VERTEX_MODEL_PATH = re.compile(
    r"/v1(?:main|beta1?)?/projects/[^/:]+/locations/[^/:]+/publishers/[^/:]+/models/[^/:]+"
    r":(?:generateContent|streamGenerateContent)"
)
GEMINI_CODE_ASSIST_PATH = re.compile(
    r"/v1(?:internal|main|beta1?|alpha)?(?:/(?:models|experiences)/[^/:]+)?"
    r":(?:generateContent|streamGenerateContent)"
)


def match_request(flow: http.HTTPFlow) -> tuple[str | None, str | None]:
    """Check inference paths and service hosts without matching query parameters."""
    host = flow.request.pretty_host.lower()
    path = flow.request.path.partition("?")[0]
    if host in GEMINI_CODE_ASSIST_HOSTS:
        if GEMINI_CODE_ASSIST_PATH.fullmatch(path) or VERTEX_MODEL_PATH.fullmatch(path):
            # Keep the legacy Code Assist fallback while allowing header detection.
            if host == "cloudcode-pa.googleapis.com":
                return "gemini", CONTEXT_LENS_SOURCE or "gemini"
            return "gemini", CONTEXT_LENS_SOURCE
        return None, None
    if host == "generativelanguage.googleapis.com":
        if GEMINI_MODEL_PATH.fullmatch(path):
            return "gemini", CONTEXT_LENS_SOURCE
        return None, None
    if host in VERTEX_HOSTS or VERTEX_REGIONAL_HOST.fullmatch(host):
        if VERTEX_MODEL_PATH.fullmatch(path):
            return "gemini", CONTEXT_LENS_SOURCE
        return None, None
    # agy can use a custom Gemini API endpoint. Observe it without rerouting it.
    if CONTEXT_LENS_SOURCE == "agy" and AGY_GATEWAY_MODEL_PATH.fullmatch(path):
        return "gemini", CONTEXT_LENS_SOURCE
    for host_pat, path_pat, provider, source in CAPTURE_PATTERNS:
        if host_pat in host and path_pat in path:
            # CLI-provided tool name overrides per-pattern source so all
            # traffic in this mitmproxy session is attributed to the same tool.
            return provider, CONTEXT_LENS_SOURCE or source
    # Fall back to catch-all path matching for OpenAI-compatible providers
    for path_pat, provider in CATCHALL_PATH_PATTERNS:
        if path_pat in path:
            source = CONTEXT_LENS_SOURCE or (host.split(".")[0] if "." in host else host)
            return provider, source
    return None, None


def _detect_api_format(path: str) -> str:
    """Detect API format from the request path."""
    path = path.partition("?")[0]
    if (
        GEMINI_MODEL_PATH.fullmatch(path)
        or AGY_GATEWAY_MODEL_PATH.fullmatch(path)
        or VERTEX_MODEL_PATH.fullmatch(path)
        or GEMINI_CODE_ASSIST_PATH.fullmatch(path)
    ):
        return "gemini"
    if "/backend-api/" in path:
        return "responses"
    if "/responses" in path:
        return "responses"
    if "/chat/completions" in path:
        return "chat-completions"
    if "/v1/messages" in path:
        return "anthropic-messages"
    return "unknown"


def _resolve_session_id(flow: http.HTTPFlow):
    """Resolve grouping session ID with env override precedence."""
    if CONTEXT_LENS_SESSION_ID:
        return CONTEXT_LENS_SESSION_ID

    return (flow.request.headers.get("X-Claude-Code-Session-Id") or "").strip() or None


def _parse_sse_response(text: str) -> str:
    """Parse SSE event stream, extracting data lines as raw text.

    Returns the raw SSE text for the capture. The analysis server
    handles SSE parsing during ingestion.
    """
    return text


def _is_codex_ws(flow: http.HTTPFlow) -> bool:
    """Check if this WebSocket connection is a Codex responses stream."""
    return "chatgpt.com" in flow.request.pretty_host and "/backend-api/codex/responses" in flow.request.path


def websocket_message(flow: http.HTTPFlow):
    """Capture Codex WebSocket messages (response.create / response.completed).

    Codex v0.118+ switched from HTTP POST+SSE to a persistent WebSocket.
    The client sends `response.create` with the full request body, and the
    server streams back deltas then sends `response.completed` with the full
    response object including usage.  We pair these two and synthesize a
    capture that looks like a normal HTTP POST / JSON response so the
    analysis server can process it with the existing responses parser.
    """
    if not _is_codex_ws(flow):
        return
    assert flow.websocket is not None
    msg = flow.websocket.messages[-1]
    try:
        data = json.loads(msg.text or msg.content)
    except (json.JSONDecodeError, TypeError):
        return

    msg_type = data.get("type", "")
    fid = flow.id

    if msg.from_client and msg_type == "response.create":
        # Store the request body for pairing with the completed response.
        _ws_pending[fid] = data
        return

    if not msg.from_client and msg_type == "response.completed":
        request_data = _ws_pending.pop(fid, None)
        if not request_data:
            return

        response_obj = data.get("response", {})
        source = CONTEXT_LENS_SOURCE or "codex"

        # Build a synthetic capture matching the HTTP ingest format.
        capture = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "method": "POST",
            "path": flow.request.path,
            "source": source,
            "provider": "chatgpt",
            "apiFormat": "responses",
            "targetUrl": flow.request.pretty_url,
            "requestHeaders": {},
            "requestBody": request_data,
            "requestBytes": len(json.dumps(request_data)),
            "responseStatus": 200,
            "responseHeaders": {"content-type": "application/json"},
            "responseBody": json.dumps(response_obj),
            "responseIsStreaming": False,
            "responseBytes": len(json.dumps(response_obj)),
            "sessionId": _resolve_session_id(flow),
            "timings": {
                "send_ms": 0,
                "wait_ms": 0,
                "receive_ms": 0,
                "total_ms": 0,
            },
        }

        payload = json.dumps(capture).encode()
        try:
            _post_capture(payload)
            model = request_data.get("model", "unknown")
            print(f"[context-lens] Captured WS {source}/codex request (model={model})")
        except Exception as e:
            print(f"[context-lens] Failed to ingest WS capture: {e}")


def response(flow: http.HTTPFlow):
    """Called when an HTTP response is received (non-WebSocket)."""
    if flow.request.method != "POST":
        return

    provider, source = match_request(flow)
    if not provider:
        return

    # Parse request body (mitmproxy auto-decompresses zstd/gzip)
    try:
        request_text = flow.request.get_text()
        request_body = json.loads(request_text)
    except (json.JSONDecodeError, ValueError, Exception) as e:
        print(f"[context-lens] Could not parse request body: {e}")
        return

    # Get response body (may be JSON or SSE event stream)
    response_body = ""
    response_is_streaming = False
    try:
        response_text = flow.response.get_text()
        content_type = flow.response.headers.get("content-type", "")

        if "text/event-stream" in content_type or response_text.startswith("event:"):
            response_body = response_text
            response_is_streaming = True
        else:
            response_body = response_text
    except Exception as e:
        print(f"[context-lens] Could not read response body: {e}")
        response_body = ""

    # Build capture in the same format as proxy/capture.ts
    api_format = _detect_api_format(flow.request.path)

    # Select safe headers (no auth tokens)
    safe_request_headers = {}
    for k, v in flow.request.headers.items():
        lower = k.lower()
        if lower in (
            "content-type",
            "content-encoding",
            "accept",
            "user-agent",
            "anthropic-version",
            "openai-beta",
            "x-request-id",
        ):
            safe_request_headers[k] = v

    safe_response_headers = {}
    for k, v in flow.response.headers.items():
        lower = k.lower()
        if lower in (
            "content-type",
            "x-request-id",
            "x-ratelimit-limit-requests",
            "x-ratelimit-remaining-requests",
            "x-ratelimit-limit-tokens",
            "x-ratelimit-remaining-tokens",
            "openai-processing-ms",
            "anthropic-ratelimit-requests-limit",
            "anthropic-ratelimit-requests-remaining",
        ):
            safe_response_headers[k] = v

    capture = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
        "method": "POST",
        "path": flow.request.path,
        "source": source,
        "provider": provider,
        "apiFormat": api_format,
        "targetUrl": flow.request.pretty_url,
        "requestHeaders": safe_request_headers,
        "requestBody": request_body,
        "requestBytes": len(flow.request.raw_content),
        "responseStatus": flow.response.status_code,
        "responseHeaders": safe_response_headers,
        "responseBody": response_body,
        "responseIsStreaming": response_is_streaming,
        "responseBytes": len(flow.response.raw_content),
        "sessionId": _resolve_session_id(flow),
        "timings": {
            "send_ms": 0,
            "wait_ms": 0,
            "receive_ms": 0,
            "total_ms": (
                int((flow.response.timestamp_end - flow.request.timestamp_start) * 1000)
                if flow.response.timestamp_end and flow.request.timestamp_start
                else 0
            ),
        },
    }

    payload = json.dumps(capture).encode()

    try:
        _post_capture(payload)
        model = request_body.get("model", "unknown")
        print(f"[context-lens] Captured {source}/{provider} request (model={model})")
    except Exception as e:
        print(f"[context-lens] Failed to ingest: {e}")
