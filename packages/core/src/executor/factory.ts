import { BwrapExecutor } from "./bwrap.js";
import { LocalExecutor } from "./local.js";
import type { Executor } from "./port.js";
import { SeatbeltExecutor } from "./seatbelt.js";

export type SandboxMode = "off" | "auto" | "seatbelt" | "bwrap";

export async function createExecutor(
  mode: SandboxMode = "off",
  opts?: { allowEnvVars?: string[] }
): Promise<Executor> {
  if (mode === "seatbelt") {
    const sb = new SeatbeltExecutor(opts);
    if (!(await sb.isAvailable())) {
      throw new Error("Seatbelt sandbox (/usr/bin/sandbox-exec) is not available on this platform");
    }
    return sb;
  }
  if (mode === "bwrap") {
    const bw = new BwrapExecutor(opts);
    if (!(await bw.isAvailable())) {
      throw new Error("bubblewrap (bwrap) sandbox is not available on this system");
    }
    return bw;
  }
  if (mode === "auto") {
    const sb = new SeatbeltExecutor(opts);
    if (await sb.isAvailable()) return sb;
    const bw = new BwrapExecutor(opts);
    if (await bw.isAvailable()) return bw;
  }
  return new LocalExecutor(opts);
}
