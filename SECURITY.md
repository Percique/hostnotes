# Security Policy

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately using [GitHub Private Vulnerability Reporting](https://github.com/Percique/hostnotes/security/advisories/new) on this repository. Include reproduction steps, affected component (server, web UI, MCP, Android, or Raycast), and any suggested mitigation.

## Security model

- Hostnotes is designed for a **single owner per server**.
- Notes are stored as plain Markdown files on the server filesystem (no end-to-end encryption).
- Always run Hostnotes behind HTTPS (such as Caddy, Nginx, or Tailscale Serve) with `TRUST_PROXY=1` and `SECURE_COOKIE=1` when accessed outside localhost.
- Keep `data/auth.json`, `data/tokens.json`, and bearer tokens confidential.
