"""One HTTP exchange of the brand proof worker, in a process its parent can stop at the deadline.

Reads one request from stdin and writes one reply to stdout. Nothing goes to arguments, the environment or a log.
  stdin:  4-byte big-endian length | JSON {url, method, headers, unredirected, end, cap} | request body
  stdout: 4-byte big-endian length | JSON {status, sha256} or {error} | reply body, at most cap + 1 bytes
Standard library only: started with -I -S by brand_proof_verifier.py.
"""

import json
import sys
import time
import urllib.error
import urllib.request


def _exchange(spec: dict, body: bytes) -> tuple[dict, bytes]:
    request = urllib.request.Request(spec["url"], data=body if spec["method"] == "POST" else None,
                                     method=spec["method"], headers=spec["headers"])
    # Sent to the named address only, never to where it redirects.
    for name, value in spec["unredirected"].items():
        request.add_unredirected_header(name, value)
    # `end` is the parent's absolute end of useful work (the monotonic clock is shared by processes of one machine).
    # A request that arrives after it is never opened.
    remaining = spec["end"] - time.monotonic()
    if remaining <= 0:
        return {"error": "timeout"}, b""
    try:
        with urllib.request.urlopen(request, timeout=remaining) as resp:
            chunks, total = [], 0
            while total <= spec["cap"]:
                chunk = resp.read(min(65536, spec["cap"] + 1 - total))
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
            return {"status": resp.status, "sha256": resp.headers.get("X-Proof-Sha256") or ""}, b"".join(chunks)
    except urllib.error.HTTPError as err:
        return {"status": err.code, "sha256": ""}, b""
    except TimeoutError:
        return {"error": "timeout"}, b""
    except urllib.error.URLError as err:
        return {"error": "timeout" if isinstance(err.reason, TimeoutError) else "network"}, b""
    except Exception:
        return {"error": "network"}, b""


def main() -> int:
    raw = sys.stdin.buffer.read()
    size = int.from_bytes(raw[:4], "big")
    head, data = _exchange(json.loads(raw[4:4 + size].decode("utf-8")), raw[4 + size:])
    encoded = json.dumps(head).encode("utf-8")
    sys.stdout.buffer.write(len(encoded).to_bytes(4, "big") + encoded + data)
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
