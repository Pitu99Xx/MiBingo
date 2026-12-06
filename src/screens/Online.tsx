import { useEffect, useMemo, useRef, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "../firebase";
import { Avatar, CardView } from "../components";
import { cardFromData } from "../game/cards";
import { AV_COLORS, PRICE } from "../game/rules";
import { Game, GameResult } from "../game/engine";
import { Profile } from "../lib/profile";
import { toast } from "../lib/toast";
import { beep, coinSound, fanfare, rattle, sadTrombone, say, vibe } from "../lib/sound";
import { centerOf, coinFx, confetti } from "../lib/fx";
import { api, onlineError, serverNow } from "../online/api";
import { OnlineTable } from "../online/table";
import { Hand, OnlineCfg, REACTIONS, Room } from "../online/types";
import { GameScreen, GameVisuals } from "./GameScreen";

/* ---------- Crear mesa ---------- */
export function CreateRoom({ coins, onBack, onCreated }: { coins: number; onBack: () => void; onCreated: (code: string) => void }) {
  const [cfg, setCfg] = useState<OnlineCfg>({ players: 4, cards: 3, speed: "normal" });
  const [busy, setBusy] = useState(false);
  const cost = cfg.cards * PRICE, potV = cfg.players * cfg.cards * PRICE, ok = coins >= cost;
  const step = (k: "players" | "cards", d: number, min: number, max: number) => { setCfg({ ...cfg, [k]: Math.max(min, Math.min(max, cfg[k] + d)) }); beep(500, .04); };
  async function create() {
    setBusy(true);
    try { const r = await api.create(cfg); if (r.code) onCreated(r.code); }
    catch (e) { toast(onlineError(e)); setBusy(false); }
  }
  return (
    <section className="screen">
      <div className="topbar"><button className="back" aria-label="Volver" type="button" onClick={onBack}>‹</button><h2>Crear mesa</h2></div>
      <div className="pad" style={{ paddingTop: 6 }}>
        <div className="field"><div><b>Jugadores en la mesa</b><small>Contándote a ti, de 2 a 6</small></div>
          <div className="stepper"><button type="button" aria-label="Menos" onClick={() => step("players", -1, 2, 6)}>−</button><output>{cfg.players}</output><button type="button" aria-label="Más" onClick={() => step("players", 1, 2, 6)}>+</button></div></div>
        <div className="field"><div><b>Cartones por jugador</b><small>{PRICE} fichas cada uno</small></div>
          <div className="stepper"><button type="button" aria-label="Menos" onClick={() => step("cards", -1, 1, 5)}>−</button><output>{cfg.cards}</output><button type="button" aria-label="Más" onClick={() => step("cards", 1, 1, 5)}>+</button></div></div>
        <div className="field col"><b>Velocidad del crupier</b>
          <div className="seg">{([["lento", "Tranquilo"], ["normal", "Normal"], ["rapido", "Rápido"]] as const).map(([v, l]) => <button key={v} type="button" className={cfg.speed === v ? "on" : ""} onClick={() => setCfg({ ...cfg, speed: v })}>{l}</button>)}</div></div>
        <div className="bill">
          <div><span>Bote</span><b>{potV} fichas</b></div>
          <div><span>Línea · Bingo</span><b className="pos">{Math.round(potV * .3)} · {Math.round(potV * .7)}</b></div>
          <div><span>Cada jugador paga</span><b className={ok ? "" : "neg"}>{cost}</b></div>
          <div><span>Si no se llena</span><b>{cfg.players > 2 ? `hasta ${cfg.players - 2} bots` : "sin bots"}</b></div>
        </div>
        <button className="btn cyan" type="button" disabled={!ok || busy} onClick={create}>{ok ? (busy ? "Creando…" : "Crear y conseguir código") : `Te faltan ${cost - coins} fichas`}</button>
        <p className="small">Podrás empezar en cuanto entre al menos otra persona. Los sitios libres los ocupan bots.</p>
      </div>
    </section>
  );
}

/* ---------- Mesa online: sala, cartones y partida ---------- */
export function OnlineRoom({ code, uid, profile, onExit, onBankrupt }: {
  code: string; uid: string; profile: Profile; onExit: () => void; onBankrupt: () => void;
}) {
  const [room, setRoom] = useState<Room | null | undefined>(undefined);
  const [hand, setHand] = useState<Hand | null>(null);
  const [, force] = useState(0);
  const tableRef = useRef<OnlineTable | null>(null);
  const visuals = useRef<GameVisuals | null>(null);

  useEffect(() => onSnapshot(doc(db, "rooms", code), s => setRoom(s.exists() ? (s.data() as Room) : null), () => setRoom(null)), [code]);
  useEffect(() => onSnapshot(doc(db, "rooms", code, "hands", uid), s => setHand(s.exists() ? (s.data() as Hand) : null), () => setHand(null)), [code, uid]);

  // La mesa se adapta a lo que manda el servidor; las marcas se conservan.
  const round = room?.round ?? 0;
  const table = useMemo(() => {
    if (!room || !["playing", "over"].includes(room.status)) { tableRef.current = null; return null; }
    if (!tableRef.current || tableRef.current.room.round !== room.round) tableRef.current = new OnlineTable(uid, room, hand, () => force(x => x + 1));
    else tableRef.current.update(room);
    if (hand && hand.round === room.round && tableRef.current.me.length !== hand.cards.length) tableRef.current.setHand(hand);
    return tableRef.current;
  }, [room, hand, uid]);
  void round;

  // El reloj: un solo móvil (el primero de la mesa que siga conectado) avisa al servidor un poco
  // antes de la hora y el servidor espera al momento exacto. Los demás solo avisan si el primero falla.
  useEffect(() => {
    if (!room || !["picking", "playing"].includes(room.status) || !room.nextEventAt) return;
    const leader = room.order.find(id => !room.players[id]?.left) === uid;
    const due = room.nextEventAt - serverNow();
    const wait = Math.max(0, Math.min(15000, leader ? due - 600 : due + 1200 + Math.random() * 600));
    const tick = () => { api.tick(code).catch(() => {}); };
    const t = window.setTimeout(tick, wait);
    // Segundo aviso por si el primero llegó antes de tiempo o se perdió (si ya está hecho, no cuesta nada).
    const t2 = window.setTimeout(tick, Math.max(0, due) + (leader ? 400 : 3500));
    return () => { clearTimeout(t); clearTimeout(t2); };
  }, [room, code, uid]);

  // Repintado suave para la cuenta atrás, el bombo y los carteles.
  useEffect(() => {
    if (!room || !["picking", "playing"].includes(room.status)) return;
    const i = window.setInterval(() => force(x => x + 1), 300);
    return () => clearInterval(i);
  }, [room?.status]);

  // Sonidos y efectos según lo que pase en la mesa.
  const seen = useRef({ drawn: 0, claim: "", line: "", over: false, reacts: {} as Record<string, number>, spin: 0 });
  useEffect(() => {
    if (!room || !table) return;
    const s = seen.current;
    if (room.drawn.length > s.drawn && room.drawn.length) {
      const n = room.drawn[room.drawn.length - 1];
      visuals.current?.talk(say(OnlineTableText(n)));
      beep(880, .06, "triangle"); beep(1180, .05, "triangle", .07, .07);
    }
    s.drawn = room.drawn.length;
    const ck = room.claim ? room.claim.type + room.claim.who.join() : "";
    if (ck && ck !== s.claim) visuals.current?.talk(say(room.claim!.type === "linea" ? "¡Línea! Comprobamos" : "¡Bingo! Comprobamos"));
    s.claim = ck;
    const lk = room.lineW.join();
    if (lk && lk !== s.line && room.lineW.includes(uid)) {
      const from = centerOf(document.querySelector(".seat.me"));
      coinFx(12, "gather", from); coinSound(10); fanfare(); confetti(70, .3); vibe([60, 40, 120]); visuals.current?.happy();
    }
    s.line = lk;
    Object.entries(room.reacts || {}).forEach(([k, v]) => {
      if (v.t > (s.reacts[k] || 0)) { s.reacts[k] = v.t; if (serverNow() - v.t < 4000) visuals.current?.bubble(k === uid ? "me" : k, v.txt); }
    });
    if (room.status === "over" && !s.over) {
      s.over = true;
      if (room.bingoW.includes(uid)) { confetti(180, .2); window.setTimeout(() => confetti(120, .35), 600); coinFx(26, "rain"); fanfare(); coinSound(14); }
      else sadTrombone();
    }
    if (room.status !== "over") s.over = false;
  }, [room, table, uid]);
  useEffect(() => { if (table?.spinning && seen.current.spin !== room?.nextDrawAt) { seen.current.spin = room?.nextDrawAt || 0; rattle(); } });

  async function leave() { try { await api.leave(code); } catch { /* sin conexión: se sale igual */ } onExit(); }

  if (room === undefined) return <div className="splash"><p className="small">Entrando en la mesa {code}…</p></div>;
  if (room === null || room.status === "closed" || !room.players[uid]) {
    return (
      <section className="screen"><div className="pad" style={{ paddingTop: 60, textAlign: "center" }}>
        <h2 style={{ fontSize: 28 }}>La mesa se ha cerrado</h2>
        <p className="small">Quien la creó ha salido o ya no estás en ella.</p>
        <button className="btn gold" type="button" onClick={leave}>Volver al inicio</button>
      </div></section>
    );
  }
  if (room.status === "lobby") return <Lobby room={room} uid={uid} onLeave={leave} />;
  if (room.status === "picking") return <OnlinePick room={room} uid={uid} hand={hand} />;
  if (!table) return null;

  const result: (GameResult & { coinsAfter: number }) | null = room.status === "over" ? (() => {
    const drawn = new Set(room.drawn); let mine = 0; const missed: number[] = [];
    table.me.forEach(c => c.nums.forEach(n => { if (drawn.has(n)) { mine++; if (!c.marked.has(n)) missed.push(n); } }));
    return {
      bingo: room.bingoW.includes(uid), line: room.lineW.includes(uid),
      lineW: room.lineW.length ? table.namesOf(room.lineW) : "nadie", bingoW: room.bingoW.length ? table.namesOf(room.bingoW) : "",
      drawn: room.drawn.length, lastN: table.lastBall(), att: mine ? Math.round(100 * (mine - missed.length) / mine) : 100,
      marked: mine - missed.length, missed: missed.sort((a, b) => a - b), cost: room.cfg.cards * PRICE,
      prizes: room.prizes[uid] || 0, penalty: room.penalties?.[uid] || 0, falseClaims: 0,
      coinsBefore: room.coinsBefore?.[uid] ?? profile.coins, coinsAfter: profile.coins
    };
  })() : null;
  const host = room.hostUid === uid;

  return (
    <GameScreen game={table} version={Date.now()} coins={profile.coins} playerName={profile.name} playerColor={profile.color} result={result}
      onPause={() => {}} onResume={() => {}} onExit={leave} onAbandon={leave} onSettings={() => {}}
      onAgain={() => { api.rematch(code).catch(e => toast(onlineError(e))); }} onMenu={leave} onBankrupt={onBankrupt}
      bindVisuals={v => { visuals.current = v; }}
      online={{
        reactions: REACTIONS.slice(0, 4), onReact: t => { api.react(code, t).catch(() => {}); },
        againLabel: host ? "Otra partida en esta mesa" : null,
        waitingText: `${room.players[room.hostUid]?.name || "Quien creó la mesa"} puede empezar otra partida con la misma mesa.`
      }} />
  );
}
function OnlineTableText(n: number) { return Game.callTexts(n).spoken; }

/* ---------- Sala de espera ---------- */
function Lobby({ room, uid, onLeave }: { room: Room; uid: string; onLeave: () => void }) {
  const [busy, setBusy] = useState(false);
  const host = room.hostUid === uid, humans = room.order.length, free = room.cfg.players - humans;
  async function share() {
    const text = `¡Juega al bingo conmigo en MiBingo! Entra en ${location.origin} y usa el código ${room.code}`;
    try {
      if (navigator.share) { await navigator.share({ title: "MiBingo", text }); return; }
      await navigator.clipboard.writeText(text); toast("Invitación copiada. Pégala en WhatsApp.");
    } catch { toast(`Código: ${room.code}`); }
  }
  async function start() {
    setBusy(true);
    try { await api.start(room.code); } catch (e) { toast(onlineError(e)); }
    setBusy(false);
  }
  return (
    <section className="screen">
      <div className="topbar"><button className="back" aria-label="Salir de la mesa" type="button" onClick={onLeave}>‹</button><h2>{host ? "Tu mesa" : "Mesa de " + room.players[room.hostUid]?.name}</h2></div>
      <div className="pad" style={{ paddingTop: 6 }}>
        <div className="bigcode"><small>Código de la mesa</small><b>{room.code}</b><button type="button" onClick={share}>Invitar</button></div>
        <p className="small" style={{ textAlign: "center" }}>{room.cfg.players} jugadores · {room.cfg.cards} {room.cfg.cards === 1 ? "cartón" : "cartones"} cada uno · {room.cfg.cards * PRICE} fichas · velocidad {({ lento: "tranquila", normal: "normal", rapido: "rápida" })[room.cfg.speed]}</p>
        <div className="seats">
          {room.order.map(id => {
            const p = room.players[id];
            return (
              <div className="seatrow" key={id}>
                <Avatar name={p.name} color={AV_COLORS[p.color] || AV_COLORS[0]} />
                <div><b>{p.name}{id === uid ? " (tú)" : ""}</b><small>{id === room.hostUid ? "Ha creado la mesa" : "Se ha unido con el código"}</small></div>
                {id === room.hostUid ? <span className="tag host">anfitrión</span> : <span className="tag on"><span className="dot" /> en línea</span>}
              </div>
            );
          })}
          {Array.from({ length: free }, (_, i) => (
            <div className="seatrow empty" key={"f" + i}><div className="avatar">?</div><div><b>Sitio libre</b><small>Si no llega nadie, jugará un bot</small></div><span className="tag bot">bot</span></div>
          ))}
        </div>
        {host ? (
          <>
            <button className="btn primary" type="button" disabled={humans < 2 || busy} onClick={start}>
              {humans < 2 ? "Esperando a 1 jugador más" : free ? `Empezar (${free} ${free === 1 ? "bot completa" : "bots completan"} la mesa)` : "Empezar partida"}
            </button>
            {humans < 2 && <div className="waiting"><span className="dot" />Comparte el código: puedes empezar en cuanto entre alguien.</div>}
          </>
        ) : <div className="waiting"><span className="dot" />Esperando a que {room.players[room.hostUid]?.name} empiece la partida…</div>}
      </div>
    </section>
  );
}

/* ---------- Elegir cartones (solo tuyos) ---------- */
function OnlinePick({ room, uid, hand }: { room: Room; uid: string; hand: Hand | null }) {
  const [sel, setSel] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const n = room.cfg.cards, left = Math.max(0, Math.ceil((room.pickDeadline - serverNow()) / 1000));
  const me = room.players[uid];
  const offers = useMemo(() => (hand?.round === room.round ? hand.offers : []).map(c => cardFromData({ ...c, marked: [], missed: [] })), [hand, room.round]);
  function toggle(i: number) {
    if (sel.includes(i)) setSel(sel.filter(x => x !== i));
    else if (sel.length < n) { setSel([...sel, i]); beep(720, .05); }
    else toast(`Ya tienes ${n}. Quita uno para cambiarlo.`);
  }
  async function confirm() {
    setBusy(true);
    try { await api.pick(room.code, sel); } catch (e) { toast(onlineError(e)); setBusy(false); }
  }
  if (me?.picked) {
    return (
      <section className="screen">
        <div className="topbar"><h2>¡Listo!</h2><span className={"count" + (left <= 10 ? " low" : "")}>{left}</span></div>
        <div className="pad" style={{ paddingTop: 6 }}>
          <p className="small">Tus cartones están reservados. Esperando al resto de la mesa…</p>
          <div className="seats">
            {room.order.map(id => (
              <div className="seatrow" key={id}>
                <Avatar name={room.players[id].name} color={AV_COLORS[room.players[id].color] || AV_COLORS[0]} />
                <div><b>{room.players[id].name}{id === uid ? " (tú)" : ""}</b><small>{room.players[id].picked ? "Ya ha elegido" : "Eligiendo cartones…"}</small></div>
                <span className={"tag " + (room.players[id].picked ? "on" : "bot")}>{room.players[id].picked ? "listo" : "eligiendo"}</span>
              </div>
            ))}
          </div>
          <p className="small">Si se acaba el tiempo, se eligen al azar por quien no haya terminado.</p>
        </div>
      </section>
    );
  }
  return (
    <section className="screen" style={{ overflow: "hidden" }}>
      <div className="topbar"><h2>{n === 1 ? "Elige 1 cartón" : `Elige ${n} cartones`}</h2><span className={"count" + (left <= 10 ? " low" : "")}>{left}</span></div>
      <div className="pick-head"><p>Estos 10 cartones son solo tuyos: nadie más en la mesa los tiene.</p></div>
      <div className="pick-list">
        {offers.length === 0 && <p className="small" style={{ textAlign: "center", padding: 20 }}>Repartiendo cartones…</p>}
        {offers.map((c, i) => (
          <div key={i} className={"pick" + (sel.includes(i) ? " on" : "")} role="button" tabIndex={0} aria-pressed={sel.includes(i)}
            onClick={() => toggle(i)} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(i); } }}>
            <span className="tick">✓</span><CardView card={c} />
          </div>
        ))}
      </div>
      <div className="foot">
        <div className="pay"><span>Pagas <b>{n * PRICE}</b> al empezar</span><span>Quedan <b>{left} s</b></span></div>
        <button className="btn primary" type="button" disabled={sel.length !== n || busy} onClick={confirm}>{sel.length === n ? "Confirmar mis cartones" : `Faltan ${n - sel.length}`}</button>
      </div>
    </section>
  );
}
