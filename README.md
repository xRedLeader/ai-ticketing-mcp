# AI Ticketing MCP

[![CI](https://github.com/xRedLeader/ai-ticketing-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xRedLeader/ai-ticketing-mcp/actions/workflows/ci.yml?query=branch%3Amain) · [Apache 2.0](LICENSE) · Node.js 24+

**Give your agents a ticket they can come back to.** AI Ticketing MCP is a headless issue tracker for agents and humans. A worker can claim a ticket, record what it learned, and end its session. The next agent can recover the requirements, decisions, and evidence through the Model Context Protocol (MCP).

[Try it locally](#quickstart) · [Run it for a team](#run-it-for-a-team) · [Tool reference](docs/mcp.md) · [Roadmap](END_GOAL_README.md)

![One chat saves “Resume from step two” on ticket DEMO-1. A fresh chat reads the same checkpoint.](docs/checkpoint-handoff.svg)

## Quickstart

You need Git, Node.js 24 or newer, and an MCP client that supports stdio. The local server uses SQLite and full-text search. It runs without Docker or a model API key.

```sh
git clone https://github.com/xRedLeader/ai-ticketing-mcp.git
cd ai-ticketing-mcp
npm ci
npm run build
```

For clients that use an `mcpServers` configuration, add this entry. Replace both example paths with absolute paths on your machine. On Windows, forward slashes work, for example `C:/src/ai-ticketing-mcp/dist/cli.js`.

```json
{
  "mcpServers": {
    "ai-ticketing": {
      "command": "node",
      "args": [
        "/absolute/path/to/ai-ticketing-mcp/dist/cli.js",
        "stdio",
        "--sqlite",
        "/absolute/path/to/ai-ticketing-mcp/.local/ticketing.sqlite",
        "--profile",
        "full"
      ]
    }
  }
}
```

Reconnect your client and ask it to call `project_list`. An empty list is expected on the first run. SQLite creates the database and a local administrator identity. The `full` profile lets that identity set up the demo. Use this configuration on a trusted workstation.

### Try a handoff in two chats

Ask your agent in the **first chat**.

> Create a project named First Run with key DEMO and self review. Add one ready ticket titled “Verify checkpoint recovery” with the acceptance criterion “A fresh session can read the saved checkpoint.” Claim it, save the checkpoint “Resume from step two”, and give me the ticket key.

Open a **fresh chat** with the same MCP configuration. Use the ticket key from the first chat.

> Read the current context for DEMO-1. What was the last checkpoint, and what still needs to be proven?

The second chat should recover **“Resume from step two”** and the original acceptance criterion. It can read both while the first worker still holds the claim. A claim gives one worker the right to submit changes and expires after ten minutes unless renewed.

## From claim to independent review

```mermaid
sequenceDiagram
    accTitle: Claim, submission, and independent review
    accDescr: The worker owns the claim and submits evidence. A separate verifier reads it and records a decision.
    participant W as Worker
    participant T as Ticketing MCP
    participant R as Independent verifier
    W->>T: Claim a ready ticket
    T-->>W: Criteria, blockers and claim token
    W->>T: Save checkpoint and remaining work
    W->>T: Submit an observation for each criterion
    R->>T: Read current criteria and submission
    T-->>R: Evidence and references to original receipts
    R->>T: Approve or request changes
```

- **Recover just enough context.** A claim includes a compact brief. When a required checkpoint or receipt exceeds the token budget, the response identifies the exact follow-up read. Heartbeats and change polling can run between model turns. [Context and retrieval](docs/mcp.md#context-and-retrieval) · [SDK example](examples/claim-maintenance.ts)
- **Split work without losing ownership.** Agents claim ready tickets atomically. They can checkpoint before a long-running check, or hand a claim to a named successor who acknowledges it with fresh credentials. [Durable wakes](docs/durable-wakes.md) · [Claim handoff](docs/claim-handoff.md)
- **Decide what counts as done.** Independent review is the default and requires a registered verifier. Projects can also choose self or human sign-off. A binding approval completes the ticket. A request for changes returns it to `ready`. Reviewers can inspect uploaded, hash-pinned receipts. GitHub checks are opt-in, and deep PR review remains a separate step. [Evidence review](docs/mcp.md#independent-review) · [Automatic reviewer setup](docs/shared-review-onboarding.md)

## Run it for a team

The shared deployment uses PostgreSQL with pgvector, OAuth through Keycloak, and Streamable HTTP. With Docker Compose installed, run these commands from the checkout:

```sh
node scripts/setup.mjs
docker compose --profile auth --profile local-ai up -d --build
docker compose ps
```

Setup generates passwords in a private `.env` on first use. The `local-ai` profile downloads the Ollama embedding model. Once the app is healthy, its local endpoint is `http://localhost:3000/mcp`. Register identities and grant project memberships before connecting clients. For a public deployment, use the HTTPS configuration. [Authentication and client setup](docs/authentication.md) · [Production HTTPS](docs/production-https.md)

Connect to `/mcp` for a compact worker catalog. To discover ticket creation on the same connection, call `profile_tool` with `{"name":"planner.tickets_create"}`. Project membership and OAuth scopes govern execution. To see a builder and verifier finish a demo ticket against your local PostgreSQL stack, run `npm run walkthrough`. [Capability profiles](docs/mcp.md#capability-profiles)

## Measure the overhead

In an offline benchmark with GitHub disabled, both configurations reached the right final decision on all four synthetic tickets, including missing and contradictory evidence. Compact packets plus an evidence check before review reduced **wire reference tokens per completed ticket by about 15%** in a run at `2999a03`.

| Across four tickets                        | Full packets | Compact packets + preflight |
| ------------------------------------------ | -----------: | --------------------------: |
| Correctly finalized tickets                |            4 |                           4 |
| Wire reference tokens per finalized ticket |       82,415 |                      70,334 |
| Simulated model requests                   |            6 |                           5 |

Reproduce it with `npm run benchmark:review:no-github`. The benchmark uses a simulated reviewer and makes zero provider calls. Reference counts vary slightly with generated IDs. Actual model usage and billing require a live client measurement. [Benchmark scenarios and methodology](docs/review-benchmark.md#independent-review-with-github-disabled)

## Go further

| I want to…                                                                | Start here                                                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Turn an idea into a research spike, then group delivery tickets           | [Research](docs/research.md) · [Milestones](docs/mcp.md#milestones)                         |
| Coordinate parallel branches or choose a model and effort for each ticket | [Branch dispatch](docs/branch-dispatch.md) · [Execution hints](docs/mcp.md#execution-hints) |
| Bring my own storage, search or embeddings                                | [TypeScript adapter contracts and tests](docs/adapters.md)                                  |
| Profile traffic, back up data or upgrade an installation                  | [Operations](docs/operations.md) · [Release notes](docs/release-notes.md)                   |
| Contribute a change                                                       | [Contributing](CONTRIBUTING.md) · [Mythic roadmap](END_GOAL_README.md)                      |

For development, run `npm run check`, `npm test`, and `npm run format:check`. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database with pgvector for `npm run test:integration`. Contributions use Conventional Commits.
