import type { CardData } from "../game/cards";

export type Phase = "linea" | "bingo";
export type Speed = "lento" | "normal" | "rapido";
export interface OnlineCfg { players: number; cards: number; speed: Speed }
export interface RoomPlayer { name: string; color: number; picked: boolean; left: boolean }
export interface Room {
  code: string; hostUid: string; round: number; cfg: OnlineCfg;
  status: "lobby" | "picking" | "playing" | "over" | "closed";
  order: string[]; players: Record<string, RoomPlayer>;
  bots: { name: string; i: string; c: string; left: number }[];
  pickDeadline: number; drawn: number[]; phase: Phase;
  nextDrawAt: number; nextEventAt: number;
  claim: { type: Phase; who: string[]; at: number; ball: number } | null;
  banner: { title: string; sub: string; until: number } | null;
  lineW: string[]; bingoW: string[];
  prizes: Record<string, number>; penalties: Record<string, number>; coinsBefore: Record<string, number>;
  reacts: Record<string, { txt: string; t: number }>;
}
export interface Hand { round: number; offers: CardData[]; cards: CardData[]; marked: Record<string, number[]> }
export const REACTIONS = ["¡Suerte!", "¡Casi!", "👏", "😅", "🍀", "¡Vamos!"];
