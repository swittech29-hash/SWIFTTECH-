# SWIFTTECH — GitHub Bot Hosting

A self-hosted MVP panel for deploying Node.js bot repositories from GitHub.

## Features
- Email/password registration and login
- GitHub OAuth connection
- Deploy public GitHub repositories (private repositories after OAuth is configured)
- Build and run each bot in its own Docker container
- Per-user deployment cap, memory/CPU/PID limits, logs, restart, stop and delete
- Dark responsive dashboard

## Important security and production notes
This platform executes code from GitHub repositories. Run it on a dedicated VPS, never on your personal computer or a shared production host. Docker socket access is effectively root-equivalent. The panel must be treated as a privileged control plane.
- Use a dedicated Linux VPS and keep Docker, Node.js and the OS patched.
- Put the panel behind HTTPS (Caddy or Nginx); do not expose port 3000 directly to the public internet.
- Use a strong unique `JWT_SECRET` and a 64-character hex `ENCRYPTION_KEY`.
- Restrict SSH and firewall access. Do not expose the Docker API.
- Add a reverse proxy and domain routing before offering public bot URLs to customers.
- This MVP binds deployed bot ports to the host and displays `PUBLIC_HOST:port`. Add firewall rules / proxy routing before public use.
- Add billing, email verification, password reset, audit logs, backups and abuse monitoring before commercial launch.
- Containers are not a perfect security boundary for hostile workloads. For a public multi-tenant service, use stronger isolation (dedicated VMs, gVisor/Kata, or a managed sandbox) and an external job worker.

## Requirements
- Linux VPS with Docker Engine and Docker Compose plugin
- Node.js 20+
- Git installed
- A domain with HTTPS recommended

## Setup
```bash
cp .env.example .env
```
Edit `.env` and set:
- `APP_URL` to the public HTTPS URL, e.g. `https://panel.example.com`
- `JWT_SECRET` to a long random value
- `ENCRYPTION_KEY` to exactly 64 hexadecimal characters
- `ADMIN_EMAIL` to your admin email
- GitHub OAuth client credentials

Create a GitHub OAuth App:
1. GitHub → Settings → Developer settings → OAuth Apps → New OAuth App
2. Homepage URL: your `APP_URL`
3. Authorization callback URL: `${APP_URL}/auth/github/callback`
4. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in `.env`

Run:
```bash
npm install
npm start
```
Open `APP_URL`. The first account matching `ADMIN_EMAIL` is marked admin.

## Deploying
Sign up, connect GitHub, then paste a repository URL such as:
`https://github.com/owner/repository`

The repository must contain a Dockerfile or a Node.js `package.json` with a start script. If no Dockerfile exists, SWIFTTECH generates a minimal Node.js Dockerfile. Do not deploy repositories you do not trust.

## Docker deployment
The panel invokes the local Docker CLI. The panel process must have permission to use Docker. This is highly privileged. The included Compose file mounts the Docker socket and deployment directory.

## Current MVP limitations
- GitHub OAuth connection is required for private repositories; public repositories can be deployed without it.
- One exposed host port per deployment; configure firewall and reverse proxy yourself.
- No billing, custom domains, automatic TLS per bot, team accounts, quotas beyond count/resource limits, or email workflows yet.
- Deployments and account data are stored in local SQLite. Back up `data/`.

## Render Node.js version
The project pins Node.js 22 using `engines.node` and `.node-version` to avoid the Node.js 26 native-addon compilation error from `better-sqlite3`.
