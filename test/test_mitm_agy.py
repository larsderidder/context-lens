"""Offline Antigravity inference matching and lossless capture regressions."""

import contextlib
import copy
import io
import json
import sys
import unittest
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

if TYPE_CHECKING:
    from mitmproxy import http

    import mitm_addon
else:
    with patch.dict(
        sys.modules,
        {"mitmproxy": SimpleNamespace(http=SimpleNamespace(HTTPFlow=object), ctx=SimpleNamespace())},
    ):
        import mitm_addon


REQUEST = {
    "project": "offline-project",
    "model": "gemini-2.5-pro",
    "requestId": "offline-request",
    "request": {
        "systemInstruction": {"parts": [{"text": "You are a coding assistant."}]},
        "contents": [
            {"role": "user", "parts": [{"text": "Read the example file."}]},
            {"role": "model", "parts": [{"functionCall": {"name": "read_file", "args": {"path": "example.ts"}}}]},
            {"role": "user", "parts": [{"functionResponse": {"name": "read_file", "response": {"text": "hello"}}}]},
        ],
        "tools": [{"functionDeclarations": [{"name": "read_file", "parameters": {"type": "OBJECT"}}]}],
    },
}
RESPONSE = {
    "response": {
        "modelVersion": "gemini-2.5-pro",
        "candidates": [
            {"content": {"role": "model", "parts": [{"text": "The file says hello."}]}, "finishReason": "STOP"}
        ],
        "usageMetadata": {
            "promptTokenCount": 100,
            "cachedContentTokenCount": 60,
            "candidatesTokenCount": 12,
            "thoughtsTokenCount": 5,
            "totalTokenCount": 117,
        },
    },
    "traceId": "offline-trace",
}


def make_flow(host: str, path: str) -> SimpleNamespace:
    """Build a JSON exchange with no mitmproxy or account dependency."""
    request_text = json.dumps(REQUEST)
    response_text = json.dumps(RESPONSE)
    return SimpleNamespace(
        request=SimpleNamespace(
            method="POST",
            pretty_host=host,
            path=path,
            pretty_url=f"https://{host}{path}",
            headers={"content-type": "application/json", "user-agent": "antigravity/1.5.23 linux/amd64"},
            raw_content=request_text.encode(),
            get_text=lambda: request_text,
            timestamp_start=1,
        ),
        response=SimpleNamespace(
            status_code=200,
            headers={"content-type": "application/json"},
            raw_content=response_text.encode(),
            get_text=lambda: response_text,
            timestamp_end=2,
        ),
    )


class AntigravityCaptureTests(unittest.TestCase):
    """Capture inference only, preserving payloads for the existing Gemini parser."""

    def setUp(self) -> None:
        """Keep matching independent of the invoking shell's tool identity."""
        self.enterContext(patch.object(mitm_addon, "CONTEXT_LENS_SOURCE", None))
        self.enterContext(patch.object(mitm_addon, "CONTEXT_LENS_SESSION_ID", "offline-session"))

    def test_cloudcode_inference(self) -> None:
        """Both legacy inference actions retain the Gemini fallback source."""
        for action in ("generateContent", "streamGenerateContent"):
            with self.subTest(action=action):
                flow = make_flow("cloudcode-pa.googleapis.com", f"/v1internal:{action}?alt=sse")
                self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), ("gemini", "gemini"))

    def test_ai_code_inference(self) -> None:
        """Consumer, enterprise, regional and mTLS hosts use Gemini JSON envelopes."""
        hosts = (
            "aicode.googleapis.com",
            "businessaicode.googleapis.com",
            "businessaicode.us.rep.googleapis.com",
            "businessaicode.eu.rep.googleapis.com",
            "businessaicode.mtls.googleapis.com",
        )
        for host in hosts:
            for resource in (
                "",
                "/models/gemini-2.5-pro",
                "/experiences/default",
                "/projects/offline/locations/us/publishers/google/models/gemini-2.5-pro",
            ):
                for action in ("generateContent", "streamGenerateContent"):
                    with self.subTest(host=host, resource=resource, action=action):
                        flow = make_flow(host, f"/v1main{resource}:{action}?alt=sse")
                        self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), ("gemini", None))

    def test_vertex_inference(self) -> None:
        """Vertex only captures publisher model inference, including regional endpoints."""
        hosts = (
            "aiplatform.googleapis.com",
            "aiplatform.us.rep.googleapis.com",
            "aiplatform.eu.rep.googleapis.com",
            "aiplatform.mtls.googleapis.com",
            "us-central1-aiplatform.googleapis.com",
            "europe-west4-aiplatform.googleapis.com",
        )
        for host in hosts:
            for version in ("v1", "v1beta1"):
                for action in ("generateContent", "streamGenerateContent"):
                    with self.subTest(host=host, version=version, action=action):
                        path = (
                            f"/{version}/projects/offline/locations/us/publishers/google/models/gemini-2.5-pro:{action}"
                        )
                        flow = make_flow(host, path)
                        self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), ("gemini", None))

    def test_direct_and_gateway_model_inference(self) -> None:
        """Direct Gemini and AI Code model paths do not require a body model."""
        for host in ("generativelanguage.googleapis.com", "aicode.googleapis.com", "businessaicode.googleapis.com"):
            for version in ("v1", "v1beta", "v1beta1", "v1alpha"):
                for action in ("generateContent", "streamGenerateContent"):
                    with self.subTest(host=host, version=version, action=action):
                        flow = make_flow(host, f"/{version}/models/gemini-2.5-pro:{action}")
                        self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), ("gemini", None))

    def test_agy_custom_gateway(self) -> None:
        """Explicit agy launches capture standard Gemini inference on custom hosts."""
        for prefix in ("", "/gemini", "/gateway/gemini"):
            path = f"{prefix}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
            flow = make_flow("gateway.example.com", path)
            self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), (None, None))
            with self.subTest(prefix=prefix), patch.object(mitm_addon, "CONTEXT_LENS_SOURCE", "agy"):
                self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), ("gemini", "agy"))
                flow.request.path = f"{prefix}/v1beta/models/gemini-2.5-pro:countTokens"
                self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), (None, None))
                flow.request.path = f"/telemetry?target={path}"
                self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), (None, None))

    def test_non_inference_is_ignored(self) -> None:
        """OAuth, control, token counting, remote commands and telemetry are not turns."""
        cases = (
            ("oauth2.googleapis.com", "/token"),
            ("accounts.google.com", "/o/oauth2/auth"),
            ("cloudcode-pa.googleapis.com", "/v1internal:loadCodeAssist"),
            ("cloudcode-pa.googleapis.com", "/v1internal:onboardUser"),
            ("cloudcode-pa.googleapis.com", "/v1internal:countTokens"),
            ("cloudcode-pa.googleapis.com", "/v1internal:fetchAvailableModels"),
            ("cloudcode-pa.googleapis.com", "/v1internal:retrieveUserQuota"),
            ("cloudcode-pa.googleapis.com", "/v1internal:recordCodeAssistMetrics"),
            ("aicode.googleapis.com", "/v1main:fetchQuotaStatus"),
            ("aicode.googleapis.com", "/v1main/agents/offline:readFile"),
            ("businessaicode.googleapis.com", "/v1main:logTelemetry"),
            ("businessaicode.googleapis.com", "/v1main/models/gemini-2.5-pro:countTokens"),
            ("generativelanguage.googleapis.com", "/v1beta/models"),
            ("generativelanguage.googleapis.com", "/v1beta/models/gemini-2.5-pro:countTokens"),
            ("aiplatform.googleapis.com", "/v1/projects/offline/locations/us/publishers/google/models"),
            ("aiplatform.googleapis.com", "/v1:generateContent"),
            ("storage.googleapis.com", "/v1internal:generateContent"),
            ("discoveryengine.googleapis.com", "/v1main:generateContent"),
            ("example.com", "/v1main/models/gemini-2.5-pro:generateContent"),
            ("example.com", "/telemetry?target=/v1/chat/completions"),
            ("aiplatform.googleapis.com", "/v1/projects/p/locations/us/publishers/google/models/m:countTokens"),
        )
        for host, path in cases:
            with self.subTest(host=host, path=path):
                flow = make_flow(host, path)
                with patch.object(mitm_addon, "_post_capture") as post_capture:
                    mitm_addon.response(cast("http.HTTPFlow", flow))
                post_capture.assert_not_called()
                self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), (None, None))

    def test_host_matching_is_exact(self) -> None:
        """A service name inside an unrelated hostname must not enable capture."""
        for host, path in (
            ("cloudcode-pa.googleapis.com", "/v1internal:generateContent"),
            ("aicode.googleapis.com", "/v1main/models/gemini-2.5-pro:generateContent"),
            ("businessaicode.us.rep.googleapis.com", "/v1main/experiences/default:streamGenerateContent"),
            ("generativelanguage.googleapis.com", "/v1beta/models/gemini-2.5-pro:generateContent"),
            (
                "us-central1-aiplatform.googleapis.com",
                "/v1/projects/p/locations/us/publishers/google/models/m:generateContent",
            ),
        ):
            for lookalike in (f"{host}.example.com", f"evil-{host}", f"prefix.{host}"):
                with self.subTest(host=lookalike):
                    flow = make_flow(lookalike, path)
                    self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), (None, None))

    def test_path_matching_ignores_queries_and_requires_complete_action(self) -> None:
        """An inference URL in a query or a longer action is not an inference path."""
        for host, prefix in (
            ("cloudcode-pa.googleapis.com", "/v1internal"),
            ("aicode.googleapis.com", "/v1main/models/gemini-2.5-pro"),
            ("generativelanguage.googleapis.com", "/v1beta/models/gemini-2.5-pro"),
        ):
            for path in (
                f"/telemetry?target={prefix}:generateContent",
                f"{prefix}:countTokens?target={prefix}:streamGenerateContent",
                f"{prefix}:generateContentExtra",
                f"{prefix}:generateContent/telemetry",
                f"/unrelated{prefix}:generateContent",
            ):
                with self.subTest(host=host, path=path):
                    flow = make_flow(host, path)
                    self.assertEqual(mitm_addon.match_request(cast("http.HTTPFlow", flow)), (None, None))

    def test_capture_preserves_payload_and_explicit_source(self) -> None:
        """The callback observes the completed exchange without rewriting it."""
        flow = make_flow("businessaicode.eu.rep.googleapis.com", "/v1main/models/gemini-2.5-pro:generateContent")
        flow.request.headers["authorization"] = "Bearer offline-placeholder"
        flow.request.headers["x-goog-api-key"] = "offline-placeholder"
        original = copy.deepcopy(vars(flow.request)), copy.deepcopy(vars(flow.response))
        with (
            patch.object(mitm_addon, "CONTEXT_LENS_SOURCE", "agy"),
            patch.object(mitm_addon, "_post_capture") as post_capture,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            mitm_addon.response(cast("http.HTTPFlow", flow))
        post_capture.assert_called_once()
        capture = json.loads(post_capture.call_args.args[0])
        self.assertEqual(capture["provider"], "gemini")
        self.assertEqual(capture["apiFormat"], "gemini")
        self.assertEqual(capture["source"], "agy")
        self.assertEqual(capture["sessionId"], "offline-session")
        self.assertNotIn("authorization", capture["requestHeaders"])
        self.assertNotIn("x-goog-api-key", capture["requestHeaders"])
        self.assertEqual(capture["requestBody"], REQUEST)
        self.assertEqual(capture["responseBody"], json.dumps(RESPONSE))
        self.assertEqual(capture["requestBytes"], len(flow.request.raw_content))
        self.assertEqual(capture["responseBytes"], len(flow.response.raw_content))
        self.assertEqual(original, (vars(flow.request), vars(flow.response)))

    def test_streaming_capture_leaves_source_for_user_agent_detection(self) -> None:
        """SSE wrappers and the Antigravity user agent reach ingestion unchanged."""
        flow = make_flow("aicode.googleapis.com", "/v1main/experiences/default:streamGenerateContent?alt=sse")
        sse = f"data: {json.dumps(RESPONSE)}\n\n"
        flow.response.headers["content-type"] = "text/event-stream"
        flow.response.raw_content = sse.encode()
        flow.response.get_text = lambda: sse
        with patch.object(mitm_addon, "_post_capture") as post_capture, contextlib.redirect_stdout(io.StringIO()):
            mitm_addon.response(cast("http.HTTPFlow", flow))
        capture = json.loads(post_capture.call_args.args[0])
        self.assertIsNone(capture["source"])
        self.assertEqual(capture["apiFormat"], "gemini")
        self.assertEqual(capture["requestHeaders"]["user-agent"], "antigravity/1.5.23 linux/amd64")
        self.assertTrue(capture["responseIsStreaming"])
        self.assertEqual(capture["responseBody"], sse)

    def test_non_post_is_ignored(self) -> None:
        """Inference-shaped GETs are not captured as turns."""
        flow = make_flow("cloudcode-pa.googleapis.com", "/v1internal:generateContent")
        flow.request.method = "GET"
        with patch.object(mitm_addon, "_post_capture") as post_capture:
            mitm_addon.response(cast("http.HTTPFlow", flow))
        post_capture.assert_not_called()


if __name__ == "__main__":
    unittest.main()
