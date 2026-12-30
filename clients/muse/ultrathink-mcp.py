#!/usr/bin/env python3
"""Call Ove's Ultrathink planning MCP server on his Dedicated Server (Texas)
over the Tailscale SSH helper.

The server (systemd unit ultrathink-web, Bun, services/ultrathink/server.ts in
/opt/ultrathink/current) listens only on loopback (127.0.0.1:8795) on the
estate server. Every call rides ~/workspace/vps-ssh/texas-ssh.sh (the single
switch point for the estate target) and runs curl on the server itself,
presenting the server's connector key in the x-connector-key header.

The key (ULTRATHINK_CONNECTOR_KEY in /etc/ultrathink/ultrathink.env, mode 0600
root on the server) is read on the server inside the remote command and never
leaves the server: it is not stored on this machine, not passed on this
machine's command line, and not printed. This replaces the public OAuth route
(ultrathink.swcstudio.space), whose consent card errored for the user; the
trust boundary here is the same Tailscale SSH access the substrate connector
already uses. Repointed from the VPS 2026-12-23 under Ove's flip directive
(round 2): the Texas deployment was stood up the same day (release
81afbfd7, ultrathink-web active + cert-renew timer enabled there).

All ten tools are the planning loop itself (uplift/plan/answer/result/graph/
sessions/status/command) against the user's own planner; there are no system,
file or spend tools in this server, so the full tool list is allowlisted.
"""

import argparse
import json
from pathlib import Path
import subprocess
import sys

SSH = str(Path.home() / "workspace/vps-ssh/texas-ssh.sh")
URL = "https://127.0.0.1:8795/mcp"
ENV_FILE = "/etc/ultrathink/ultrathink.env"
# Since the 2026-12-07 redeploy the server requires mutual TLS. The client
# identity it authorizes for /mcp is "edge" (ops/app identities answer
# forbidden_identity). Cert, key and CA all stay on the VPS and are read by
# the remote curl there - same trust pattern as the connector key below.
TLS_FLAGS = (
    "--cacert /etc/ultrathink/tls/ca.pem"
    " --cert /etc/ultrathink/tls/edge/cert.pem"
    " --key /etc/ultrathink/tls/edge/key.pem"
)

TOOLS = {
    "ultrathink_uplift", "ultrathink_plan", "ultrathink_pending",
    "ultrathink_show", "ultrathink_answer", "ultrathink_status",
    "ultrathink_result", "ultrathink_graph", "ultrathink_sessions",
    "ultrathink_command",
}


def rpc(method, params):
    payload = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    )
    # On the estate server the SSH user is `administrator`, not root:
    # the env file (0600 root) and the edge key (0400 root) are read via
    # passwordless sudo -n, the same adaptation the substrate helper
    # uses for its token. Key material still never leaves the server.
    remote = (
        'KEY=$(sudo -n grep "^ULTRATHINK_CONNECTOR_KEY=" ' + ENV_FILE
        + ' | cut -d= -f2-); sudo -n curl -s -m 90 ' + TLS_FLAGS
        + ' -X POST ' + URL
        + " -H 'Content-Type: application/json'"
        + " -H 'Accept: application/json, text/event-stream'"
        + ' -H "x-connector-key: $KEY" -d @-'
    )
    proc = subprocess.run(
        [SSH, remote], input=payload, capture_output=True, text=True, timeout=150
    )
    if proc.returncode != 0:
        raise SystemExit(f"ssh/curl failed: {proc.stderr.strip()[:300]}")
    # SSE framing: a "data:" line may carry one optional space; a plain
    # JSON body (no framing) parses the same way. A result seen anywhere
    # in the stream wins; an error frame is reported only when no
    # result arrived (a stray/keepalive error must not abort a call
    # that already produced its result - review F-13).
    result = None
    error = None
    for line in proc.stdout.splitlines():
        if line.startswith("data:"):
            text = line[5:]
            if text.startswith(" "):
                text = text[1:]
        else:
            text = line
        try:
            msg = json.loads(text)
        except (ValueError, TypeError):
            continue
        if not isinstance(msg, dict):
            continue
        if "result" in msg:
            result = msg["result"]
        elif "error" in msg and error is None:
            error = msg["error"]
    if result is not None:
        return result
    if error is not None:
        raise SystemExit(f"MCP error: {json.dumps(error)[:500]}")
    raise SystemExit(f"no MCP result in response: {proc.stdout[:300]}")


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list-tools")
    call = sub.add_parser("call-tool")
    call.add_argument("--name", required=True)
    call.add_argument("--arguments-file")
    call.add_argument("--arguments")
    args = parser.parse_args()

    if args.cmd == "list-tools":
        result = rpc("tools/list", {})
        names = [t["name"] for t in result.get("tools", [])]
        print(json.dumps({"count": len(names), "tools": names}, indent=2))
        return
    if args.name not in TOOLS:
        raise SystemExit(f"tool {args.name} is not served by this connector")
    arguments = {}
    if args.arguments_file:
        arguments = json.loads(Path(args.arguments_file).read_text())
    elif args.arguments:
        arguments = json.loads(args.arguments)
    result = rpc("tools/call", {"name": args.name, "arguments": arguments})
    print(json.dumps(result, indent=2)[:60000])
    if result.get("isError"):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
