// Panneau : Carte / Assistant (chat façon LLM) / Alertes.
// - Assistant : un seul moteur (POST /api/paris/chat). Mistral comprend la demande, le calculateur PRIM
//   donne les trajets (tracés réels, temps réel), l'historique ClickHouse leur fiabilité (arrivée au pire q90).
//   Texte et cartes viennent des mêmes données. Validation humaine signée (POST /api/paris/trip/approve),
//   puis la carte suit la rame à prendre.
// - Alertes : Info trafic PRIM de toutes les lignes en un appel (GET /api/alerts), résumé Mistral
//   (GET /api/alerts/summary), clic sur une ligne → surlignée sur la carte.
import type * as maplibregl from 'maplibre-gl';
import type { Board, Transport } from './transport';
import { boundsOf, mapPadding } from './layout';

type Role = 'user' | 'assistant';
const $ = (s: string) => document.querySelector(s) as HTMLElement;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function setupTabs(onShow: (tab: string) => void) {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('.tabs [data-tab]')];
  const show = (tab: string) => {
    for (const b of buttons) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    for (const id of ['carte', 'chat', 'alertes']) ($(`#tab-${id}`) as HTMLElement).hidden = id !== tab;
    $('#panel').classList.toggle('chat-mode', tab === 'chat');
    if (tab === 'chat') ($('#chat-q') as HTMLTextAreaElement).focus();
    onShow(tab);
  };
  for (const b of buttons) b.addEventListener('click', () => show(b.dataset.tab!));
}

/** Markdown léger : **gras**, listes « - » / « 1. », paragraphes. */
function markdown(text: string) {
  const html = esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*(?!\s)(.+?)\*/g, '$1<em>$2</em>');
  const out: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  for (const line of html.split('\n')) {
    const ul = line.match(/^\s*[-•]\s+(.*)/), ol = line.match(/^\s*\d+[.)]\s+(.*)/);
    const kind = ul ? 'ul' : ol ? 'ol' : null;
    if (kind !== list) { if (list) out.push(`</${list}>`); if (kind) out.push(`<${kind}>`); list = kind; }
    if (kind) out.push(`<li>${(ul ?? ol)![1]}</li>`);
    else if (line.trim()) out.push(`<p>${line}</p>`);
  }
  if (list) out.push(`</${list}>`);
  return out.join('');
}

interface Stop { id: string; name: string; coord: [number, number] | null }
interface Reliability { kind: 'delay' | 'headway'; q50: number; q90: number; spread: number; samples: number; window: string }
interface PtLeg { type: 'pt'; mode: string; line: string; line_id: string | null; color: string; direction: string; from: Stop; to: Stop;
  departure: number; arrival: number; coords: [number, number][]; reliability?: Reliability }
interface WalkLeg { type: 'walk'; duration: number; coords: [number, number][] }
interface TripOption { title: string; tags: string[]; departure: number; arrival: number; arrival_q90: number; margin: number;
  transfers: number; walking: number; legs: (PtLeg | WalkLeg)[]; reliability_unknown: string[] }
interface TripPlan { options: TripOption[]; recommended: number; justification: string; reliability_note: string;
  approval_token: string; origin_name: string; destination_name: string }
interface ChatReply { answer: string; trip: TripPlan | null; lines: string[] }

const hhmm = (t: number) => new Date(t * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }).replace(':', 'h');
const walkText = (s: number) => (s < 30 ? 'sans marche' : `${Math.max(1, Math.round(s / 60))} min à pied`);

export function setupChat(map: maplibregl.Map, transport: Transport) {
  const log = $('#chat-log');
  const welcome = $('#chat-welcome');
  const q = $('#chat-q') as HTMLTextAreaElement;
  const send = $('#chat-send') as HTMLButtonElement;
  const status = $('#chat-status');
  const defaultStatus = status.textContent ?? '';
  const history: { role: Role; content: string }[] = [];

  const row = (role: Role) => {
    welcome.hidden = true;
    const el = document.createElement('div');
    el.className = `msg ${role}`;
    if (role === 'assistant') el.innerHTML = '<div class="avatar">✦</div><div class="body"></div>';
    log.append(el);
    return { el, body: (role === 'assistant' ? el.querySelector('.body') : el) as HTMLElement };
  };
  const scroll = () => log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });

  /** Trajet sur la carte : tracés réels PRIM, couleur de chaque ligne, marche en pointillés. */
  const drawRoute = (opt: TripOption | null) => {
    const features: GeoJSON.Feature[] = (opt?.legs ?? []).filter((l) => l.coords.length >= 2).map((l) => ({
      type: 'Feature', geometry: { type: 'LineString', coordinates: l.coords },
      properties: { color: l.type === 'pt' ? l.color : '#5b6475', walk: l.type === 'walk' } }));
    const data: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features };
    const src = map.getSource('chat-route') as maplibregl.GeoJSONSource | undefined;
    if (!src) {
      map.addSource('chat-route', { type: 'geojson', data });
      map.addLayer({ id: 'chat-route-casing', type: 'line', source: 'chat-route', filter: ['!', ['get', 'walk']],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': 12 } });
      map.addLayer({ id: 'chat-route', type: 'line', source: 'chat-route', filter: ['!', ['get', 'walk']],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 7 } });
      map.addLayer({ id: 'chat-route-walk', type: 'line', source: 'chat-route', filter: ['get', 'walk'],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-dasharray': [0.6, 1.6] } });
    } else src.setData(data);
    const bounds = opt ? boundsOf(opt.legs.flatMap((l) => l.coords)) : null;
    if (bounds) map.fitBounds(bounds, { padding: mapPadding(60), pitch: 45, duration: 1400, maxZoom: 16 });
  };

  const linePills = (o: TripOption) => o.legs.filter((l): l is PtLeg => l.type === 'pt')
    .map((l) => `<span class="pill" style="background:${esc(l.color)}" title="${esc(l.direction)}">${esc(l.line)}</span>`).join('<span class="sep">›</span>');

  const reliabilityText = (o: TripOption) => {
    const parts = o.legs.filter((l): l is PtLeg => l.type === 'pt' && !!l.reliability).map((l) => {
      const r = l.reliability!;
      return r.kind === 'delay'
        ? `${esc(l.line)} : retard médian ${Math.round(r.q50 / 60)} min, q90 ${Math.round(r.q90 / 60)} min`
        : `${esc(l.line)} : un passage toutes les ${Math.round(r.q50 / 60)} min (q90 ${Math.round(r.q90 / 60)} min)`;
    });
    if (o.reliability_unknown.length) parts.push(`${o.reliability_unknown.map(esc).join(', ')} : pas d’historique`);
    return parts.join(' · ');
  };

  const tripBlock = (plan: TripPlan, parent: HTMLElement) => {
    let selected = plan.recommended;
    const box = document.createElement('div');
    box.className = 'trips';
    const rec = plan.options[plan.recommended];
    box.innerHTML = `<div class="trips-head">Trajets PRIM · ${esc(plan.origin_name)} → ${esc(plan.destination_name)}</div>
      <p class="trips-sum">Arrivée prévue <strong>${hhmm(rec.arrival)}</strong>, au pire <strong>${hhmm(rec.arrival_q90)}</strong>.</p>`;
    const cards = plan.options.map((o, i) => {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = `trip${i === selected ? ' sel' : ''}`;
      c.innerHTML = `<div class="trip-top"><span>${esc(o.title)}</span>${i === plan.recommended ? '<span class="tag">⭐ Recommandé</span>' : ''}</div>
        <div class="trip-meta">${hhmm(o.departure)} → ${hhmm(o.arrival)} · au pire ${hhmm(o.arrival_q90)} · ${o.transfers} corresp. · ${walkText(o.walking)}</div>
        <div class="trip-lines">${linePills(o)}</div>
        <div class="trip-rel">${reliabilityText(o)}</div>`;
      c.addEventListener('click', () => { selected = i; cards.forEach((x, j) => x.classList.toggle('sel', j === i)); drawRoute(o); });
      return c;
    });
    box.append(...cards);
    const why = document.createElement('p');
    why.className = 'trips-why';
    why.textContent = plan.justification;
    const actions = document.createElement('div');
    actions.className = 'trip-actions';
    actions.innerHTML = '<button type="button" class="ok">✅ Valider et suivre ma rame</button><button type="button" class="ko">Refuser</button>';
    const note = document.createElement('p');
    note.className = 'trips-note';
    note.textContent = `${plan.reliability_note} Rien ne démarre sans ta validation.`;
    box.append(why, actions, note);
    const decide = async (yes: boolean) => {
      const buttons = [...actions.querySelectorAll('button')] as HTMLButtonElement[];
      buttons.forEach((b) => (b.disabled = true));
      const done = document.createElement('p');
      done.className = 'trips-done';
      try {
        const res = await fetch('/api/paris/trip/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: plan.approval_token, option: selected, approved: yes }) });
        const data = res.ok ? ((await res.json()) as { status?: string; error?: string; board?: Board }) : { error: 'Serveur indisponible.' };
        if (data.error || (yes && !data.board)) {
          done.textContent = data.error ?? 'Validation impossible.';
          buttons.forEach((b) => (b.disabled = false));
        } else if (!yes) {
          done.textContent = 'Trajet refusé, rien n’a été lancé.';
          drawRoute(null);
        } else {
          done.textContent = 'Trajet validé. Je cherche ta rame sur la carte…';
          box.append(done);
          scroll();
          done.textContent = `Trajet validé. ${await transport.followJourney(data.board!)}`;
        }
      } catch {
        done.textContent = 'Validation impossible, serveur indisponible.';
        buttons.forEach((b) => (b.disabled = false));
      }
      if (!done.isConnected) box.append(done);
      scroll();
    };
    (actions.querySelector('.ok') as HTMLButtonElement).onclick = () => void decide(true);
    (actions.querySelector('.ko') as HTMLButtonElement).onclick = () => void decide(false);
    parent.append(box);
    transport.clearHighlight();
    drawRoute(plan.options[selected]);
  };

  const submit = async () => {
    const content = q.value.trim();
    if (!content || send.disabled) return;
    const user = { role: 'user' as Role, content };
    row('user').body.textContent = content;
    q.value = '';
    q.style.height = '';
    send.disabled = true;
    status.textContent = 'L’agent réfléchit…';
    const { body } = row('assistant');
    body.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
    scroll();
    try {
      const res = await fetch('/api/paris/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([...history.slice(-6), user]) });
      if (!res.ok) throw new Error(String(res.status));
      const reply = (await res.json()) as ChatReply;
      const answer = String(reply.answer ?? '');
      history.push(user, { role: 'assistant', content: answer.slice(0, 3000) || '…' });
      body.innerHTML = markdown(answer);
      if (reply.trip?.options?.length) tripBlock(reply.trip, body);
      else if (reply.lines?.length) {
        // Pas de trajet : on surligne sur la carte les lignes dont parle la réponse
        drawRoute(null);
        transport.highlightLines(reply.lines);
      }
      if (!body.innerHTML) body.innerHTML = '<p>Je n’ai pas pu répondre pour le moment. Réessaie dans un instant.</p>';
    } catch {
      body.innerHTML = '<p>L’assistant est momentanément indisponible. Réessaie dans un instant.</p>';
    }
    status.textContent = defaultStatus;
    send.disabled = false;
    scroll();
  };

  $('#chat-form').addEventListener('submit', (e) => { e.preventDefault(); void submit(); });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit(); }
  });
  q.addEventListener('input', () => { q.style.height = ''; q.style.height = `${Math.min(140, q.scrollHeight)}px`; });
  for (const b of document.querySelectorAll<HTMLButtonElement>('#chat-welcome .prompts button')) {
    b.addEventListener('click', () => { q.value = b.textContent ?? ''; void submit(); });
  }
  $('#chat-new').addEventListener('click', () => {
    history.length = 0;
    log.replaceChildren(welcome);
    welcome.hidden = false;
    drawRoute(null);
    transport.clearHighlight();
    status.textContent = defaultStatus;
    q.focus();
  });
}

// ---------------- Alertes : Info trafic de toutes les lignes ferrées et tram ----------------
interface AlertItem { text: string; kind: 'sev' | 'work' | 'access' | 'info'; label: string; effect: string }
interface LineAlerts { id: string; line: string; mode: string; color: string; alerts: AlertItem[]; available: boolean }
const MODE_ORDER: Record<string, number> = { metro: 0, rail: 1, tram: 2 };
const MODE_LABEL: Record<string, string> = { metro: 'Métro', rail: 'RER / Train', tram: 'Tram' };
const KIND_ORDER: Record<string, number> = { sev: 0, work: 1, info: 2, access: 3 };

export function setupAlerts(transport: Transport) {
  const list = $('#alerts-list');
  const status = $('#alerts-status');
  const count = $('#alert-count');
  let loading = false;
  let loadedAt = 0;
  let summaryRequest = 0;

  const worst = (r: LineAlerts) => Math.min(4, ...r.alerts.map((a) => KIND_ORDER[a.kind] ?? 2));

  const render = (lines: LineAlerts[]) => {
    const withAlerts = lines.filter((r) => r.alerts.length);
    const calm = lines.filter((r) => !r.alerts.length && r.available);
    const unknown = lines.filter((r) => !r.alerts.length && !r.available);
    const severe = withAlerts.filter((r) => r.alerts.some((a) => a.kind === 'sev')).length;
    const works = withAlerts.filter((r) => r.alerts.some((a) => a.kind === 'work')).length;
    const flagged = withAlerts.filter((r) => r.alerts.some((a) => a.kind === 'sev' || a.kind === 'work')).length;
    count.textContent = String(flagged);
    count.hidden = !flagged;
    list.replaceChildren();
    const summary = document.createElement('div');
    summary.className = 'alerts-summary';
    summary.innerHTML = `<div class="${severe ? 'hot' : ''}"><b>${severe}</b><span>lignes perturbées</span></div><div><b>${works}</b><span>lignes en travaux</span></div><div><b>${calm.length + withAlerts.length - flagged}</b><span>trafic normal</span></div>`;
    const ai = document.createElement('div');
    ai.className = 'alerts-ai';
    ai.innerHTML = '<span class="label">✦ Résumé Mistral</span><p class="small muted">Analyse des perturbations en cours…</p>';
    list.append(summary, ai);
    void loadSummary(ai);
    const sorted = [...withAlerts].sort((a, b) => worst(a) - worst(b) || MODE_ORDER[a.mode] - MODE_ORDER[b.mode]
      || a.line.localeCompare(b.line, 'fr', { numeric: true }));
    for (const r of sorted) {
      const card = document.createElement('details');
      card.className = 'alert-card';
      card.open = r.alerts.some((a) => a.kind === 'sev');
      const sum = document.createElement('summary');
      const access = r.alerts.filter((a) => a.kind === 'access').length;
      const main = r.alerts.length - access;
      sum.innerHTML = `<span class="pill" style="background:${esc(r.color)}">${esc(r.line)}</span><span class="name">${MODE_LABEL[r.mode] ?? ''} ${esc(r.line)}</span>`
        + `<span class="n" title="${main} perturbation(s) ou travaux, ${access} info(s) accessibilité">${main || '♿ ' + access}</span>`;
      const show = document.createElement('button');
      show.type = 'button';
      show.className = 'linkish map-link';
      show.textContent = '⌖ Voir la ligne sur la carte';
      show.addEventListener('click', () => {
        if (!transport.highlightLines([r.id])) status.textContent = `Tracé de la ligne ${r.line} indisponible.`;
      });
      card.append(sum, show);
      for (const a of r.alerts) {
        const item = document.createElement('div');
        item.className = `alert-item ${a.kind}`;
        item.innerHTML = `<span class="kind">${esc(a.label)}</span><p>${esc(a.text)}</p>`;
        card.append(item);
      }
      // Cliquer sur l'en-tête de la carte surligne aussi la ligne
      sum.addEventListener('click', () => { if (!card.open) transport.highlightLines([r.id]); });
      list.append(card);
    }
    if (calm.length) {
      const ok = document.createElement('div');
      ok.className = 'ok-lines';
      ok.innerHTML = `<span class="label">Aucune alerte publiée</span><div>${calm.map((r) => `<button type="button" class="pill sm" data-line="${esc(r.id)}" style="background:${esc(r.color)}" title="${MODE_LABEL[r.mode] ?? ''} ${esc(r.line)}">${esc(r.line)}</button>`).join('')}</div>`;
      ok.querySelectorAll<HTMLButtonElement>('[data-line]').forEach((b) => b.addEventListener('click', () => transport.highlightLines([b.dataset.line!])));
      list.append(ok);
    }
    if (unknown.length) {
      const p = document.createElement('p');
      p.className = 'small muted';
      p.textContent = `Info trafic indisponible pour : ${unknown.map((r) => r.line).join(', ')}.`;
      list.append(p);
    }
  };

  const loadSummary = async (box: HTMLElement) => {
    const req = ++summaryRequest;
    try {
      const res = await fetch('/api/alerts/summary');
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { summary: string };
      if (req !== summaryRequest) return;
      const p = document.createElement('div');
      p.className = 'ai-text';
      p.innerHTML = markdown(String(data.summary ?? ''));
      box.replaceChildren(box.firstElementChild!, p);
    } catch {
      if (req === summaryRequest) box.remove();
    }
  };

  const refresh = async (force = false) => {
    if (loading || (!force && Date.now() - loadedAt < 120000)) return;
    loading = true;
    status.textContent = 'Chargement de l’info trafic…';
    try {
      const res = await fetch('/api/alerts');
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { lines: LineAlerts[]; updatedAt: number };
      const lines = data.lines.filter((l) => l.mode in MODE_ORDER);
      render(lines);
      loadedAt = Date.now();
      status.textContent = `Mis à jour à ${new Date(data.updatedAt * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} · Info trafic PRIM · clique une ligne pour la voir sur la carte`;
    } catch {
      status.textContent = 'Info trafic indisponible pour le moment.';
    } finally {
      loading = false;
    }
  };

  $('#alerts-refresh').addEventListener('click', () => void refresh(true));
  return { refresh };
}
