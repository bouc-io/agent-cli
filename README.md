# agent-cli

A terminal-based interactive client for the bouc.io AI assistant platform. Converse with the AI
agent, observe real-time tool execution, and start fresh sessions, all from the command line.

Inspired by [Gemini CLI](https://github.com/google-gemini/gemini-cli), `agent-cli` is a thin client over `agent-api-server`, inheriting its full two-phase Planner→Executor loop, memory integration, and server-side tools without duplicating any backend logic.

---

## Features

- **Interactive REPL**: persistent terminal prompt with conversation history
- **Real-time streaming**: plan steps, tool calls, and responses rendered progressively via SSE
- **Markdown rendering**: assistant responses formatted with ANSI colours and styles
- **Auto-session management**: a fresh session is created automatically on startup; type `/new` to start over
- **Server-side tools**: every tool the server offers is available immediately (`/tools` lists them)
- **Non-interactive mode**: pipe prompts in scripts with `--prompt`
- **Slash commands**: `/tools`, `/status`, `/cancel`, `/new`, and more
- **Secure auth**: OAuth2 PKCE browser login; tokens stored in `~/.config/agent-cli/tokens.json`
  (mode 0600)

---

## Architecture

`agent-cli` is a **thin client** to `agent-api-server`. All LLM reasoning, tool orchestration, and memory management run on the server.

```
agent-cli  (local terminal)
     │
     │  REST + SSE  (HTTPS)
     ▼
agent-api-server
     ├── LLM provider  (Planner + Executor loop)
     ├── memory-api-server  (pgvector retrieval)
     └── memory-distiller   (post-run memory classification)
```

**Per-message flow:**

```
User input
    │
    ▼  send message (REST)
agent-api-server  →  run accepted
    │
    ▼  subscribe to the run (SSE)
plan.created  →  tool.call  →  tool.result  →  run.completed
    │                │               │               │
    ▼                ▼               ▼               ▼
Plan block      Spinner         Result row      Final answer
```

**Sessions:** Each time the CLI starts (or you type `/new`), a fresh assignment is created automatically on the server. You never need to manage assignments manually: the CLI handles this transparently.

For the full design rationale (agent-api-server vs Ollama, Phase 2 local tools, client-intercept protocol), see [DESIGN.md](./DESIGN.md).

---

## Tech Stack

- [Node.js](https://nodejs.org/) 22.12+ / [TypeScript](https://www.typescriptlang.org/)
- [Ink](https://github.com/vadimdemedes/ink): React for terminal interfaces
- [eventsource](https://www.npmjs.com/package/eventsource): SSE client
- [commander](https://github.com/tj/commander.js): CLI argument parsing
- [marked-terminal](https://github.com/mikaelbr/marked-terminal): Markdown to ANSI

---

## Prerequisites

- Node.js 22.12 or later
- A running `agent-api-server` instance (local or remote)
- A Keycloak (or compatible) OAuth2 server for authentication

---

## Installation

### From source

Clone the `agent-cli` repository, then:

```bash
cd agent-cli
npm install
npm run build
npm link          # makes `agent-cli` available globally
```

---

## Setup

Copy the example environment file and fill in your server and Keycloak URLs (or export the same
variables in your shell):

```bash
cp .env.example .env
```

Then authenticate:

```bash
agent-cli         # launches REPL
/login            # opens Keycloak login in your browser
```

After a successful login, your tokens are stored in `~/.config/agent-cli/tokens.json` (mode 0600)
and reused on subsequent runs. Re-run `/login` to refresh expired credentials.

---

## Usage

### Interactive mode

```bash
agent-cli
```

```
  Logged in as: martin

> Search for the latest Node.js LTS release

  Plan
  ─────────────────────────────────────────
  1. Search the web for Node.js LTS release
  2. Summarise the results

  ⚙ web_search { "query": "Node.js latest LTS release 2026" }
  ✓ web_search → 5 results

  Node.js 22 (Jod) is the current LTS release, active until April 2027...

>
```

### Non-interactive mode

```bash
# Single prompt, output to stdout
agent-cli --prompt "What is 15% of 847?"

# Pipe output to a file
agent-cli --prompt "List GCP regions" --no-interactive > regions.txt
```

---

## Slash Commands

| Command | Description |
|---|---|
| `/login` | Authenticate via browser (OAuth2 PKCE) |
| `/logout` | Remove stored credentials |
| `/help` | Show all available commands |
| `/clear` | Clear the terminal |
| `/history [n]` | Show last _n_ messages in the current session (default: 20) |
| `/new` | Discard the current session and start a fresh one |
| `/tools` | List client-side tools and the server's enabled tools |
| `/status` | Show server health |
| `/debug-token` | Decode the current JWT and diagnose auth issues |
| `/cancel` | Cancel the currently running agent run |
| `/exit` (or `/quit`) | Quit the CLI |

---

## Environment Variables

Environment variables override values in `~/.config/agent-cli/config.json`. The full, commented
list lives in [`.env.example`](./.env.example).

---

## Configuration File

`~/.config/agent-cli/config.json`

```json
{
  "server": {
    "url": "https://agent.pik8s.internal",
    "allowSelfSignedCerts": true
  },
  "api": {
    "url": "https://api.pik8s.internal"
  },
  "auth": {
    "loginUrl": "https://sso.pik8s.internal/realms/users/protocol/openid-connect/auth",
    "tokenUrl": "https://sso.pik8s.internal/realms/users/protocol/openid-connect/token",
    "clientId": "agent-cli",
    "callbackPort": 8899
  },
  "ui": {
    "streamingEnabled": true,
    "showPlanSteps": true,
    "markdownRendering": true
  }
}
```

`server.url` is the OAuth redirect host (it serves the web UI) and `api.url` the REST and SSE
backend. All fields are optional: the CLI falls back to built-in defaults and then applies any
environment variable overrides.

---

## Project Structure

- `src/api/`: REST and SSE client for `agent-api-server`
- `src/config/`: config file loading, OAuth PKCE login and token storage
- `src/ui/`: Ink components and hooks that render the conversation
- `src/commands/`: slash command handlers

---

## Development

```bash
# Install dependencies
npm install

# Development mode (live TypeScript execution)
npm run dev

# Production build
npm run build

# Run compiled build
npm start

# Format
npm run format
```

---

## Deployment

`agent-cli` is distributed as an npm package. It runs entirely on the developer's local machine:
no Docker or Kubernetes deployment required.

To publish a new version:

```bash
npm run build
npm version patch   # or minor / major
npm publish --access public
```

Publishing is manual. The GitLab pipeline (`.gitlab-ci.yml`) runs lint and unit tests only.

---

## Quality Gates

```bash
npm run lint          # ESLint (flat config)
npm run lint:fix      # auto-fix what is mechanically fixable
npm run format:check  # prettier, check only
npm run format        # prettier, write
npm run build         # tsc
npm test              # vitest, unit tests only
npm run test:ci       # vitest + coverage, writes junit.xml and coverage/
```

CI runs `lint` and `unit-test` from the shared `bouc-io/ci-templates` project.

- **Lint allows zero warnings.** Every ESLint rule is an error, and `max_warnings` in
  `.gitlab-ci.yml` is `"0"` as a second guard, so any finding fails the build. Fix the
  code; never silence a rule repo-wide or add `eslint-disable` to get green.
- **Formatting is enforced.** `format:check` gates, using prettier defaults with no config
  file.
- **`no-console` is deliberately off.** This is a terminal app, so stdout is the product
  rather than a logging shortcut.

Two things to know before you ever run a bulk reformat here:

- **Prettier needs two passes.** It breaks some method chains across lines on the first
  pass and collapses them back on the second, so a single
  `npm run format` can leave `format:check` failing.
- **Prettier can wrap a statement out from under an `eslint-disable-next-line`.** That is
  why the suppressions in this repo use block `/* eslint-disable rule */ ... /* eslint-enable rule */`
  pairs, which survive re-wrapping. Keep them that way.

## Related Services

| Service | Description |
|---|---|
| [agent-api-server](../../agent/agent-api-server) | Backend agent server (required) |
| [monochrome-agent-ui](../../agent/monochrome-agent-ui) | Web UI equivalent of this CLI |
| [memory-api-server](../../memory/memory-api-server) | Memory retrieval service |
| [memory-distiller](../../memory/memory-distiller) | Post-run memory classification |

## License

[Elastic License 2.0](./LICENSE) — source-available; not OSI open source.
