import readline from "node:readline";
import type { HanSession } from "./session.js";

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function send(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
}

/**
 * Line-delimited stdio JSON-RPC 2.0 server for IDE / editor / web integrations.
 * Methods:
 *   - session.prompt  { text: string }
 *   - session.steer   { text: string }
 *   - session.abort   {}
 *   - session.inspect {}
 *   - session.undo    {}
 *   - session.close   {}
 * Notifications:
 *   - session.event   (RunEvent payload)
 */
export async function runRpcServer(session: HanSession): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let activeTurn: Promise<void> | null = null;

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let req: RpcRequest;
    try {
      req = JSON.parse(line) as RpcRequest;
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }

    const id = req.id ?? null;
    const method = req.method ?? "";
    const params = req.params ?? {};

    try {
      if (method === "session.inspect") {
        send({ id, result: session.agent.inspect() });
      } else if (method === "session.steer") {
        session.agent.steer(String(params.text ?? ""));
        send({ id, result: { ok: true } });
      } else if (method === "session.abort") {
        session.agent.abort();
        send({ id, result: { ok: true } });
      } else if (method === "session.undo") {
        send({ id, result: session.agent.undoLastTurn() });
      } else if (method === "session.prompt") {
        if (activeTurn) {
          send({ id, error: { code: -32000, message: "A turn is already running; use session.steer" } });
          continue;
        }
        const text = String(params.text ?? "");
        activeTurn = (async () => {
          try {
            let lastEvent: Record<string, unknown> | null = null;
            for await (const ev of session.agent.runTurn(text)) {
              lastEvent = ev as unknown as Record<string, unknown>;
              send({ method: "session.event", params: ev as unknown as Record<string, unknown> });
            }
            send({ id, result: lastEvent ?? { ok: true } });
          } catch (err) {
            send({ id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
          } finally {
            activeTurn = null;
          }
        })();
      } else if (method === "session.close") {
        if (activeTurn) {
          session.agent.abort();
          await activeTurn;
        }
        await session.agent.endSession("rpc_close");
        send({ id, result: { ok: true } });
        rl.close();
        return;
      } else {
        send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      send({ id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
    }
  }

  if (activeTurn) await activeTurn;
}
