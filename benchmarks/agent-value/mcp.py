"""Run from the repo root after building packages/spana. Compare actual stdio reply sizes."""
import http.server
import json
import subprocess
import threading
import time
import os
import statistics
import tempfile
from pathlib import Path


class Screen(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write("".join(
            f'<button data-testid="item-{i}" onclick="this.innerText=\'Saved\'">Save {i}</button>'
            for i in range(60)
        ).encode())

    def log_message(self, *args):
        pass


def measure(url, compact):
    cli = Path("packages/spana/dist/cli.js").resolve()
    command = ["node", str(cli), "mcp"] + (["--compact"] if compact else [])
    with tempfile.TemporaryDirectory() as cwd, subprocess.Popen(command, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        def request(name=None, **args):
            payload = dict(jsonrpc="2.0", id=1, method="tools/list")
            if name:
                payload.update(method="tools/call", params=dict(name=name, arguments=args))
            proc.stdin.write(json.dumps(payload).encode() + b"\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            result = json.loads(line)["result"]
            assert not result.get("isError"), result
            return len(line), result

        try:
            schema, _ = request()
            first, screen = request("spana_step" if compact else "spana_session_start",
                                    platform="web", baseUrl=url)
            assert "item-59" in str(screen), screen
            unchanged, same = request("spana_step" if compact else "spana_observe")
            if compact:
                assert json.loads(same["content"][0]["text"]) == dict(kind="delta", base=1, revision=2)
            changed, screen = request("spana_step" if compact else "spana_batch",
                                      steps=[dict(action="tap", selector=dict(testID="item-0"))])
            assert "Saved" in str(screen), screen
            samples = []
            for i in range(55):
                start = time.perf_counter_ns()
                request("spana_step" if compact else "spana_observe")
                if i >= 5:
                    samples.append((time.perf_counter_ns() - start) / 1e6)
            print("compact" if compact else "default", "median ms", round(statistics.median(samples), 3),
                  "p95 ms", round(sorted(samples)[47], 3), "load", os.getloadavg()[0])
            if compact:
                request("spana_step", stop=True)
            else:
                request("spana_session_stop")
            return dict(schema=schema, first=first, unchanged=unchanged, changed=changed)
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


with http.server.HTTPServer(("127.0.0.1", 0), Screen) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/"
    normal, compact = (measure(url, mode) for mode in (False, True))
    for mode in (True, False, False, True, True, False):
        measure(url, mode)
    print("default", normal, "compact", compact)
    for key in ("schema", "unchanged", "changed"):
        assert compact[key] < normal[key] / 2
