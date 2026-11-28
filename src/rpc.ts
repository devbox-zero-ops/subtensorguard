export type SubtensorNetwork = "finney" | "testnet" | "custom";

export interface RpcEndpointConfig {
  id: string;
  label: string;
  url: string;
  network: SubtensorNetwork;
  role: string;
}

export interface SystemHealthResult {
  peers: number;
  isSyncing: boolean;
  shouldHavePeers: boolean;
}

export interface RuntimeVersionResult {
  specName: string;
  implName: string;
  specVersion: number;
  implVersion: number;
  transactionVersion: number;
  stateVersion?: number;
}

export interface SubstrateHeaderResult {
  parentHash: string;
  number: string;
  stateRoot: string;
  extrinsicsRoot: string;
}

export interface RpcCallSuccess<T> {
  result: T;
  latencyMs: number;
}

export interface EndpointProbeResult {
  id: string;
  label: string;
  url: string;
  network: SubtensorNetwork;
  role: string;
  status: "ok" | "error";
  probedAt: string;
  latencyMs: number;
  methodLatenciesMs: Record<string, number>;
  chain: string | null;
  nodeVersion: string | null;
  specName: string | null;
  specVersion: number | null;
  transactionVersion: number | null;
  peers: number | null;
  isSyncing: boolean | null;
  shouldHavePeers: boolean | null;
  bestBlock: number | null;
  bestBlockHex: string | null;
  finalizedHash: string | null;
  finalizedBlock: number | null;
  finalityLag: number | null;
  error: string | null;
}

export interface ProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_ENDPOINTS: RpcEndpointConfig[] = [
  {
    id: "finney-entrypoint",
    label: "Finney Mainnet (Opentensor Entrypoint)",
    url: "https://entrypoint-finney.opentensor.ai:443",
    network: "finney",
    role: "mainnet-entrypoint"
  },
  {
    id: "finney-archive",
    label: "Finney Archive (Opentensor Archive)",
    url: "https://archive.chain.opentensor.ai:443",
    network: "finney",
    role: "mainnet-archive"
  },
  {
    id: "finney-lite",
    label: "Finney Lite (Latent.to)",
    url: "https://lite.sub.latent.to:443",
    network: "finney",
    role: "mainnet-lite"
  },
  {
    id: "testnet-finney",
    label: "Finney Testnet (Opentensor Test)",
    url: "https://test.finney.opentensor.ai:443",
    network: "testnet",
    role: "testnet-entrypoint"
  }
];

interface JsonRpcResponse<T> {
  jsonrpc: string;
  id: number;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

let rpcIdCounter = 1;

export function parseHexBlockNumber(hexNumber: string | undefined | null): number | null {
  if (!hexNumber || typeof hexNumber !== "string") {
    return null;
  }
  const parsed = Number.parseInt(hexNumber, 16);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export async function jsonRpcCall<T>(
  url: string,
  method: string,
  params: unknown[] = [],
  options: ProbeOptions = {}
): Promise<RpcCallSuccess<T>> {
  const timeoutMs = options.timeoutMs ?? 8000;
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const id = rpcIdCounter++;
  const startedAt = performance.now();

  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params
      }),
      signal: controller.signal
    });

    const latencyMs = Math.round(performance.now() - startedAt);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const payload = (await response.json()) as JsonRpcResponse<T>;
    if (payload.error) {
      throw new Error(`RPC ${method} error (${payload.error.code}): ${payload.error.message}`);
    }
    if (payload.result === undefined) {
      throw new Error(`RPC ${method} returned empty result`);
    }

    return {
      result: payload.result,
      latencyMs
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`RPC ${method} timed out after ${timeoutMs}ms`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

export async function probeEndpoint(
  endpoint: RpcEndpointConfig,
  options: ProbeOptions = {}
): Promise<EndpointProbeResult> {
  const probedAt = new Date().toISOString();
  const overallStart = performance.now();
  const methodLatenciesMs: Record<string, number> = {};

  try {
    const [chainRes, versionRes, healthRes, runtimeRes, bestHeaderRes, finalizedHashRes] =
      await Promise.all([
        jsonRpcCall<string>(endpoint.url, "system_chain", [], options),
        jsonRpcCall<string>(endpoint.url, "system_version", [], options),
        jsonRpcCall<SystemHealthResult>(endpoint.url, "system_health", [], options),
        jsonRpcCall<RuntimeVersionResult>(endpoint.url, "state_getRuntimeVersion", [], options),
        jsonRpcCall<SubstrateHeaderResult>(endpoint.url, "chain_getHeader", [], options),
        jsonRpcCall<string>(endpoint.url, "chain_getFinalizedHead", [], options)
      ]);

    methodLatenciesMs.system_chain = chainRes.latencyMs;
    methodLatenciesMs.system_version = versionRes.latencyMs;
    methodLatenciesMs.system_health = healthRes.latencyMs;
    methodLatenciesMs.state_getRuntimeVersion = runtimeRes.latencyMs;
    methodLatenciesMs.chain_getHeader = bestHeaderRes.latencyMs;
    methodLatenciesMs.chain_getFinalizedHead = finalizedHashRes.latencyMs;

    const finalizedHeaderRes = await jsonRpcCall<SubstrateHeaderResult>(
      endpoint.url,
      "chain_getHeader",
      [finalizedHashRes.result],
      options
    );
    methodLatenciesMs.chain_getFinalizedHeader = finalizedHeaderRes.latencyMs;

    const bestBlock = parseHexBlockNumber(bestHeaderRes.result.number);
    const finalizedBlock = parseHexBlockNumber(finalizedHeaderRes.result.number);
    const finalityLag =
      bestBlock !== null && finalizedBlock !== null ? Math.max(0, bestBlock - finalizedBlock) : null;

    const totalLatencyMs = Math.round(performance.now() - overallStart);

    return {
      id: endpoint.id,
      label: endpoint.label,
      url: endpoint.url,
      network: endpoint.network,
      role: endpoint.role,
      status: "ok",
      probedAt,
      latencyMs: totalLatencyMs,
      methodLatenciesMs,
      chain: chainRes.result,
      nodeVersion: versionRes.result,
      specName: runtimeRes.result.specName ?? null,
      specVersion:
        typeof runtimeRes.result.specVersion === "number" ? runtimeRes.result.specVersion : null,
      transactionVersion:
        typeof runtimeRes.result.transactionVersion === "number"
          ? runtimeRes.result.transactionVersion
          : null,
      peers: typeof healthRes.result.peers === "number" ? healthRes.result.peers : null,
      isSyncing: typeof healthRes.result.isSyncing === "boolean" ? healthRes.result.isSyncing : null,
      shouldHavePeers:
        typeof healthRes.result.shouldHavePeers === "boolean"
          ? healthRes.result.shouldHavePeers
          : null,
      bestBlock,
      bestBlockHex: bestHeaderRes.result.number ?? null,
      finalizedHash: finalizedHashRes.result ?? null,
      finalizedBlock,
      finalityLag,
      error: null
    };
  } catch (err) {
    const totalLatencyMs = Math.round(performance.now() - overallStart);
    return {
      id: endpoint.id,
      label: endpoint.label,
      url: endpoint.url,
      network: endpoint.network,
      role: endpoint.role,
      status: "error",
      probedAt,
      latencyMs: totalLatencyMs,
      methodLatenciesMs,
      chain: null,
      nodeVersion: null,
      specName: null,
      specVersion: null,
      transactionVersion: null,
      peers: null,
      isSyncing: null,
      shouldHavePeers: null,
      bestBlock: null,
      bestBlockHex: null,
      finalizedHash: null,
      finalizedBlock: null,
      finalityLag: null,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function probeAllEndpoints(
  endpoints: RpcEndpointConfig[] = DEFAULT_ENDPOINTS,
  options: ProbeOptions = {}
): Promise<EndpointProbeResult[]> {
  return Promise.all(endpoints.map((ep) => probeEndpoint(ep, options)));
}

export function buildEndpointConfigsFromUrls(urls: string[]): RpcEndpointConfig[] {
  return urls.map((rawUrl, idx) => {
    const url = rawUrl.trim();
    const lower = url.toLowerCase();
    const isTestnet = lower.includes("test.");
    const isFinney = lower.includes("finney") || lower.includes("latent.to") || lower.includes("opentensor");
    const network: SubtensorNetwork = isTestnet ? "testnet" : isFinney ? "finney" : "custom";
    let label = `Custom RPC #${idx + 1}`;
    try {
      const parsed = new URL(url);
      label = parsed.hostname;
    } catch {
      // keep fallback label
    }
    return {
      id: `custom-${idx + 1}`,
      label,
      url,
      network,
      role: isTestnet ? "testnet-custom" : "mainnet-custom"
    };
  });
}
