/**
 * MiBingo · mesas online.
 * Una sola función "mesa" hace de crupier: crea mesas, reparte cartones (sin repetir), saca las bolas,
 * mueve a los bots, comprueba lo que se canta y cobra/paga las fichas. Los móviles solo leen la mesa
 * y llaman a esta función; así nadie puede hacer trampas.
 *
 * El "reloj" de la partida avanza cuando algún jugador llama a `tick` (lo hacen solos los móviles
 * cuando toca la siguiente bola o evento). Si nadie está conectado, la partida espera.
 */
import { initializeApp } from "firebase-admin/app";
import { FieldValue, Transaction, getFirestore, DocumentReference } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { BotCard, CardData, between, deal, leftFor, rnd, shuffle } from "./cards";

initializeApp();
const db = getFirestore();

// ---------- reglas (las mismas que la app) ----------
// En las pruebas locales (emulador con MIBINGO_FAST=1) todo va 10 veces más rápido.
const FAST = process.env.MIBINGO_FAST === "1" ? 10 : 1;
const PRICE = 20, FALSE_PENALTY = 10, PICK_MS = 60_000, CLAIM_MS = 2000 / FAST;
/** Margen con el que un móvil puede avisar antes de tiempo (cubre lo que tarda la conexión). */
const EARLY_MS = 900;
const SPLIT = { linea: .3, bingo: .7 } as const;
const SPEED_MS = { lento: 6000 / FAST, normal: 4300 / FAST, rapido: 2800 / FAST } as const;
const BOTS = [
  { name: "Abuela Pura", i: "AP", c: "#c94ca0" }, { name: "Paco", i: "PA", c: "#3b6fd8" },
  { name: "Mari Carmen", i: "MC", c: "#f08a24" }, { name: "Don Ramón", i: "DR", c: "#1f9d74" },
  { name: "Lola", i: "LO", c: "#7b55d6" }, { name: "Toni", i: "TO", c: "#1aa3c2" }, { name: "Rocío", i: "RO", c: "#8a6a4a" }
];
const REACTS = ["¡Suerte!", "¡Casi!", "👏", "😅", "🍀", "¡Vamos!"];
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

type Phase = "linea" | "bingo";
type Speed = keyof typeof SPEED_MS;
interface Cfg { players: number; cards: number; speed: Speed }
interface Player { name: string; color: number; picked: boolean; left: boolean }
interface Room {
  code: string; hostUid: string; round: number; cfg: Cfg;
  status: "lobby" | "picking" | "playing" | "over" | "closed";
  order: string[]; players: Record<string, Player>;
  bots: { name: string; i: string; c: string; left: number }[];
  pickDeadline: number; drawn: number[]; phase: Phase;
  nextDrawAt: number; nextEventAt: number;
  claim: { type: Phase; who: string[]; at: number; ball: number } | null;
  banner: { title: string; sub: string; until: number } | null;
  lineW: string[]; bingoW: string[];
  prizes: Record<string, number>; penalties: Record<string, number>; coinsBefore: Record<string, number>;
  reacts: Record<string, { txt: string; t: number }>;
  createdAt: number; updatedAt: number;
}
interface Secret {
  round: number; bag: number[]; used: string[];
  bots: { cards: BotCard[] }[];
  pending: { b: number; c: number; n: number; due: number }[];
  botClaimAt: (number | null)[]; botClaimFor: (Phase | null)[];
}
interface Hand { round: number; offers: CardData[]; cards: CardData[]; marked: Record<string, number[]> }

const roomRef = (code: string) => db.doc(`rooms/${code}`);
const secretRef = (code: string) => db.doc(`rooms/${code}/secret/state`);
const handRef = (code: string, uid: string) => db.doc(`rooms/${code}/hands/${uid}`);
const userRef = (uid: string) => db.doc(`users/${uid}`);

const fail = (msg: string, code: "failed-precondition" | "invalid-argument" | "not-found" | "permission-denied" = "failed-precondition"): never => { throw new HttpsError(code, msg); };
const nameOf = (r: Room, id: string) => id.startsWith("b:") ? r.bots[+id.slice(2)]?.name || "un bot" : r.players[id]?.name || "alguien";
const namesOf = (r: Room, ids: string[]) => ids.map(id => nameOf(r, id)).join(" y ");
const pot = (cfg: Cfg) => cfg.players * cfg.cards * PRICE;

function validCfg(c: unknown): Cfg {
  const x = (c || {}) as Partial<Cfg>;
  const players = Math.round(Number(x.players)), cards = Math.round(Number(x.cards));
  if (!(players >= 2 && players <= 6)) fail("Elige entre 2 y 6 jugadores.", "invalid-argument");
  if (!(cards >= 1 && cards <= 5)) fail("Elige entre 1 y 5 cartones.", "invalid-argument");
  const speed = (["lento", "normal", "rapido"] as const).includes(x.speed as Speed) ? x.speed as Speed : "normal";
  return { players, cards, speed };
}
const cleanCode = (v: unknown) => String(v || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);

async function getUser(tx: Transaction | null, uid: string) {
  const s = tx ? await tx.get(userRef(uid)) : await userRef(uid).get();
  if (!s.exists) fail("Completa tu perfil antes de jugar.");
  return s.data() as { name: string; color: number; coins: number; room?: string };
}

// ---------- la función ----------
// Un procesador entero (con 256 MB solo daba una fracción) para que cada paso de la partida tarde menos.
export const mesa = onCall({ region: "europe-southwest1", memory: "512MiB", cpu: 1, concurrency: 40, maxInstances: 20, timeoutSeconds: 30 }, async req => {
  const uid = req.auth?.uid;
  if (!uid) fail("Inicia sesión para jugar con amigos.", "permission-denied");
  const tok = req.auth!.token as { email_verified?: boolean; firebase?: { sign_in_provider?: string } };
  if (!tok.email_verified && tok.firebase?.sign_in_provider !== "google.com") fail("Verifica tu correo antes de jugar online.", "permission-denied");
  const d = (req.data || {}) as Record<string, unknown>;
  const code = cleanCode(d.code);
  let out: Record<string, unknown> = {};
  switch (d.action) {
    case "create": out = await create(uid!, validCfg(d.cfg)); break;
    case "join": out = await join(uid!, code); break;
    case "leave": await leave(uid!, code); break;
    case "start": await start(uid!, code); break;
    case "pick": await pick(uid!, code, d.idx); break;
    case "tick": out = await tick(code); break;
    case "claim": out = await claim(uid!, code, d.type, d.marks); break;
    case "react": await react(uid!, code, d.txt); break;
    case "rematch": await rematch(uid!, code); break;
    default: fail("Acción desconocida.", "invalid-argument");
  }
  return { now: Date.now(), ...out };
});

// ---------- sala ----------
async function create(uid: string, cfg: Cfg) {
  const u = await getUser(null, uid);
  if (u.coins < cfg.cards * PRICE) fail(`Necesitas ${cfg.cards * PRICE} fichas para esta mesa.`);
  for (let tries = 0; tries < 12; tries++) {
    const code = Array.from({ length: 4 }, () => CODE_LETTERS[rnd(CODE_LETTERS.length)]).join("");
    const ok = await db.runTransaction(async tx => {
      const s = await tx.get(roomRef(code));
      if (s.exists && !["closed", "over"].includes((s.data() as Room).status)) return false;
      const now = Date.now();
      const room: Room = {
        code, hostUid: uid, round: 1, cfg, status: "lobby", order: [uid],
        players: { [uid]: { name: u.name, color: u.color, picked: false, left: false } },
        bots: [], pickDeadline: 0, drawn: [], phase: "linea", nextDrawAt: 0, nextEventAt: 0,
        claim: null, banner: null, lineW: [], bingoW: [], prizes: {}, penalties: {}, coinsBefore: {}, reacts: {},
        createdAt: now, updatedAt: now
      };
      tx.set(roomRef(code), room);
      tx.update(userRef(uid), { room: code });
      return true;
    });
    if (ok) return { code };
  }
  throw new HttpsError("unavailable", "No se ha podido crear la mesa. Vuelve a intentarlo.");
}

async function join(uid: string, code: string) {
  if (code.length !== 4) fail("El código tiene 4 letras.", "invalid-argument");
  await db.runTransaction(async tx => {
    const s = await tx.get(roomRef(code));
    if (!s.exists) fail("No hay ninguna mesa con ese código.", "not-found");
    const r = s.data() as Room;
    const u = await getUser(tx, uid);
    if (r.players[uid] && !["closed"].includes(r.status)) {
      // Ya estaba: vuelve a la mesa (por ejemplo, tras cerrar la app).
      tx.update(roomRef(code), { [`players.${uid}.left`]: false, updatedAt: Date.now() });
      tx.update(userRef(uid), { room: code });
      return;
    }
    if (r.status !== "lobby") fail("Esa partida ya ha empezado.");
    if (r.order.length >= r.cfg.players) fail("La mesa está llena.");
    if (u.coins < r.cfg.cards * PRICE) fail(`Necesitas ${r.cfg.cards * PRICE} fichas para esta mesa.`);
    tx.update(roomRef(code), {
      order: FieldValue.arrayUnion(uid),
      [`players.${uid}`]: { name: u.name, color: u.color, picked: false, left: false },
      updatedAt: Date.now()
    });
    tx.update(userRef(uid), { room: code });
  });
  return { code };
}

async function leave(uid: string, code: string) {
  if (!code) { await userRef(uid).update({ room: FieldValue.delete() }); return; }
  await db.runTransaction(async tx => {
    const s = await tx.get(roomRef(code));
    tx.update(userRef(uid), { room: FieldValue.delete() });
    if (!s.exists) return;
    const r = s.data() as Room;
    if (!r.players[uid]) return;
    const now = Date.now();
    if (r.status === "lobby" || r.status === "over") {
      if (uid === r.hostUid) {
        // Si se va quien creó la mesa antes de jugar (o al terminar), la mesa se cierra.
        tx.update(roomRef(code), { status: "closed", updatedAt: now });
        r.order.filter(x => x !== uid).forEach(x => tx.update(userRef(x), { room: FieldValue.delete() }));
      } else {
        tx.update(roomRef(code), { order: FieldValue.arrayRemove(uid), [`players.${uid}`]: FieldValue.delete(), updatedAt: now });
      }
    } else {
      // En plena partida, su sitio se queda (sus cartones siguen) por si vuelve.
      tx.update(roomRef(code), { [`players.${uid}.left`]: true, updatedAt: now });
    }
  });
}

async function start(uid: string, code: string) {
  await db.runTransaction(async tx => {
    const s = await tx.get(roomRef(code));
    if (!s.exists) fail("La mesa ya no existe.", "not-found");
    const r = s.data() as Room;
    if (r.hostUid !== uid) fail("Solo quien ha creado la mesa puede empezar.", "permission-denied");
    if (r.status !== "lobby") fail("La partida ya ha empezado.");
    if (r.order.length < 2) fail("Hace falta al menos otro jugador.");
    const users = await Promise.all(r.order.map(id => getUser(tx, id)));
    const poor = r.order.filter((_, i) => users[i].coins < r.cfg.cards * PRICE).map(id => r.players[id].name);
    if (poor.length) fail(`${poor.join(" y ")} no ${poor.length === 1 ? "tiene" : "tienen"} fichas suficientes.`);
    const used = new Set<string>(), now = Date.now();
    r.order.forEach(id => tx.set(handRef(code, id), { round: r.round, offers: deal(10, used), cards: [], marked: {} } as Hand));
    tx.set(secretRef(code), { round: r.round, bag: [], used: [...used], bots: [], pending: [], botClaimAt: [], botClaimFor: [] } as Secret);
    const players = { ...r.players }; Object.keys(players).forEach(k => players[k] = { ...players[k], picked: false });
    tx.update(roomRef(code), { status: "picking", players, pickDeadline: now + PICK_MS, nextEventAt: now + PICK_MS, updatedAt: now });
  });
}

async function pick(uid: string, code: string, idxRaw: unknown) {
  await db.runTransaction(async tx => {
    const [rs, ss, hs] = await Promise.all([tx.get(roomRef(code)), tx.get(secretRef(code)), tx.get(handRef(code, uid))]);
    if (!rs.exists || !hs.exists) fail("La mesa ya no existe.", "not-found");
    const r = rs.data() as Room, sec = ss.data() as Secret, h = hs.data() as Hand;
    if (r.status !== "picking") fail("Ya no se pueden elegir cartones.");
    if (r.players[uid]?.picked) return;
    const idx = Array.isArray(idxRaw) ? [...new Set(idxRaw.map(Number))].filter(i => i >= 0 && i < h.offers.length) : [];
    if (idx.length !== r.cfg.cards) fail(`Elige ${r.cfg.cards} cartones.`, "invalid-argument");
    const users = await readUsers(tx, r);
    tx.update(handRef(code, uid), { cards: idx.map(i => h.offers[i]) });
    r.players[uid] = { ...r.players[uid], picked: true };
    const handsPicked: Record<string, CardData[]> = { [uid]: idx.map(i => h.offers[i]) };
    if (r.order.every(id => r.players[id].picked)) begin(tx, r, sec, users, handsPicked);
    else tx.update(roomRef(code), { [`players.${uid}.picked`]: true, updatedAt: Date.now() });
  });
}

async function readUsers(tx: Transaction, r: Room) {
  const list = await Promise.all(r.order.map(id => getUser(tx, id)));
  return Object.fromEntries(r.order.map((id, i) => [id, list[i]]));
}

/** Empieza a jugar: cobra los cartones, sienta a los bots y prepara el bombo. */
function begin(tx: Transaction, r: Room, sec: Secret, users: Record<string, { coins: number }>, _picked: Record<string, CardData[]>) {
  const now = Date.now(), cost = r.cfg.cards * PRICE, used = new Set(sec.used);
  const free = Math.max(0, r.cfg.players - r.order.length);
  const bots = shuffle(BOTS.slice()).slice(0, free);
  const botCards = bots.map(() => ({ cards: deal(r.cfg.cards, used).map(c => ({ ...c, marked: [] as number[] })) }));
  const coinsBefore: Record<string, number> = {};
  r.order.forEach(id => {
    coinsBefore[id] = users[id].coins;
    tx.update(userRef(id), { coins: Math.max(0, users[id].coins - cost), "stats.games": FieldValue.increment(1) });
  });
  const players = { ...r.players }; Object.keys(players).forEach(k => players[k] = { ...players[k], picked: true });
  tx.set(secretRef(r.code), {
    round: r.round, bag: shuffle(Array.from({ length: 90 }, (_, i) => i + 1)), used: [...used], bots: botCards, pending: [],
    botClaimAt: bots.map(() => null), botClaimFor: bots.map(() => null)
  } as Secret);
  tx.update(roomRef(r.code), {
    status: "playing", players, bots: bots.map(b => ({ ...b, left: 5 })), drawn: [], phase: "linea", claim: null,
    banner: null, lineW: [], bingoW: [], prizes: {}, penalties: {}, coinsBefore,
    nextDrawAt: now + 3000 / FAST, nextEventAt: now + 3000 / FAST, updatedAt: now
  });
}

// ---------- el reloj de la partida ----------
async function tick(code: string) {
  const quick = await roomRef(code).get();
  if (!quick.exists) return {};
  const q = quick.data() as Room;
  if (!["picking", "playing"].includes(q.status)) return {};
  // El móvil avisa un poco antes de la hora; aquí se espera al momento exacto para que la bola salga puntual.
  const wait = q.nextEventAt - Date.now();
  if (wait > EARLY_MS) return {};
  if (wait > 0) await new Promise(res => setTimeout(res, wait));
  await db.runTransaction(async tx => {
    const [rs, ss] = await Promise.all([tx.get(roomRef(code)), tx.get(secretRef(code))]);
    const r = rs.data() as Room, sec = ss.data() as Secret, now = Date.now();
    if (now < r.nextEventAt - 40) return;
    if (r.status === "picking") {
      if (now < r.pickDeadline) return;
      // Se acabó el tiempo: elegimos al azar por quien no lo haya hecho.
      const users = await readUsers(tx, r);
      const hands = await Promise.all(r.order.map(id => tx.get(handRef(code, id))));
      hands.forEach((hs, i) => {
        const id = r.order[i], h = hs.data() as Hand;
        if (!r.players[id].picked) tx.update(handRef(code, id), { cards: shuffle([...Array(h.offers.length).keys()]).slice(0, r.cfg.cards).map(k => h.offers[k]) });
      });
      begin(tx, r, sec, users, {});
      return;
    }
    if (r.status !== "playing") return;
    const patch: Record<string, unknown> = {};
    // 1) Resolver lo cantado
    if (r.claim && now >= r.claim.at + CLAIM_MS) resolve(tx, r, sec, now, patch);
    if (r.status === "playing") {
      sec.pending = [];
      // 2) Los bots cantan
      sec.botClaimAt.forEach((t, b) => { if (t !== null && t <= now && sec.botClaimFor[b] === r.phase) { sec.botClaimAt[b] = null; addClaim(r, `b:${b}`, r.phase, now); } });
      // 3) Sacar bola; los bots la marcan en el acto y, si completan, cantan con su tiempo de reacción.
      if (!r.claim && now >= r.nextDrawAt) {
        const n = sec.bag.pop();
        if (n === undefined) { r.status = "over"; }
        else {
          r.drawn = [...r.drawn, n];
          sec.bots.forEach(bt => bt.cards.forEach(c => { if (c.grid.includes(n) && !c.marked.includes(n)) c.marked.push(n); }));
          botProgress(r, sec, now, [1100, 3300]);
          r.nextDrawAt = now + SPEED_MS[r.cfg.speed];
        }
      }
    }
    r.nextEventAt = nextEvent(r, sec);
    tx.set(secretRef(code), sec);
    tx.update(roomRef(code), {
      ...patch, status: r.status, drawn: r.drawn, phase: r.phase, claim: r.claim, banner: r.banner, bots: r.bots,
      lineW: r.lineW, bingoW: r.bingoW, prizes: r.prizes, nextDrawAt: r.nextDrawAt, nextEventAt: r.nextEventAt, updatedAt: now
    });
  });
  return {};
}

/** Actualiza lo que le falta a cada bot y, si completa, programa que cante. */
function botProgress(r: Room, sec: Secret, now: number, reaction: [number, number] = [300, 900]) {
  sec.bots.forEach((bt, b) => {
    const left = Math.min(...bt.cards.map(c => leftFor(c, new Set(c.marked), r.phase)));
    r.bots[b] = { ...r.bots[b], left };
    if (left === 0 && sec.botClaimFor[b] !== r.phase) { sec.botClaimFor[b] = r.phase; sec.botClaimAt[b] = now + between(reaction[0], reaction[1]) / FAST; }
  });
}

function nextEvent(r: Room, sec: Secret) {
  if (r.status !== "playing") return 0;
  const times = [r.claim ? r.claim.at + CLAIM_MS : r.nextDrawAt, ...sec.botClaimAt.filter((t): t is number => t !== null)];
  return Math.min(...times);
}

function addClaim(r: Room, who: string, type: Phase, now: number) {
  const label = type === "linea" ? "¡LÍNEA!" : "¡BINGO!";
  if (!r.claim) {
    r.claim = { type, who: [who], at: now, ball: r.drawn.length };
    r.banner = { title: label, sub: `La canta ${nameOf(r, who)} · el crupier comprueba…`, until: now + CLAIM_MS };
  } else if (r.claim.type === type && r.claim.ball === r.drawn.length && !r.claim.who.includes(who)) {
    r.claim.who.push(who);
    r.banner = { title: label, sub: `¡Y también ${nameOf(r, who)}! Se reparte el premio`, until: r.claim.at + CLAIM_MS };
  }
}

/** Paga lo cantado. Tras la línea se sigue a por el bingo; tras el bingo, se acaba. */
function resolve(tx: Transaction, r: Room, sec: Secret, now: number, _patch: Record<string, unknown>) {
  const { type, who } = r.claim!; r.claim = null;
  const prize = Math.round(pot(r.cfg) * SPLIT[type] / who.length);
  who.filter(id => !id.startsWith("b:")).forEach(id => {
    r.prizes[id] = (r.prizes[id] || 0) + prize;
    tx.update(userRef(id), { coins: FieldValue.increment(prize), [`stats.${type === "linea" ? "lines" : "bingos"}`]: FieldValue.increment(1) });
  });
  if (type === "linea") {
    r.lineW = who; r.phase = "bingo";
    r.banner = { title: "Línea correcta", sub: `Para ${namesOf(r, who)} (+${prize}) · ahora, a por el bingo`, until: now + 2400 / FAST };
    sec.botClaimFor = sec.botClaimFor.map(() => null); sec.botClaimAt = sec.botClaimAt.map(() => null);
    r.nextDrawAt = now + 2800 / FAST;
    botProgress(r, sec, now + 2800 / FAST);
  } else {
    r.bingoW = who; r.status = "over"; r.banner = null;
  }
}

// ---------- cantar ----------
async function claim(uid: string, code: string, typeRaw: unknown, marksRaw: unknown) {
  const type: Phase = typeRaw === "bingo" ? "bingo" : "linea";
  return db.runTransaction(async tx => {
    const [rs, ss, hs, us] = await Promise.all([tx.get(roomRef(code)), tx.get(secretRef(code)), tx.get(handRef(code, uid)), tx.get(userRef(uid))]);
    if (!rs.exists || !hs.exists) fail("La mesa ya no existe.", "not-found");
    const r = rs.data() as Room, sec = ss.data() as Secret, h = hs.data() as Hand, now = Date.now();
    if (r.status !== "playing") return { ok: true };
    if (r.phase !== type) return { ok: false, reason: "phase" };
    if (r.claim?.who.includes(uid)) return { ok: true };
    // Comprobación del crupier: solo cuentan los números ya salidos y que estén en tu cartón.
    const drawn = new Set(r.drawn), marks = (marksRaw || {}) as Record<string, unknown>;
    const valid = h.cards.some((c, ci) => {
      const m = new Set((Array.isArray(marks[ci]) ? marks[ci] as unknown[] : []).map(Number).filter(n => drawn.has(n) && c.grid.includes(n)));
      return leftFor(c, m, type) === 0;
    });
    if (!valid) {
      const coins = (us.data() as { coins: number }).coins;
      tx.update(userRef(uid), { coins: Math.max(0, coins - FALSE_PENALTY) });
      tx.update(roomRef(code), { [`penalties.${uid}`]: FieldValue.increment(FALSE_PENALTY), updatedAt: now });
      return { ok: false, reason: "false" };
    }
    // Una bola que ya está en camino no se saca mientras se comprueba.
    if (r.claim && (r.claim.type !== type || r.claim.ball !== r.drawn.length)) return { ok: true };
    addClaim(r, uid, type, now);
    r.nextEventAt = nextEvent(r, sec);
    tx.update(roomRef(code), { claim: r.claim, banner: r.banner, nextEventAt: r.nextEventAt, updatedAt: now });
    return { ok: true };
  });
}

async function react(uid: string, code: string, txtRaw: unknown) {
  const txt = String(txtRaw || "");
  if (!REACTS.includes(txt)) fail("Reacción no válida.", "invalid-argument");
  const ref: DocumentReference = roomRef(code);
  const s = await ref.get();
  if (!s.exists || !(s.data() as Room).players[uid]) fail("No estás en esta mesa.", "permission-denied");
  await ref.update({ [`reacts.${uid}`]: { txt, t: Date.now() } });
}

async function rematch(uid: string, code: string) {
  await db.runTransaction(async tx => {
    const s = await tx.get(roomRef(code));
    if (!s.exists) fail("La mesa ya no existe.", "not-found");
    const r = s.data() as Room;
    if (r.hostUid !== uid) fail("Solo quien ha creado la mesa puede empezar otra.", "permission-denied");
    if (r.status !== "over") fail("La partida aún no ha terminado.");
    const order = r.order.filter(id => !r.players[id].left);
    const players: Record<string, Player> = {};
    order.forEach(id => players[id] = { ...r.players[id], picked: false, left: false });
    r.order.filter(id => !order.includes(id)).forEach(id => tx.update(userRef(id), { room: FieldValue.delete() }));
    tx.update(roomRef(code), {
      status: "lobby", round: r.round + 1, order, players, bots: [], drawn: [], phase: "linea", claim: null, banner: null,
      lineW: [], bingoW: [], prizes: {}, penalties: {}, coinsBefore: {}, reacts: {}, nextDrawAt: 0, nextEventAt: 0, updatedAt: Date.now()
    });
  });
}
