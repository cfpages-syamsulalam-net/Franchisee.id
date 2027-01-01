"""Every call of the scheduled job names itself: the site's edge refuses the library's default client name."""

import http.server
import threading
import unittest
import urllib.request

import brand_proof_verifier as verifier


class _Echo(http.server.BaseHTTPRequestHandler):
    seen: list[str] = []

    def do_GET(self) -> None:  # noqa: N802
        _Echo.seen.append(self.headers.get("User-Agent", ""))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args: object) -> None:
        pass


class ClientName(unittest.TestCase):
    def test_exchange_sends_its_own_name(self) -> None:
        server = http.server.HTTPServer(("127.0.0.1", 0), _Echo)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}/")
            body, _ = verifier._exchange(request, 30, 64)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(body, b"ok")
        self.assertEqual(_Echo.seen, [verifier.WORKER_USER_AGENT])


if __name__ == "__main__":
    unittest.main()
