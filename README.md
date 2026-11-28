# SubtensorGuard

> **Real-time Bittensor Subtensor Multi-RPC Consensus Auditor & Subnet Weight-Copying / Emission-Concentration Detector**  
> Built for **HackQuest 2026 Bittensor Global Hackathon — Track 2: Developer Tools & Infrastructure**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6.svg)](https://www.typescriptlang.org/)

---

## The Problem

Bittensor subnet owners, validators, and infrastructure operators face two recurring blind spots:

1. **Silent Subtensor RPC Drift & Finality Stalls**: Public and self-hosted Substrate RPC endpoints (`entrypoint-finney`, `archive.chain.opentensor`, `lite.sub.latent.to`, `test.finney`) can fall behind head, lag on GRANDPA finality, enter `isSyncing`, or diverge on runtime `specVersion` during upgrades—causing validators to miss weight-setting windows or serve stale metagraph state.
2. **Undetected Weight Copying & Stake Centralization**: Weight-copying validator clusters erode Yuma Consensus signal quality, while high stake/emission concentration (HHI/Gini spikes) and dormant/stale validators degrade subnet decentralization.

**SubtensorGuard** solves both with a zero-API-key, zero-runtime-dependency TypeScript toolkit delivering a **CI-ready CLI**, a **stdio MCP server** for developer agents, and a **zero-build static dashboard**.

---

## Architecture

```
┌────────────────────────────────────────────────────────────────────────────┐
│                   Live Bittensor Subtensor JSON-RPCs                       │
│  entrypoint-finney.opentensor.ai:443  │  archive.chain.opentensor.ai:443   │
│  lite.sub.latent.to:443               │  test.finney.opentensor.ai:443     │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ Substrate JSON-RPC 2.0
                                │ (system_chain, system_version, system_health,
                                │  state_getRuntimeVersion, chain_getHeader,
                                │  chain_getFinalizedHead)
                                ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                         SubtensorGuard Core (TS ESM)                       │
│  • src/rpc.ts      — Parallel multi-RPC prober + per-call latency/timeouts │
│  • src/auditor.ts  — Cross-RPC head skew, finality lag, specVersion drift  │
│  • src/anomaly.ts  — Pairwise cosine weight-copy clusters, HHI, Gini       │
└───────────┬───────────────────────┬───────────────────────┬────────────────┘
            │                       │                       │
            ▼                       ▼                       ▼
┌────────────────────┐  ┌───────────────────────┐  ┌─────────────────────────┐
│  CLI (src/cli.ts)  │  │ MCP Server (src/mcp)  │  │ Static Web Dashboard    │
│  • probe           │  │ • probe_subtensor_    │  │ • docs/index.html       │
│  • audit-weights   │  │   endpoints           │  │ • docs/live-snapshot    │
│  • snapshot        │  │ • audit_subnet_weights│  │ • GitHub Pages ready    │
│  • Exit 0 / 1 / 2  │  │ • Stdio JSON-RPC 2.0  │  │ • In-browser RPC probe  │
└────────────────────┘  └───────────────────────┘  └─────────────────────────┘
```

---

## Verified Live RPC Proof

Captured from `npx tsx src/cli.ts snapshot docs/live-snapshot.json` against live Bittensor Subtensor endpoints (zero API keys required):

| Endpoint | Network | Status | Best Block | Finalized Block | Lag | SpecVersion | Peers | Latency |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `entrypoint-finney.opentensor.ai:443` | Finney | `HEALTHY` | `9,601,938` | `9,601,936` | `2` | `497` | `128` | `1677ms` |
| `archive.chain.opentensor.ai:443` | Finney | `HEALTHY` | `9,601,938` | `9,601,936` | `2` | `497` | `40` | `1692ms` |
| `lite.sub.latent.to:443` | Finney | `HEALTHY` | `9,601,938` | `9,601,936` | `2` | `497` | `97` | `1548ms` |
| `test.finney.opentensor.ai:443` | Testnet | `HEALTHY` | `8,540,419` | `8,540,417` | `2` | `497` | `19` | `1703ms` |

- **Finney Cross-RPC Head Skew**: `0` blocks (`max 9,601,938` vs `min 9,601,938`)
- **Runtime `specVersion` Drift**: `false` (all endpoints aligned on `node-subtensor` spec `497`)
- **Full JSON proof**: [`docs/live-snapshot.json`](docs/live-snapshot.json)

---

## Quickstart & CLI Usage

Requires **Node.js 20+**.

```bash
npm install
```

### 1. Probe Live Bittensor Finney & Testnet RPCs

```bash
npx tsx src/cli.ts probe
# Machine-readable JSON output for CI/CD pipelines:
npx tsx src/cli.ts probe --json
# Custom RPC endpoints & timeout:
npx tsx src/cli.ts probe --endpoints https://entrypoint-finney.opentensor.ai:443,https://lite.sub.latent.to:443 --timeout 10000
```

Deterministic CI exit codes:
- `0` — `HEALTHY`
- `1` — `DEGRADED` (elevated head skew, finality lag > 6, syncing node, or partial RPC outage)
- `2` — `CRITICAL` (`specVersion` drift, finality lag > 20, head skew > 10, or total Finney outage)

### 2. Audit Subnet Weights for Copying & Concentration

```bash
npx tsx src/cli.ts audit-weights examples/subnet18_sample.json
# Custom cosine similarity threshold & stale block threshold:
npx tsx src/cli.ts audit-weights examples/subnet18_sample.json --threshold 0.985 --stale-blocks 360 --json
```

Computes:
- **Pairwise Cosine Similarity** across aligned miner weight vectors & connected-component **weight-copying clusters** (`>= 0.985`)
- **Herfindahl-Hirschman Index (HHI)** (`0–10,000` scale) & concentration band (`DECENTRALIZED`, `MODERATELY_CONCENTRATED`, `HIGHLY_CONCENTRATED`) for both stake and emission
- **Gini Coefficient** (`0–1`) and **Top-3 Share** for stake and emission
- **Zero-Weight** and **Stale** (`blockNumber - lastUpdatedBlock > 360`) validator alerts

### 3. Capture a Verified Snapshot for Dashboards / CI Artifacts

```bash
npx tsx src/cli.ts snapshot docs/live-snapshot.json
```

---

## MCP Server Configuration (Developer Agents)

SubtensorGuard ships a lightweight JSON-RPC 2.0 stdio **Model Context Protocol (MCP)** server (`src/mcp.ts`) exposing:
- `probe_subtensor_endpoints` — live multi-RPC consensus & finality audit
- `audit_subnet_weights` — deterministic weight-copying, HHI, Gini, and stale/zero-weight forensics

Build first (`npm run build`), then add to your MCP client config (Claude Desktop, Cursor, etc.):

```json
{
  "mcpServers": {
    "subtensorguard": {
      "command": "node",
      "args": ["/absolute/path/to/bittensor-subtensorguard/dist/mcp.js"]
    }
  }
}
```

Or run directly via `tsx`:

```bash
npx tsx src/mcp.ts
```

---

## Static Interactive Web Dashboard

Open [`docs/index.html`](docs/index.html) via any static host or GitHub Pages (zero build step required):
- Displays live multi-RPC Finney/Testnet health cards with a **Re-Probe Live RPC** button and automatic fallback to [`docs/live-snapshot.json`](docs/live-snapshot.json) if browser CORS blocks an endpoint.
- Includes an **Interactive Subnet Weight-Copying & HHI Auditor** preloaded with [`examples/subnet18_sample.json`](examples/subnet18_sample.json) plus custom JSON input and a high-concentration stress test preset.

---

## Verification & Testing

```bash
npm run typecheck   # Strict TypeScript check (tsc --noEmit)
npm run build       # Compile ESM + .d.ts to dist/
npm test            # Vitest suite (auditor, HHI/Gini/cosine math, CLI, MCP, live RPC probe)
```

---

## Track 2 Value Proposition

- **Zero Friction**: No API keys, no paid indexers, zero runtime npm dependencies—works out of the box against live Bittensor Finney & Testnet RPCs.
- **Production DevOps Ready**: Strict TypeScript ESM library + CI exit-code CLI + stdio MCP server + zero-build GitHub Pages dashboard.
- **Actionable Subnet Forensics**: Quantifies both infrastructure reliability (RPC consensus, finality lag, runtime spec drift) and economic integrity (weight copying, HHI, Gini, stale validators).

## License

[MIT](LICENSE)
