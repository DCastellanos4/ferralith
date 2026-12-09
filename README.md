<p align="center">
  <img src="assets/ferralith-badge.png" alt="Ferralith" height="48">
</p>

<p align="center"><em>What it does, it writes down.</em></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-20.x+-green.svg" alt="Node.js"></a>
  <a href="https://ubuntu.com/"><img src="https://img.shields.io/badge/Platform-Linux%20ARM64%20%7C%20Ubuntu-orange.svg" alt="Platform"></a>
  <a href="tests/run_all.js"><img src="https://img.shields.io/badge/Tests-1%2C728%20automated-brightgreen.svg" alt="Tests"></a>
</p>

**Ferralith** is a self-hosted personal AI assistant running 24/7 on an Oracle Cloud VPS under PM2. One WhatsApp chat is the control surface for one person's digital operations: messaging, reminders, a personal knowledge base, live transport data, media downloads and administration of a real Linux server.

It is built as a production system, not a demo: hexagonal architecture, multi-provider LLM tool calling, hybrid RAG over a personal knowledge graph, MCP servers, full observability, and a gated CI/CD pipeline backed by a 1,700+ automated test suite.

**Documentation:** architecture, engineering decisions, the full feature matrix, security standards and known limitations live on the [project documentation site](https://dcastellanos4.github.io/ferralith/).

---

## Architecture

Hexagonal (ports & adapters): the agent core never touches a transport or a vendor SDK directly. Inbound adapters normalize every message into one interface; outbound ports reach memory, LLMs and external services through swappable adapters.

```mermaid
flowchart LR
    subgraph Inbound["Inbound adapters"]
        WA["WhatsApp (Baileys multi-device)"]
        API["REST API + GitHub webhook"]
    end

    subgraph Core["Agent core (transport-agnostic)"]
        Agent["ferralithAgent: think/act/observe loop<br/>5 rounds + tool-discovery round"]
        Router["Intent classifier + model router<br/>(provider fallback, resumes failed round)"]
        RAG["Hybrid RAG: knowledge graph +<br/>embeddings + reranker"]
    end

    subgraph Outbound["Outbound ports & adapters"]
        LLM["LLM providers:<br/>Groq / OpenAI / Ollama"]
        DB["SQLite repositories +<br/>Redis / BullMQ queue"]
        Ext["Google Calendar, Renfe/EMT,<br/>GitHub, media, voice"]
        MCP["MCP servers:<br/>booking, devops, finance, lifestyle, media"]
    end

    WA --> Agent
    API --> Agent
    Agent --> Router
    Agent --> RAG
    Router --> LLM
    RAG --> DB
    Agent --> Ext
    Agent --> MCP
```

---

## What it does

- **Multi-provider LLM tool calling:** Groq, OpenAI-compatible APIs and local Ollama models behind one port. A model router falls back on quota or transient failure and resumes from the failed round without re-running executed tools.
- **Hybrid RAG over a personal knowledge graph:** relational SQLite tables (entities and relations, indexed per tenant), embedding search (bge-m3) and a reranker, combined for retrieval over memories, people and facts.
- **MCP servers:** five domain micro-servers (booking, devops, finance, lifestyle, media) expose tools over the Model Context Protocol.
- **Multi-tenant isolation:** per-tenant SQLite data, RBAC roles, per-user token quotas and rate limits; new-user access is closed by default.
- **Live data tools:** real-time Madrid bus arrivals (EMT API), Renfe train times (GTFS-RT live feed + scheduled GTFS), Google Calendar with two-way sync.
- **Voice and vision:** TTS voice-note replies; a local vision model launched on demand to read receipts, stopped afterwards.
- **Ops & durability:** background watchdogs (Docker, disk, SSL, network, fail2ban), optional Redis / BullMQ durable intake queue behind an atomic SQLite outbox, nightly AES-256-GCM encrypted backups, OpenTelemetry traces, Prometheus metrics and Grafana dashboards.

---

## CI/CD

GitHub Actions runs the test suite on every PR. On merge to `main`, the pipeline takes an encrypted snapshot of production data, deploys to the Oracle Cloud VPS and verifies a health check before accepting the release.

---

## Quickstart

### 1. Requirements
- Node.js v20.x or higher (declared in `engines`)
- Linux host (developed for Ubuntu 22.04 LTS AArch64; service paths assume a Debian-like layout)
- `ffmpeg` and `yt-dlp` installed and present in system PATH
- Playwright Chromium browser: `npm run setup:browser` (required once per server; `npm ci`/`npm install` does not download browser binaries)

### 2. Installation
```bash
git clone https://github.com/DCastellanos4/ferralith.git
cd ferralith
npm install
npm run setup:browser
```

### 3. Configuration
Copy the configuration template:
```bash
cp .env.example .env
```

Configure required variables in `.env`:
```ini
# Authorized controller phone number (with country code, no +)
AUTHORIZED_USER_PHONE=34XXXXXXXXX

# Dedicated bot phone number
BOT_PHONE=34XXXXXXXXX

# LLM Provider: groq, openai, or ollama
LLM_PROVIDER=groq
OPENAI_API_KEY=gsk_your_api_key_here
OPENAI_BASE_URL=https://api.groq.com/openai/v1
OPENAI_MODEL=llama-3.3-70b-versatile

# REST API Port
PORT=3000

# Secret for the GitHub webhook endpoint
GITHUB_WEBHOOK_SECRET=your_secure_webhook_secret_here

# Encryption Master Key for Automated Backups
BACKUP_PASSPHRASE=your_ultra_secure_backup_passphrase_here
```

### 4. Running the Test Suite
Execute the unified master test runner:
```bash
node tests/run_all.js
```

### 5. WhatsApp Pairing & Service Startup
Pair WhatsApp via terminal code or QR:
```bash
./vincular-whatsapp.sh
```

Start services under PM2:
```bash
pm2 start ecosystem.config.cjs
pm2 save
```

---

## License

MIT License. See [LICENSE](LICENSE) for details.
