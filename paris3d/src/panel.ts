// Panneau : Carte / Assistant (chat façon LLM) / Alertes.
// - Assistant : réponse de l'agent transport de Clément (Mistral + itinéraires PRIM, POST /api/paris/chat)
//   et, si la demande est un trajet de notre graphe, les 3 trajets calculés sur les temps PRÉVUS
//   (POST /api/trip/plan) avec validation humaine obligatoire (POST /api/trip/approve).
// - Alertes : Info trafic PRIM de toutes les lignes (GET /api/alerts/<line_id>).
import type * as maplibregl from 'maplibre-gl';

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

interface TripSegment { from: string; to: string; line: string; color: string; minutes: number; coords: [number, number][] }
interface TripOption { label: string; lines: string[]; transfers: number; arrival_q50: string; arrival_q90: string; occupancy: number; segments: TripSegment[] }
interface TripPlan { error?: string; options: TripOption[]; recommended: number; justification: string; approval_token: string; forecast_model: string; params: { origin_name: string; destination_name: string } }

export function setupChat(map: maplibregl.Map) {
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

  const drawRoute = (opt: TripOption | null) => {
    const src = map.getSource('chat-route') as maplibregl.GeoJSONSource | undefined;
    const data: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: (opt?.segments ?? []).map((s) => ({
      type: 'Feature', geometry: { type: 'LineString', coordinates: s.coords }, properties: { color: s.color } })) };
    if (!src) {
      map.addSource('chat-route', { type: 'geojson', data });
      map.addLayer({ id: 'chat-route-casing', type: 'line', source: 'chat-route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': 12 } });
      map.addLayer({ id: 'chat-route', type: 'line', source: 'chat-route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 7 } });
    } else src.setData(data);
    if (opt) {
      const lons = opt.segments.flatMap((s) => s.coords.map((c) => c[0])), lats = opt.segments.flatMap((s) => s.coords.map((c) => c[1]));
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: { top: 80, bottom: 80, left: 460, right: 80 }, pitch: 45, duration: 1400 });
    }
  };

  const tripBlock = (plan: TripPlan, parent: HTMLElement) => {
    let selected = plan.recommended;
    const box = document.createElement('div');
    box.className = 'trips';
    const rec = plan.options[plan.recommended];
    box.innerHTML = `<div class="trips-head">Trajets calculés · ${esc(plan.params.origin_name)} → ${esc(plan.params.destination_name)}</div>
      <p class="trips-sum">Arrivée prévue <strong>${rec.arrival_q50}</strong>, au pire <strong>${rec.arrival_q90}</strong>.</p>`;
    const titles = ['Le plus rapide', 'Le plus fiable', 'Le moins bondé'];
    const cards = plan.options.map((o, i) => {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = `trip${i === selected ? ' sel' : ''}`;
      const occ = Math.round(o.occupancy * 100);
      c.innerHTML = `<div class="trip-top"><span>${titles[i] ?? esc(o.label)}</span>${i === plan.recommended ? '<span class="tag">⭐ Recommandé</span>' : ''}</div>
        <div class="trip-meta">${o.arrival_q50} · au pire ${o.arrival_q90} · ${o.transfers} corresp. · <span class="occ ${occ < 50 ? 'g' : occ < 75 ? 'o' : 'r'}">${occ} %</span></div>
        <div class="trip-lines">${o.lines.map((l) => `<span class="pill" style="background:${(o.segments.find((s) => s.line === l) ?? { color: '#888' }).color}">${esc(l)}</span>`).join('<span class="sep">›</span>')}</div>`;
      c.addEventListener('click', () => { selected = i; cards.forEach((x, j) => x.classList.toggle('sel', j === i)); drawRoute(o); });
      return c;
    });
    box.append(...cards);
    const why = document.createElement('p');
    why.className = 'trips-why';
    why.textContent = plan.justification;
    const actions = document.createElement('div');
    actions.className = 'trip-actions';
    actions.innerHTML = '<button type="button" class="ok">✅ Valider et embarquer</button><button type="button" class="ko">Refuser</button>';
    const note = document.createElement('p');
    note.className = 'trips-note';
    note.textContent = `Prévisions : ${plan.forecast_model}. Rien ne démarre sans ta validation.`;
    box.append(why, actions, note);
    const decide = async (yes: boolean) => {
      actions.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = true));
      try {
        const res = await (await fetch('/api/trip/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: plan.approval_token, option: selected, approved: yes }) })).json();
        const done = document.createElement('p');
        done.className = 'trips-done';
        done.textContent = res.error ? res.error : yes ? `Trajet validé : ${plan.options[selected].lines.join(' › ')}, arrivée prévue ${plan.options[selected].arrival_q50}. Bon voyage !` : 'Trajet refusé, rien n’a été lancé.';
        box.append(done);
        if (!yes) drawRoute(null);
      } catch { status.textContent = 'Validation impossible, serveur indisponible.'; }
      scroll();
    };
    (actions.querySelector('.ok') as HTMLButtonElement).onclick = () => void decide(true);
    (actions.querySelector('.ko') as HTMLButtonElement).onclick = () => void decide(false);
    parent.append(box);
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
    const assistant = fetch('/api/paris/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([...history.slice(-6), user]) }).then((r) => (r.ok ? r.json() : Promise.reject(r.status)));
    const trip = fetch('/api/trip/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: content }) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const [a, t] = await Promise.allSettled([assistant, trip]);
    body.innerHTML = '';
    if (a.status === 'fulfilled') {
      const answer = String((a.value as { answer: string }).answer ?? '');
      history.push(user, { role: 'assistant', content: answer.slice(0, 3000) });
      body.innerHTML = markdown(answer);
    }
    const plan = t.status === 'fulfilled' ? (t.value as TripPlan | null) : null;
    if (plan && !plan.error && plan.options?.length) tripBlock(plan, body);
    if (!body.innerHTML) body.innerHTML = '<p>Je n’ai pas pu répondre pour le moment. Réessaie dans un instant.</p>';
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
    status.textContent = defaultStatus;
    q.focus();
  });
}

// ---------------- Alertes : Info trafic de toutes les lignes ferrées et tram ----------------
interface LineInfo { id: string; line: string; mode: string; color: string }
const MODE_ORDER: Record<string, number> = { metro: 0, rail: 1, tram: 2 };
const MODE_LABEL: Record<string, string> = { metro: 'Métro', rail: 'RER / Train', tram: 'Tram' };

function kind(text: string) {
  const t = text.toLowerCase();
  if (/interrompu|suspendu|ferm|bloqu|accident|incident/.test(t)) return { cls: 'sev', label: 'Perturbation' };
  if (/travaux|chantier/.test(t)) return { cls: 'work', label: 'Travaux' };
  if (/ascenseur|escalier|escalator/.test(t)) return { cls: 'info', label: 'Accessibilité' };
  return { cls: 'info', label: 'Info' };
}

export function setupAlerts() {
  const list = $('#alerts-list');
  const status = $('#alerts-status');
  const count = $('#alert-count');
  let lines: LineInfo[] | null = null;
  let loading = false;
  let loadedAt = 0;

  const loadLines = async () => {
    if (lines) return lines;
    const data = (await (await fetch('/api/paris/network')).json()) as GeoJSON.FeatureCollection;
    const seen = new Map<string, LineInfo>();
    for (const f of data.features) {
      const p = f.properties as Record<string, string>;
      if (!(p.mode in MODE_ORDER) || seen.has(p.id)) continue;
      seen.set(p.id, { id: p.id, line: p.line, mode: p.mode, color: p.color });
    }
    lines = [...seen.values()].sort((a, b) => MODE_ORDER[a.mode] - MODE_ORDER[b.mode] || a.line.localeCompare(b.line, 'fr', { numeric: true }));
    return lines;
  };

  const render = (results: { info: LineInfo; alerts: string[] }[]) => {
    const withAlerts = results.filter((r) => r.alerts.length);
    const calm = results.filter((r) => !r.alerts.length);
    const severe = withAlerts.filter((r) => r.alerts.some((a) => kind(a).cls === 'sev')).length;
    count.textContent = String(withAlerts.length);
    count.hidden = !withAlerts.length;
    list.replaceChildren();
    const summary = document.createElement('div');
    summary.className = 'alerts-summary';
    summary.innerHTML = `<div><b>${calm.length}</b><span>lignes sans alerte</span></div><div><b>${withAlerts.length}</b><span>lignes avec info</span></div><div class="${severe ? 'hot' : ''}"><b>${severe}</b><span>perturbations</span></div>`;
    list.append(summary);
    for (const r of withAlerts.sort((a, b) => Number(b.alerts.some((x) => kind(x).cls === 'sev')) - Number(a.alerts.some((x) => kind(x).cls === 'sev')))) {
      const card = document.createElement('details');
      card.className = 'alert-card';
      card.open = r.alerts.some((a) => kind(a).cls === 'sev');
      const sum = document.createElement('summary');
      sum.innerHTML = `<span class="pill" style="background:${r.info.color}">${esc(r.info.line)}</span><span class="name">${MODE_LABEL[r.info.mode]} ${esc(r.info.line)}</span><span class="n">${r.alerts.length}</span>`;
      card.append(sum);
      for (const a of r.alerts) {
        const k = kind(a);
        const item = document.createElement('div');
        item.className = `alert-item ${k.cls}`;
        item.innerHTML = `<span class="kind">${k.label}</span><p>${esc(a)}</p>`;
        card.append(item);
      }
      list.append(card);
    }
    if (calm.length) {
      const ok = document.createElement('div');
      ok.className = 'ok-lines';
      ok.innerHTML = `<span class="label">Trafic normal</span><div>${calm.map((r) => `<span class="pill sm" style="background:${r.info.color}" title="${MODE_LABEL[r.info.mode]} ${esc(r.info.line)}">${esc(r.info.line)}</span>`).join('')}</div>`;
      list.append(ok);
    }
  };

  const refresh = async (force = false) => {
    if (loading || (!force && Date.now() - loadedAt < 120000)) return;
    loading = true;
    status.textContent = 'Chargement de l’info trafic…';
    try {
      const all = await loadLines();
      const results: { info: LineInfo; alerts: string[] }[] = [];
      let next = 0;
      const worker = async () => {
        while (next < all.length) {
          const info = all[next++];
          try {
            const res = await fetch(`/api/alerts/${encodeURIComponent(info.id)}`);
            const data = res.ok ? ((await res.json()) as { alerts: string[] }) : { alerts: [] };
            results.push({ info, alerts: data.alerts ?? [] });
          } catch { results.push({ info, alerts: [] }); }
          status.textContent = `Chargement de l’info trafic… ${results.length}/${all.length}`;
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      results.sort((a, b) => MODE_ORDER[a.info.mode] - MODE_ORDER[b.info.mode] || a.info.line.localeCompare(b.info.line, 'fr', { numeric: true }));
      render(results);
      loadedAt = Date.now();
      status.textContent = `Mis à jour à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} · Info trafic PRIM`;
    } catch {
      status.textContent = 'Info trafic indisponible pour le moment.';
    } finally {
      loading = false;
    }
  };

  $('#alerts-refresh').addEventListener('click', () => void refresh(true));
  return { refresh };
}
