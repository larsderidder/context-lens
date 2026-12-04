"""Serve synthetic Gemini responses without opening an upstream connection."""

import json

from mitmproxy import http


def request(flow: http.HTTPFlow) -> None:
    """Answer every intercepted request locally, including unrelated startup calls."""
    if flow.request.path.split("?", 1)[0].endswith(":streamGenerateContent"):
        body = {
            "candidates": [
                {
                    "content": {"role": "model", "parts": [{"text": "AGY_OFFLINE_OK"}]},
                    "finishReason": "STOP",
                }
            ],
            "usageMetadata": {"promptTokenCount": 50, "candidatesTokenCount": 5, "totalTokenCount": 55},
        }
        flow.response = http.Response.make(
            200,
            f"data: {json.dumps(body)}\n\n".encode(),
            {"content-type": "text/event-stream"},
        )
    elif flow.request.method == "GET" and flow.request.path.split("?", 1)[0] == "/v1beta/models":
        body = {
            "models": [
                {
                    "name": "models/gemini-4-neon",
                    "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                }
            ]
        }
        flow.response = http.Response.make(200, json.dumps(body).encode(), {"content-type": "application/json"})
    else:
        flow.response = http.Response.make(403, b"Offline test: no upstream access")
