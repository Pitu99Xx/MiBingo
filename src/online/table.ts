import { doc, updateDoc } from "firebase/firestore";
import { db } from "../firebase";
import { Card, cardFromData } from "../game/cards";
import { Game, Seat, TableGame } from "../game/engine";
import { AV_COLORS } from "../game/rules";
import { toast } from "../lib/toast";
import { api, onlineError, serverNow } from "./api";
import type { Hand, Phase, Room } from "./types";

/**
 * Adaptador de una mesa online a la interfaz que usa la pantalla de juego.
 * Los datos vienen del servidor (la sala y tu mano); las marcas son tuyas y se guardan
 * en tu mano para que puedas volver a la partida desde otro móvil.
 */
export class OnlineTable implements TableGame {
  room: Room; uid: string; code: string;
  me: Card[] = [];
  hints = 3;
  ui = { toast };
  private saveT = 0;
  private onChange: () => void;

  constructor(uid: string, room: Room, hand: Hand | null, onChange: () => void = () => {}) {
    this.uid = uid; this.room = room; this.code = room.code; this.onChange = onChange;
    this.setHand(hand);
  }
  update(room: Room) { this.room = room; }
  setHand(hand: Hand | null) {
    const prev = new Map(this.me.map((c, i) => [i, c.marked]));
    this.me = (hand?.cards || []).map((c, i) => {
      const card = cardFromData({ ...c, marked: [], missed: [] });
      card.marked = prev.get(i) || new Set(hand?.marked?.[i] || []);
      return card;
    });
  }

  get cfg() { return { players: this.room.cfg.players, cards: this.room.cfg.cards, speed: this.room.cfg.speed, bots: "normales" as const }; }
  get drawn() { return this.room.drawn; }
  get drawnSet() { return new Set(this.room.drawn); }
  get phase(): Phase { return this.room.phase; }
  get paused() { return false; }
  get over() { return this.room.status === "over"; }
  get checking() { return !!this.room.claim; }
  get spinning() {
    const r = this.room, t = serverNow();
    return r.status === "playing" && !r.claim && r.nextDrawAt > 0 && t >= r.nextDrawAt - 900 && t < r.nextDrawAt + 1500;
  }
  get banner() { const b = this.room.banner; return b && serverNow() < b.until ? { title: b.title, sub: b.sub } : null; }
  get callText() {
    if (this.room.claim) return "Comprobando el cartón…";
    if (this.spinning) return "Girando el bombo…";
    const n = this.lastBall();
    return n === null ? "¡Atentos, que empezamos!" : Game.callTexts(n).disp;
  }
  lastBall() { const d = this.room.drawn; return d.length ? d[d.length - 1] : null; }
  nameOf(id: string) {
    if (id === this.uid) return "tú";
    if (id.startsWith("b:")) return this.room.bots[+id.slice(2)]?.name || "un bot";
    return this.room.players[id]?.name || "alguien";
  }
  namesOf(ids: string[]) { return ids.map(id => this.nameOf(id)).join(" y "); }

  seats(): Seat[] {
    const r = this.room;
    const humans: Seat[] = r.order.filter(id => id !== this.uid && r.players[id]).map(id => {
      const p = r.players[id];
      return { key: id, name: p.name, initials: p.name.trim().slice(0, 1).toUpperCase(), color: AV_COLORS[p.color] || AV_COLORS[0], left: null, label: p.left ? "fuera" : "en línea", human: true };
    });
    const bots: Seat[] = r.bots.map((b, i) => ({ key: "b:" + i, name: b.name, initials: b.i, color: b.c, left: b.left }));
    return [...humans, ...bots];
  }

  toggleMark(ci: number, n: number) {
    if (this.over || this.room.status !== "playing") return "ignored" as const;
    if (!this.room.drawn.includes(n)) return "notdrawn" as const;
    const c = this.me[ci];
    const r = c.marked.has(n) ? (c.marked.delete(n), "unmarked" as const) : (c.marked.add(n), "marked" as const);
    this.onChange(); // repinta al instante, como en la partida normal
    this.persistMarks();
    return r;
  }
  marks(): Record<string, number[]> { return Object.fromEntries(this.me.map((c, i) => [String(i), [...c.marked]])); }
  private persistMarks() {
    clearTimeout(this.saveT);
    this.saveT = window.setTimeout(() => {
      updateDoc(doc(db, "rooms", this.code, "hands", this.uid), { marked: this.marks() }).catch(() => {});
    }, 600);
  }

  userClaim(type: Phase) {
    if (this.room.status !== "playing") return;
    if (this.room.phase !== type) { toast("La línea ya se ha cantado. Ahora va el bingo."); return; }
    api.claim(this.code, type, this.marks()).then(res => {
      if (res?.ok === false && res.reason === "false") toast(`Canto falso: no tienes ${type === "linea" ? "línea" : "bingo"} marcado. −10 fichas`);
      else if (res?.ok === false && res.reason === "phase") toast("La línea ya se ha cantado. Ahora va el bingo.");
    }).catch(e => toast(onlineError(e)));
  }

  useHint(): [number, number][] | null {
    if (this.room.status !== "playing") return null;
    if (this.hints <= 0) { toast("No te quedan pistas en esta partida"); return null; }
    const drawn = this.drawnSet, out: [number, number][] = [];
    this.me.forEach((c, ci) => c.nums.forEach(n => { if (drawn.has(n) && !c.marked.has(n)) out.push([ci, n]); }));
    if (!out.length) { toast("Lo llevas todo al día. ¡Bien visto!"); return null; }
    this.hints--; this.onChange();
    return out;
  }
}
