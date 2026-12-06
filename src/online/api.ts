import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase";
import type { OnlineCfg } from "./types";

const mesaFn = httpsCallable<Record<string, unknown>, { now: number; code?: string; ok?: boolean; reason?: string }>(functions, "mesa");

/** Diferencia entre el reloj del servidor y el del móvil (ms), para cuentas atrás y animaciones. */
export let clockOffset = 0;
export const serverNow = () => Date.now() + clockOffset;

async function mesa(action: string, data: Record<string, unknown> = {}) {
  const t0 = Date.now();
  const r = await mesaFn({ action, ...data });
  const t1 = Date.now();
  if (r.data?.now) clockOffset = r.data.now - (t0 + t1) / 2;
  return r.data;
}

export const api = {
  create: (cfg: OnlineCfg) => mesa("create", { cfg }),
  join: (code: string) => mesa("join", { code }),
  leave: (code: string) => mesa("leave", { code }),
  start: (code: string) => mesa("start", { code }),
  pick: (code: string, idx: number[]) => mesa("pick", { code, idx }),
  tick: (code: string) => mesa("tick", { code }),
  claim: (code: string, type: "linea" | "bingo", marks: Record<string, number[]>) => mesa("claim", { code, type, marks }),
  react: (code: string, txt: string) => mesa("react", { code, txt }),
  rematch: (code: string) => mesa("rematch", { code })
};

/** Mensaje legible de un error del servidor. */
export function onlineError(e: unknown): string {
  const err = e as { code?: string; message?: string };
  if (err?.code === "functions/unavailable" || err?.code === "functions/internal" && !err.message) return "No se puede conectar con la mesa. Revisa tu conexión.";
  if (err?.code === "functions/not-found" && /function/i.test(err.message || "")) return "El modo online aún no está activado en el servidor.";
  return err?.message && !/^internal$/i.test(err.message) ? err.message : "Algo ha fallado en la mesa. Vuelve a intentarlo.";
}
