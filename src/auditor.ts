import {
  DEFAULT_ENDPOINTS,
  probeAllEndpoints,
  type EndpointProbeResult,
  type ProbeOptions,
  type RpcEndpointConfig
} from "./rpc.js";

export type HealthSeverity = "HEALTHY" | "DEGRADED" | "CRITICAL";

export interface AuditThresholds {
  warnFinalityLag: number;
  criticalFinalityLag: number;
  warnHeadSkew: number;
  criticalHeadSkew: number;
  warnLatencyMs: number;
  criticalLatencyMs: number;
  minHealthyPeers: number;
}

export const DEFAULT_AUDIT_THRESHOLDS: AuditThresholds = {
  warnFinalityLag: 6,
  criticalFinalityLag: 20,
  warnHeadSkew: 3,
  criticalHeadSkew: 10,
  warnLatencyMs: 3500,
  criticalLatencyMs: 8000,
  minHealthyPeers: 1
};

export interface EndpointAuditEntry {
  probe: EndpointProbeResult;
  status: HealthSeverity;
  findings: string[];
}

export interface NetworkConsensusSummary {
  network: "finney" | "testnet";
  totalEndpoints: number;
  healthyEndpoints: number;
  reachableEndpoints: number;
  maxBestBlock: number | null;
  minBestBlock: number | null;
  headSkew: number | null;
  maxFinalityLag: number | null;
  specVersions: number[];
  specVersionDrift: boolean;
}

export interface ClusterAuditReport {
  generatedAt: string;
  overallStatus: HealthSeverity;
  exitCode: 0 | 1 | 2;
  thresholds: AuditThresholds;
  finneyConsensus: NetworkConsensusSummary;
  testnetSummary: NetworkConsensusSummary;
  clusterFindings: string[];
  endpoints: EndpointAuditEntry[];
}

const SEVERITY_RANK: Record<HealthSeverity, number> = {
  HEALTHY: 0,
  DEGRADED: 1,
  CRITICAL: 2
};

function maxSeverity(a: HealthSeverity, b: HealthSeverity): HealthSeverity {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

export function severityToExitCode(status: HealthSeverity): 0 | 1 | 2 {
  if (status === "HEALTHY") return 0;
  if (status === "DEGRADED") return 1;
  return 2;
}

export function auditSingleEndpoint(
  probe: EndpointProbeResult,
  thresholds: AuditThresholds = DEFAULT_AUDIT_THRESHOLDS
): EndpointAuditEntry {
  const findings: string[] = [];
  let status: HealthSeverity = "HEALTHY";

  if (probe.status !== "ok") {
    status = "CRITICAL";
    findings.push(`RPC unreachable or failed: ${probe.error ?? "unknown error"}`);
    return { probe, status, findings };
  }

  if (probe.isSyncing === true) {
    status = maxSeverity(status, "DEGRADED");
    findings.push("Node reports isSyncing=true (still catching up with chain head)");
  }

  if (
    probe.shouldHavePeers !== false &&
    probe.peers !== null &&
    probe.peers < thresholds.minHealthyPeers
  ) {
    status = maxSeverity(status, "DEGRADED");
    findings.push(`Low peer count (${probe.peers} < ${thresholds.minHealthyPeers})`);
  }

  if (probe.finalityLag !== null) {
    if (probe.finalityLag > thresholds.criticalFinalityLag) {
      status = maxSeverity(status, "CRITICAL");
      findings.push(
        `Critical finality lag: ${probe.finalityLag} blocks behind head (threshold > ${thresholds.criticalFinalityLag})`
      );
    } else if (probe.finalityLag > thresholds.warnFinalityLag) {
      status = maxSeverity(status, "DEGRADED");
      findings.push(
        `Elevated finality lag: ${probe.finalityLag} blocks behind head (threshold > ${thresholds.warnFinalityLag})`
      );
    }
  } else {
    status = maxSeverity(status, "DEGRADED");
    findings.push("Unable to compute finality lag from chain headers");
  }

  if (probe.latencyMs > thresholds.criticalLatencyMs) {
    status = maxSeverity(status, "DEGRADED");
    findings.push(`High RPC round-trip latency: ${probe.latencyMs}ms`);
  } else if (probe.latencyMs > thresholds.warnLatencyMs) {
    findings.push(`Moderate RPC latency: ${probe.latencyMs}ms`);
  }

  return { probe, status, findings };
}

function summarizeNetwork(
  network: "finney" | "testnet",
  entries: EndpointAuditEntry[]
): NetworkConsensusSummary {
  const scoped = entries.filter((e) => e.probe.network === network);
  const reachable = scoped.filter((e) => e.probe.status === "ok");
  const healthy = scoped.filter((e) => e.status === "HEALTHY");

  const bestBlocks = reachable
    .map((e) => e.probe.bestBlock)
    .filter((v): v is number => typeof v === "number");
  const finalityLags = reachable
    .map((e) => e.probe.finalityLag)
    .filter((v): v is number => typeof v === "number");
  const specVersions = Array.from(
    new Set(
      reachable
        .map((e) => e.probe.specVersion)
        .filter((v): v is number => typeof v === "number")
    )
  ).sort((a, b) => a - b);

  const maxBestBlock = bestBlocks.length > 0 ? Math.max(...bestBlocks) : null;
  const minBestBlock = bestBlocks.length > 0 ? Math.min(...bestBlocks) : null;
  const headSkew =
    maxBestBlock !== null && minBestBlock !== null ? maxBestBlock - minBestBlock : null;
  const maxFinalityLag = finalityLags.length > 0 ? Math.max(...finalityLags) : null;

  return {
    network,
    totalEndpoints: scoped.length,
    healthyEndpoints: healthy.length,
    reachableEndpoints: reachable.length,
    maxBestBlock,
    minBestBlock,
    headSkew,
    maxFinalityLag,
    specVersions,
    specVersionDrift: specVersions.length > 1
  };
}

export function auditCluster(
  probes: EndpointProbeResult[],
  thresholdOverrides: Partial<AuditThresholds> = {}
): ClusterAuditReport {
  const thresholds: AuditThresholds = {
    ...DEFAULT_AUDIT_THRESHOLDS,
    ...thresholdOverrides
  };

  const endpoints = probes.map((probe) => auditSingleEndpoint(probe, thresholds));
  const finneyConsensus = summarizeNetwork("finney", endpoints);
  const testnetSummary = summarizeNetwork("testnet", endpoints);

  const clusterFindings: string[] = [];
  let overallStatus: HealthSeverity = "HEALTHY";

  // Check Finney availability
  if (finneyConsensus.totalEndpoints > 0) {
    if (finneyConsensus.reachableEndpoints === 0) {
      overallStatus = maxSeverity(overallStatus, "CRITICAL");
      clusterFindings.push("All Finney mainnet RPC endpoints are unreachable.");
    } else if (finneyConsensus.reachableEndpoints < finneyConsensus.totalEndpoints) {
      const failedCount = finneyConsensus.totalEndpoints - finneyConsensus.reachableEndpoints;
      overallStatus = maxSeverity(overallStatus, "DEGRADED");
      clusterFindings.push(
        `${failedCount} of ${finneyConsensus.totalEndpoints} Finney mainnet RPC endpoint(s) failed.`
      );
    }
  }

  // Check cross-RPC head skew on Finney
  if (finneyConsensus.headSkew !== null) {
    if (finneyConsensus.headSkew > thresholds.criticalHeadSkew) {
      overallStatus = maxSeverity(overallStatus, "CRITICAL");
      clusterFindings.push(
        `Critical Finney cross-RPC head skew: ${finneyConsensus.headSkew} blocks (max ${finneyConsensus.maxBestBlock} vs min ${finneyConsensus.minBestBlock}).`
      );
    } else if (finneyConsensus.headSkew > thresholds.warnHeadSkew) {
      overallStatus = maxSeverity(overallStatus, "DEGRADED");
      clusterFindings.push(
        `Elevated Finney cross-RPC head skew: ${finneyConsensus.headSkew} blocks (max ${finneyConsensus.maxBestBlock} vs min ${finneyConsensus.minBestBlock}).`
      );
    }
  }

  // Check runtime specVersion drift on Finney
  if (finneyConsensus.specVersionDrift) {
    overallStatus = maxSeverity(overallStatus, "CRITICAL");
    clusterFindings.push(
      `Finney runtime specVersion drift detected across endpoints: [${finneyConsensus.specVersions.join(", ")}].`
    );
  }

  // Incorporate individual reachable endpoint severities (critical finality lag, syncing, etc.)
  for (const entry of endpoints) {
    if (entry.probe.status === "ok") {
      overallStatus = maxSeverity(overallStatus, entry.status);
    } else if (entry.probe.network !== "finney") {
      // Testnet/custom single endpoint failure degrades overall status unless all endpoints failed
      overallStatus = maxSeverity(overallStatus, "DEGRADED");
      clusterFindings.push(
        `Secondary endpoint ${entry.probe.id} (${entry.probe.network}) is unreachable: ${entry.probe.error}`
      );
    }
  }

  if (endpoints.length > 0 && endpoints.every((e) => e.probe.status === "error")) {
    overallStatus = "CRITICAL";
    if (!clusterFindings.some((f) => f.includes("All"))) {
      clusterFindings.push("All configured RPC endpoints failed.");
    }
  }

  if (clusterFindings.length === 0 && overallStatus === "HEALTHY") {
    clusterFindings.push(
      "All Finney and Testnet RPC endpoints agree on runtime specVersion with healthy finality lag and head alignment."
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    overallStatus,
    exitCode: severityToExitCode(overallStatus),
    thresholds,
    finneyConsensus,
    testnetSummary,
    clusterFindings,
    endpoints
  };
}

export async function probeAndAudit(
  endpoints: RpcEndpointConfig[] = DEFAULT_ENDPOINTS,
  probeOptions: ProbeOptions = {},
  thresholdOverrides: Partial<AuditThresholds> = {}
): Promise<ClusterAuditReport> {
  const probes = await probeAllEndpoints(endpoints, probeOptions);
  return auditCluster(probes, thresholdOverrides);
}
