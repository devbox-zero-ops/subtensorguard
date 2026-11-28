#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditSubnetWeights, type SubnetAnomalyReport, type SubnetSnapshot } from "./anomaly.js";
import { probeAndAudit, type ClusterAuditReport } from "./auditor.js";
import { startMcpStdioServer } from "./mcp.js";
import { buildEndpointConfigsFromUrls, DEFAULT_ENDPOINTS } from "./rpc.js";

function pad(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width - 1) + " ";
  return text + " ".repeat(width - text.length);
}

export function formatProbeReport(report: ClusterAuditReport): string {
  const lines: string[] = [];
  lines.push("================================================================================");
  lines.push(` SubtensorGuard RPC Consensus Audit  |  Status: ${report.overallStatus} (exit ${report.exitCode})`);
  lines.push(` Captured: ${report.generatedAt}`);
  lines.push("================================================================================");
  lines.push(
    `${pad("ENDPOINT", 24)}${pad("STATUS", 10)}${pad("BEST", 11)}${pad("FINAL", 11)}${pad("LAG", 6)}${pad("SPEC", 7)}${pad("PEERS", 7)}LATENCY`
  );
  lines.push("-".repeat(80));

  for (const entry of report.endpoints) {
    const p = entry.probe;
    const best = p.bestBlock !== null ? String(p.bestBlock) : "-";
    const fin = p.finalizedBlock !== null ? String(p.finalizedBlock) : "-";
    const lag = p.finalityLag !== null ? String(p.finalityLag) : "-";
    const spec = p.specVersion !== null ? String(p.specVersion) : "-";
    const peers = p.peers !== null ? String(p.peers) : "-";
    const latency = `${p.latencyMs}ms`;
    lines.push(
      `${pad(p.id, 24)}${pad(entry.status, 10)}${pad(best, 11)}${pad(fin, 11)}${pad(lag, 6)}${pad(spec, 7)}${pad(peers, 7)}${latency}`
    );
    if (entry.findings.length > 0) {
      for (const f of entry.findings) {
        lines.push(`   -> ${f}`);
      }
    }
  }

  lines.push("-".repeat(80));
  const fc = report.finneyConsensus;
  lines.push(
    `Finney Consensus : reachable=${fc.reachableEndpoints}/${fc.totalEndpoints} | headSkew=${fc.headSkew ?? "n/a"} | maxLag=${fc.maxFinalityLag ?? "n/a"} | specVersions=[${fc.specVersions.join(", ")}] | drift=${fc.specVersionDrift}`
  );
  const ts = report.testnetSummary;
  if (ts.totalEndpoints > 0) {
    lines.push(
      `Testnet Summary  : reachable=${ts.reachableEndpoints}/${ts.totalEndpoints} | bestBlock=${ts.maxBestBlock ?? "n/a"} | maxLag=${ts.maxFinalityLag ?? "n/a"} | specVersions=[${ts.specVersions.join(", ")}]`
    );
  }
  lines.push("Findings:");
  for (const finding of report.clusterFindings) {
    lines.push(`  * ${finding}`);
  }
  return lines.join("\n");
}

export function formatWeightAuditReport(report: SubnetAnomalyReport): string {
  const lines: string[] = [];
  lines.push("================================================================================");
  lines.push(
    ` SubtensorGuard Subnet Weight Audit  |  NetUID ${report.netuid} (${report.subnetName})`
  );
  lines.push(
    ` Block: ${report.blockNumber} | Validators: ${report.validatorCount} (${report.activeWeightValidators} active) | Risk: ${report.riskLevel} (${report.riskScore}/100)`
  );
  lines.push("================================================================================");
  lines.push(
    `Stake Concentration    : HHI=${report.stakeConcentration.hhi} (${report.stakeConcentration.band}) | Gini=${report.stakeConcentration.gini} | Top-3=${(report.stakeConcentration.top3Share * 100).toFixed(1)}%`
  );
  lines.push(
    `Emission Concentration : HHI=${report.emissionConcentration.hhi} (${report.emissionConcentration.band}) | Gini=${report.emissionConcentration.gini} | Top-3=${(report.emissionConcentration.top3Share * 100).toFixed(1)}%`
  );

  if (report.weightCopyClusters.length > 0) {
    lines.push("");
    lines.push(`Weight-Copying Clusters (cosine >= ${report.cosineThreshold}):`);
    for (const c of report.weightCopyClusters) {
      const names = c.members.map((m) => `UID ${m.uid}${m.name ? ` (${m.name})` : ""}`).join(", ");
      lines.push(
        `  Cluster #${c.clusterId}: [${names}] | avgCosine=${c.avgCosineSimilarity} | combinedStake=${(c.combinedStakeShare * 100).toFixed(1)}% | combinedEmission=${(c.combinedEmissionShare * 100).toFixed(1)}%`
      );
    }
  }

  if (report.zeroWeightValidators.length > 0) {
    lines.push("");
    lines.push("Zero-Weight Validators:");
    for (const v of report.zeroWeightValidators) {
      lines.push(
        `  UID ${v.uid}${v.name ? ` (${v.name})` : ""} | stake=${v.stake} (${(v.stakeShare * 100).toFixed(2)}%) | ${v.reasons.join("; ")}`
      );
    }
  }

  if (report.staleValidators.length > 0) {
    lines.push("");
    lines.push(`Stale Validators (> ${report.staleBlockThreshold} blocks):`);
    for (const v of report.staleValidators) {
      lines.push(
        `  UID ${v.uid}${v.name ? ` (${v.name})` : ""} | stale=${v.blocksSinceUpdate} blocks | stake=${v.stake}`
      );
    }
  }

  lines.push("");
  lines.push("Findings:");
  for (const f of report.findings) {
    lines.push(`  * ${f}`);
  }
  return lines.join("\n");
}

function printHelp(): string {
  return [
    "SubtensorGuard CLI — Bittensor Subtensor Multi-RPC & Subnet Weight Auditor",
    "",
    "Usage:",
    "  subtensorguard probe [--json] [--timeout <ms>] [--endpoints <url1,url2>]",
    "  subtensorguard audit-weights <file.json> [--json] [--threshold <0.985>] [--stale-blocks <360>]",
    "  subtensorguard snapshot <out.json> [--timeout <ms>] [--endpoints <url1,url2>]",
    "  subtensorguard mcp",
    "",
    "Exit Codes (probe):",
    "  0 = HEALTHY, 1 = DEGRADED, 2 = CRITICAL"
  ].join("\n");
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

export async function runCli(
  argv: string[],
  io: { stdout?: (text: string) => void; stderr?: (text: string) => void } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));

  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    stdout(printHelp());
    return 0;
  }

  const jsonMode = rest.includes("--json");
  const timeoutRaw = getFlagValue(rest, "--timeout");
  const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : 8000;
  const endpointsRaw = getFlagValue(rest, "--endpoints");
  const endpoints = endpointsRaw
    ? buildEndpointConfigsFromUrls(endpointsRaw.split(",").filter(Boolean))
    : DEFAULT_ENDPOINTS;

  if (command === "probe") {
    const report = await probeAndAudit(endpoints, { timeoutMs });
    stdout(jsonMode ? JSON.stringify(report, null, 2) : formatProbeReport(report));
    return report.exitCode;
  }

  if (command === "snapshot") {
    const outPath = rest.find((arg) => !arg.startsWith("--"));
    if (!outPath) {
      stderr("Error: snapshot requires an output file path, e.g. subtensorguard snapshot docs/live-snapshot.json");
      return 2;
    }
    const report = await probeAndAudit(endpoints, { timeoutMs });
    const resolved = path.resolve(outPath);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    stdout(
      jsonMode
        ? JSON.stringify({ saved: resolved, overallStatus: report.overallStatus, exitCode: report.exitCode })
        : `Saved live SubtensorGuard snapshot to ${resolved} (status=${report.overallStatus}, finneyHead=${report.finneyConsensus.maxBestBlock ?? "n/a"})`
    );
    return report.exitCode;
  }

  if (command === "audit-weights") {
    const filePath = rest.find((arg) => !arg.startsWith("--"));
    if (!filePath) {
      stderr("Error: audit-weights requires a JSON snapshot path, e.g. subtensorguard audit-weights examples/subnet18_sample.json");
      return 2;
    }
    const thresholdRaw = getFlagValue(rest, "--threshold");
    const staleRaw = getFlagValue(rest, "--stale-blocks");
    const cosineThreshold = thresholdRaw ? Number.parseFloat(thresholdRaw) : undefined;
    const staleBlockThreshold = staleRaw ? Number.parseInt(staleRaw, 10) : undefined;

    const raw = await readFile(path.resolve(filePath), "utf8");
    const snapshot = JSON.parse(raw) as SubnetSnapshot;
    const report = auditSubnetWeights(snapshot, {
      cosineThreshold,
      staleBlockThreshold
    });

    stdout(jsonMode ? JSON.stringify(report, null, 2) : formatWeightAuditReport(report));
    return report.riskLevel === "CRITICAL" ? 2 : report.riskLevel === "HIGH" ? 1 : 0;
  }

  if (command === "mcp") {
    startMcpStdioServer();
    return 0;
  }

  stderr(`Unknown command: ${command}\n\n${printHelp()}`);
  return 2;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (process.argv[2] !== "mcp") {
        process.exit(code);
      }
    })
    .catch((err) => {
      process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    });
}
