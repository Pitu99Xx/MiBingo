import { randomInt } from "crypto";

/** Cartón de 3×9 con 15 números (5 por fila). `grid` por filas: 27 casillas, 0 = hueco. */
export interface CardData { grid: number[]; serie: number; no: string; tint: number }
export interface BotCard extends CardData { marked: number[] }

export const rnd = (n: number) => randomInt(n);
export const between = (a: number, b: number) => a + randomInt(b - a + 1);
export function shuffle<T>(a: T[]): T[] { for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

const colRange = (c: number): [number, number] => c === 0 ? [1, 9] : c === 8 ? [80, 90] : [c * 10, c * 10 + 9];

export function genCard(): CardData {
  for (;;) {
    const counts = Array(9).fill(1); let extra = 6;
    while (extra > 0) { const c = rnd(9); if (counts[c] < 3) { counts[c]++; extra--; } }
    const rows = [0, 0, 0], colRows: number[][] = [];
    for (let c = 0; c < 9; c++) { const r = shuffle([0, 1, 2]).slice(0, counts[c]).sort(); colRows.push(r); r.forEach(x => rows[x]++); }
    if (rows.some(x => x !== 5)) continue;
    const grid = Array(27).fill(0);
    for (let c = 0; c < 9; c++) {
      const [a, b] = colRange(c);
      const pool = shuffle(Array.from({ length: b - a + 1 }, (_, i) => a + i)).slice(0, counts[c]).sort((x, y) => x - y);
      colRows[c].forEach((r, i) => { grid[r * 9 + c] = pool[i]; });
    }
    return { grid, serie: between(1, 9), no: String(between(1, 9999)).padStart(4, "0"), tint: rnd(5) };
  }
}
export const keyOf = (c: CardData) => c.grid.filter(Boolean).sort((a, b) => a - b).join("-");

/** Reparte `n` cartones que no estén en `used` (y los añade): nunca se repite un cartón en la mesa. */
export function deal(n: number, used: Set<string>): CardData[] {
  const out: CardData[] = [];
  while (out.length < n) { const c = genCard(), k = keyOf(c); if (used.has(k)) continue; used.add(k); out.push(c); }
  return out;
}

const rowsOf = (c: CardData) => [0, 1, 2].map(r => c.grid.slice(r * 9, r * 9 + 9).filter(Boolean));
export function leftFor(c: CardData, marked: Set<number>, phase: "linea" | "bingo") {
  if (phase === "bingo") return c.grid.filter(n => n && !marked.has(n)).length;
  return Math.min(...rowsOf(c).map(r => r.filter(n => !marked.has(n)).length));
}
