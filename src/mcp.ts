import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { auditSubnetWeights, type SubnetSnapshot } from "./anomaly.js";
import { probeAndAudit } from "./auditor.js";
import { buildEndpointConfigsFromUrls, DEFAULT_ENDPOINTS } from "./rpc.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const MCP_SERVER_INFO = {
  name: "subtensorguard",
  version: "1.0.0"
};

const MCP_PROTOCOL_VERSION = "2024-11-05";

export const MCP_TOOLS = [
  {
    name: "probe_subtensor_endpoints",
    description:
      "Probe live Bittensor Subtensor Substrate JSON-RPC endpoints (Finney Mainnet, Archive, Lite, Testnet) and audit cross-RPC consensus, finality lag, head skew, peer health, and runtime specVersion drift.",
    inputSchema: {
      type: "object",
      properties: {
        endpoints: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of custom Subtensor JSON-RPC HTTPS URLs. Defaults to Finney Entrypoint, Archive, Lite, and Testnet."
        },
        timeoutMs: {
          type: "number",
          description: "Per-RPC call timeout in milliseconds (default 8000)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "audit_subnet_weights",
    description:
      "Audit a Bittensor subnet validator weight snapshot for pairwise cosine-similarity weight copying (> 0.985), stake/emission HHI concentration, Gini coefficient, and stale/zero-weight validators.",
    inputSchema: {
      type: "object",
      properties: {
        snapshot: {
          type: "object",
          description:
            "Subnet snapshot object containing netuid, blockNumber, and validators array ({ uid, hotkey, stake, emission, weights, lastUpdatedBlock })."
        },
        useSample: {
          type: "boolean",
          description:
            "If true and snapshot is omitted, loads the bundled examples/subnet18_sample.json fixture."
        },
        cosineThreshold: {
          type: "number",
          description: "Cosine similarity threshold to flag weight copying (default 0.985)."
        },
        staleBlockThreshold: {
          type: "number",
          description: "Blocks since lastUpdatedBlock to flag stale validators (default 360)."
        }
      },
      additionalProperties: false
    }
  }
];

async function loadBundledSample(): Promise<SubnetSnapshot> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const samplePath = path.resolve(currentDir, "..", "examples", "subnet18_sample.json");
  const raw = await readFile(samplePath, "utf8");
  return JSON.parse(raw) as SubnetSnapshot;
}

export async function handleMcpRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  // Notifications have no id and expect no response
  if (req.method === "notifications/initialized" || (req.id === undefined && req.method.startsWith("notifications/"))) {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {}
        },
        serverInfo: MCP_SERVER_INFO
      }
    };
  }

  if (req.method === "ping") {
    return {
      jsonrpc: "2.0",
      id,
      result: {}
    };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS
      }
    };
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    try {
      if (toolName === "probe_subtensor_endpoints") {
        const urls = Array.isArray(args.endpoints)
          ? args.endpoints.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
          : [];
        const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 8000;
        const configs = urls.length > 0 ? buildEndpointConfigsFromUrls(urls) : DEFAULT_ENDPOINTS;
        const report = await probeAndAudit(configs, { timeoutMs });

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(report, null, 2)
              }
            ],
            structuredContent: report
          }
        };
      }

      if (toolName === "audit_subnet_weights") {
        let snapshot: SubnetSnapshot | null = null;
        if (args.snapshot && typeof args.snapshot === "object") {
          snapshot = args.snapshot as SubnetSnapshot;
        } else if (args.useSample === true) {
          snapshot = await loadBundledSample();
        } else {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Missing required parameter: provide either 'snapshot' object or 'useSample: true'."
                }
              ]
            }
          };
        }

        const cosineThreshold =
          typeof args.cosineThreshold === "number" ? args.cosineThreshold : undefined;
        const staleBlockThreshold =
          typeof args.staleBlockThreshold === "number" ? args.staleBlockThreshold : undefined;

        const report = auditSubnetWeights(snapshot, {
          cosineThreshold,
          staleBlockThreshold
        });

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(report, null, 2)
              }
            ],
            structuredContent: report
          }
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Unknown tool: ${toolName}`
        }
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err)
            }
          ]
        }
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${req.method}`
    }
  };
}

export function startMcpStdioServer(): void {
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;

  const writeResponse = (response: JsonRpcResponse): void => {
    const json = JSON.stringify(response);
    if (useContentLengthFraming) {
      const byteLength = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatchMessage = async (rawJson: string): Promise<void> => {
    try {
      const parsed = JSON.parse(rawJson) as JsonRpcRequest;
      const response = await handleMcpRequest(parsed);
      if (response) {
        writeResponse(response);
      }
    } catch (err) {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: err instanceof Error ? err.message : "Parse error"
        }
      });
    }
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length > 0) {
      const str = buffer.toString("utf8");

      // Support Content-Length framed messages (LSP/MCP standard framing)
      const headerMatch = /^Content-Length:\s*(\d+)\r?\n\r?\n/i.exec(str);
      if (headerMatch) {
        useContentLengthFraming = true;
        const headerBytes = Buffer.byteLength(headerMatch[0], "utf8");
        const contentLength = Number.parseInt(headerMatch[1], 10);
        if (buffer.length < headerBytes + contentLength) {
          return;
        }
        const body = buffer.subarray(headerBytes, headerBytes + contentLength).toString("utf8");
        buffer = buffer.subarray(headerBytes + contentLength);
        void dispatchMessage(body);
        continue;
      }

      // Support newline-delimited JSON-RPC (NDJSON MCP stdio)
      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.subarray(0, newlineIndex).toString("utf8").trim();
      buffer = buffer.subarray(newlineIndex + 1);
      if (line.length > 0) {
        void dispatchMessage(line);
      }
    }
  });

  process.stdin.resume();
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  startMcpStdioServer();
}
