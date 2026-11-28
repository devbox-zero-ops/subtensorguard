import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditSubnetWeights,
  classifyHhi,
  computeCosineSimilarity,
  computeGini,
  computeHHI,
  type SubnetSnapshot
} from "../src/anomaly.js";
import { auditCluster, probeAndAudit, severityToExitCode } from "../src/auditor.js";
import { runCli } from "../src/cli.js";
import { handleMcpRequest } from "../src/mcp.js";
import { DEFAULT_ENDPOINTS, parseHexBlockNumber, type EndpointProbeResult } from "../src/rpc.js";

function makeProbe(overrides: Partial<EndpointProbeResult> = {}): EndpointProbeResult {
  return {
    id: "finney-entrypoint",
    label: "Finney Mainnet",
    url: "https://entrypoint-finney.opentensor.ai:443",
    network: "finney",
    role: "mainnet-entrypoint",
    status: "ok",
    probedAt: "2026-11-28T00:00:00.000Z",
    latencyMs: 240,
    methodLatenciesMs: { system_chain: 80 },
    chain: "Bittensor",
    nodeVersion: "4.0.0-dev",
    specName: "node-subtensor",
    specVersion: 268,
    transactionVersion: 1,
    peers: 42,
    isSyncing: false,
    shouldHavePeers: true,
    bestBlock: 5120000,
    bestBlockHex: "0x4e2000",
    finalizedHash: "0xabc",
    finalizedBlock: 5119998,
    finalityLag: 2,
    error: null,
    ...overrides
  };
}

describe("SubtensorGuard RPC & Consensus Auditor", () => {
  it("parses Substrate hex block numbers safely", () => {
    expect(parseHexBlockNumber("0x4e2000")).toBe(5120000);
    expect(parseHexBlockNumber("0x0")).toBe(0);
    expect(parseHexBlockNumber(null)).toBeNull();
    expect(parseHexBlockNumber("not-hex")).toBeNull();
  });

  it("returns HEALTHY (exit 0) when all Finney & Testnet endpoints agree", () => {
    const probes = [
      makeProbe({ id: "finney-entrypoint", bestBlock: 5120000, finalizedBlock: 5119998, finalityLag: 2 }),
      makeProbe({ id: "finney-archive", bestBlock: 5120001, finalizedBlock: 5119999, finalityLag: 2 }),
      makeProbe({ id: "finney-lite", bestBlock: 5120000, finalizedBlock: 5119998, finalityLag: 2 }),
      makeProbe({
        id: "testnet-finney",
        network: "testnet",
        bestBlock: 4100000,
        finalizedBlock: 4099998,
        finalityLag: 2,
        specVersion: 269
      })
    ];

    const report = auditCluster(probes);
    expect(report.overallStatus).toBe("HEALTHY");
    expect(report.exitCode).toBe(0);
    expect(report.finneyConsensus.headSkew).toBe(1);
    expect(report.finneyConsensus.specVersionDrift).toBe(false);
    expect(report.finneyConsensus.maxFinalityLag).toBe(2);
  });

  it("flags DEGRADED (exit 1) on elevated head skew or syncing node", () => {
    const probes = [
      makeProbe({ id: "finney-entrypoint", bestBlock: 5120000, finalizedBlock: 5119998, finalityLag: 2 }),
      makeProbe({ id: "finney-archive", bestBlock: 5120006, finalizedBlock: 5120004, finalityLag: 2 })
    ];

    const report = auditCluster(probes);
    expect(report.overallStatus).toBe("DEGRADED");
    expect(report.exitCode).toBe(1);
    expect(report.finneyConsensus.headSkew).toBe(6);

    const syncingReport = auditCluster([makeProbe({ isSyncing: true })]);
    expect(syncingReport.overallStatus).toBe("DEGRADED");
    expect(syncingReport.exitCode).toBe(1);
  });

  it("flags CRITICAL (exit 2) on specVersion drift, critical finality lag, or total outage", () => {
    const driftReport = auditCluster([
      makeProbe({ id: "finney-entrypoint", specVersion: 268 }),
      makeProbe({ id: "finney-archive", specVersion: 269 })
    ]);
    expect(driftReport.overallStatus).toBe("CRITICAL");
    expect(driftReport.exitCode).toBe(2);
    expect(driftReport.finneyConsensus.specVersionDrift).toBe(true);

    const lagReport = auditCluster([
      makeProbe({ bestBlock: 5120050, finalizedBlock: 5120010, finalityLag: 40 })
    ]);
    expect(lagReport.overallStatus).toBe("CRITICAL");
    expect(lagReport.exitCode).toBe(2);

    const outageReport = auditCluster([
      makeProbe({ status: "error", bestBlock: null, finalizedBlock: null, finalityLag: null, error: "timeout" })
    ]);
    expect(outageReport.overallStatus).toBe("CRITICAL");
    expect(severityToExitCode("CRITICAL")).toBe(2);
  });
});

describe("SubtensorGuard Subnet Weight-Copy & Concentration Math", () => {
  it("computes exact HHI, Gini, and cosine similarity", () => {
    // 4 equal shares -> HHI = 4 * (0.25^2) * 10000 = 2500, Gini = 0
    const equalHhi = computeHHI([100, 100, 100, 100]);
    expect(equalHhi.hhi).toBe(2500);
    expect(classifyHhi(equalHhi.hhi)).toBe("HIGHLY_CONCENTRATED");
    expect(computeGini([100, 100, 100, 100])).toBe(0);

    // Monopoly -> HHI = 10000
    const monopoly = computeHHI([1000, 0, 0, 0]);
    expect(monopoly.hhi).toBe(10000);
    expect(computeGini([1000, 0, 0, 0])).toBe(0.75);

    // Cosine similarity
    expect(computeCosineSimilarity([1, 2, 3], [2, 4, 6])).toBe(1);
    expect(computeCosineSimilarity([1, 0, 0], [0, 1, 0])).toBe(0);
  });

  it("detects weight-copying cluster, stale validator, and zero-weight validator in examples/subnet18_sample.json", async () => {
    const samplePath = path.resolve("examples/subnet18_sample.json");
    const snapshot = JSON.parse(await readFile(samplePath, "utf8")) as SubnetSnapshot;
    const report = auditSubnetWeights(snapshot);

    expect(report.netuid).toBe(18);
    expect(report.validatorCount).toBe(12);
    expect(report.activeWeightValidators).toBe(11);

    // UIDs 0, 1, 2 form a 3-validator weight-copying cluster
    expect(report.weightCopyClusters.length).toBe(1);
    expect(report.weightCopyClusters[0].memberCount).toBe(3);
    expect(report.weightCopyClusters[0].members.map((m) => m.uid)).toEqual([0, 1, 2]);
    expect(report.weightCopyClusters[0].avgCosineSimilarity).toBeGreaterThan(0.995);

    // UID 10 & UID 11 are stale (> 360 blocks)
    expect(report.staleValidators.map((v) => v.uid)).toEqual([10, 11]);
    // UID 11 has zero weights
    expect(report.zeroWeightValidators.map((v) => v.uid)).toEqual([11]);

    expect(report.stakeConcentration.hhi).toBeGreaterThan(1000);
    expect(report.stakeConcentration.gini).toBeGreaterThan(0.2);
    expect(report.riskScore).toBeGreaterThanOrEqual(40);
  });
});

describe("SubtensorGuard CLI & MCP Server", () => {
  it("runs CLI help and audit-weights --json cleanly", async () => {
    let helpOut = "";
    const helpCode = await runCli(["--help"], {
      stdout: (s) => {
        helpOut += s;
      }
    });
    expect(helpCode).toBe(0);
    expect(helpOut).toContain("SubtensorGuard CLI");

    let jsonOut = "";
    const auditCode = await runCli(["audit-weights", "examples/subnet18_sample.json", "--json"], {
      stdout: (s) => {
        jsonOut += s;
      }
    });
    expect([0, 1, 2]).toContain(auditCode);
    const parsed = JSON.parse(jsonOut);
    expect(parsed.netuid).toBe(18);
    expect(parsed.weightCopyClusters.length).toBe(1);
  });

  it("handles MCP initialize, tools/list, and tools/call (audit_subnet_weights)", async () => {
    const initRes = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(initRes?.result).toBeDefined();

    const listRes = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "probe_subtensor_endpoints",
      "audit_subnet_weights"
    ]);

    const callRes = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "audit_subnet_weights",
        arguments: { useSample: true }
      }
    });
    const structured = (callRes?.result as { structuredContent: { netuid: number; weightCopyClusters: unknown[] } })
      .structuredContent;
    expect(structured.netuid).toBe(18);
    expect(structured.weightCopyClusters.length).toBe(1);
  });
});

describe("SubtensorGuard Live Bittensor Subtensor RPC Integration", () => {
  it(
    "probes live Bittensor Finney & Testnet RPC endpoints and produces a valid consensus audit",
    async () => {
      const report = await probeAndAudit(DEFAULT_ENDPOINTS, { timeoutMs: 12000 });
      expect(report.endpoints.length).toBe(DEFAULT_ENDPOINTS.length);
      expect(["HEALTHY", "DEGRADED", "CRITICAL"]).toContain(report.overallStatus);

      const reachable = report.endpoints.filter((e) => e.probe.status === "ok");
      expect(reachable.length).toBeGreaterThanOrEqual(2);

      for (const entry of reachable) {
        expect(entry.probe.bestBlock).toBeGreaterThan(1_000_000);
        expect(entry.probe.finalizedBlock).toBeGreaterThan(1_000_000);
        expect(entry.probe.specVersion).toBeGreaterThan(0);
        expect(entry.probe.latencyMs).toBeGreaterThan(0);
      }
    },
    30000
  );
});
