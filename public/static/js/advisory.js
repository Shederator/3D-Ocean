// ============================================================================
// VARUNA — Advisories & Alerts tab
//
// A standalone operational tab (beside Hazards) that turns the prediction
// engine's output at the SELECTED TIMESTAMP into plain-language advisories
// for three audiences: hazard assessment, search-and-rescue support and
// fishery operations — and relays them to field teams through a Telegram
// bot (@varuna1_bot).
//
// Anti-spam contract (strict):
//   · Every Telegram send describes the LIVE "now" pentad (TIME.nowIndex) —
//     alerts NEVER depend on where the operator has scrubbed the timeline.
//     Exploring 1998 or next month changes the panel, not the alerts.
//   · Each unique bulletin is sent AT MOST ONCE — a persisted dedupe ledger
//     (localStorage) survives reloads, so re-opening the app never re-sends.
//   · Auto mode sends only (a) one on-duty digest per operator per day and
//     (b) one message when the LIVE bulletin newly reaches warning/severe —
//     checked on a 10-min clock (not on timeline moves), rate-limited 90 s.
//   · The bot token lives ONLY on the server (Cloudflare secret) — the
//     browser talks to /api/telegram/* and never sees it.
// ============================================================================
import { TIME, timeOfStep, stepPhase, isCurrentYearView } from './ocean-model.js';
import { envIndices, basinOutlook } from './predict.js';
import { Hazard, imdCat } from './hazard.js';
import { toast } from './ui.js';

const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°E`;
const pad2 = n => String(n).padStart(2, '0');
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const fmtPentad = i => {
  const d = timeOfStep(i);
  return `${pad2(d.getUTCDate())} ${MON[d.getUTCMonth()]} ${TIME.viewYear}`;
};
const fmtTau = (i, tauH) => {
  const d = new Date(timeOfStep(i).getTime() + tauH * 3600e3);
  return `${pad2(d.getUTCDate())} ${MON[d.getUTCMonth()]}`;
};

// ---------------------------------------------------------------- geography
// Plain-language place names so field messages never read like coordinates.
const COASTS = [
  ['the Sundarbans coast (West Bengal / Bangladesh)', 89.0, 21.7],
  ['the Bangladesh coast near Chattogram', 91.8, 22.3],
  ['the Odisha coast near Paradip', 86.6, 20.3],
  ['the north Andhra coast near Visakhapatnam', 83.3, 17.7],
  ['the south Andhra coast near Nellore', 80.1, 14.4],
  ['the Tamil Nadu coast near Chennai', 80.3, 13.1],
  ['the Tamil Nadu coast near Nagapattinam', 79.8, 10.8],
  ['the Sri Lankan coast', 81.0, 7.0],
  ['the Kerala coast near Kochi', 76.3, 10.0],
  ['the Karnataka coast near Mangaluru', 74.8, 12.9],
  ['the Maharashtra coast near Mumbai', 72.9, 19.1],
  ['the Gujarat coast near Porbandar', 69.6, 21.6],
  ['the Oman coast', 58.5, 20.0],
  ['the Yemen coast', 49.0, 14.0],
  ['the Somali coast', 51.0, 8.0],
  ['the Myanmar (Rakhine) coast', 93.5, 19.0],
  ['the Andaman Islands', 92.7, 11.7]
];
function coastName(lon, lat) {
  let best = COASTS[0], bd = 1e9;
  for (const c of COASTS) {
    const d = (c[1] - lon) ** 2 + (c[2] - lat) ** 2;
    if (d < bd) { bd = d; best = c; }
  }
  return best[0];
}
function seaRegion(lon, lat) {
  const ns = lat >= 16 ? 'north' : lat >= 10 ? 'central' : 'south';
  if (lon >= 80) return `the ${ns} Bay of Bengal`;
  if (lon >= 62) return `the ${ns === 'north' ? 'north' : ns === 'central' ? 'east-central' : 'southeast'} Arabian Sea`;
  return 'the western Arabian Sea';
}
const CAT_FRIENDLY = {
  D: 'a low-pressure system', DD: 'a deep depression', CS: 'a cyclonic storm',
  SCS: 'a severe cyclone', VSCS: 'a very severe cyclone',
  ESCS: 'an extremely severe cyclone', SuCS: 'a super cyclone'
};

export const Advisory = {
  state: null, actions: null,
  auto: true,
  _panelAt: 0, _badgePentad: -1,
  _tgStatus: null, _tgAt: 0,
  _sendTimer: 0, _lastSendAt: 0, _hintShown: false,
  _sent: {},           // dedupe ledger { key: iso } — persisted
  _knownChats: [],     // chat ids confirmed by a past successful send
  _lastReport: null,   // { when, sent, key } for the panel status line

  init(state, actions) {
    this.state = state;
    this.actions = actions;
    try { this._sent = JSON.parse(localStorage.getItem('varuna_tg_sent_v1') || '{}'); } catch { this._sent = {}; }
    try { this._knownChats = JSON.parse(localStorage.getItem('varuna_tg_chats_v1') || '[]'); } catch { this._knownChats = []; }
    const a = localStorage.getItem('varuna_tg_auto');
    this.auto = a === null ? true : a === '1';
    this.updateBadge();
    // Operator-on-duty digest: ONE bulletin for the live "now" pentad, once
    // per calendar day, a few seconds after boot so the engine is warm.
    setTimeout(() => this._dailyDigest(), 6000);
    // Live-alert watchdog: re-evaluate the LIVE bulletin on a clock. This is
    // the ONLY auto-send trigger — timeline moves never cause a send. The
    // dedupe key makes repeat checks free: an unchanged live bulletin is a
    // no-op, so the interval can never spam.
    setInterval(() => this.checkLiveAlert(), 10 * 60e3);
    setTimeout(() => this.checkLiveAlert(), 12000);
    // Subscription poll: include the current live bulletin with every status
    // check. A fresh /start receives this report directly as its first message.
    setInterval(() => this._tgFetchStatus(true).catch(() => {}), 60e3);
  },

  // ------------------------------------------------------- advisories engine
  computeAdvisories(idx = this.state ? this.state.timeIdx : 0) {
    const out = [];
    const env = envIndices(idx);
    const systems = Hazard._systemsFor(idx);

    // 1 · predicted systems
    for (const sys of systems) {
      const pkCat = imdCat(sys.peak.wind_kt);
      const s = sys.surge;
      out.push({
        kind: 'cyclone', sys,
        level: sys.levelInfo.level >= 3 || (sys.peak.wind_kt >= 64 && sys.levelInfo.level >= 2) ? 'severe'
             : sys.levelInfo.level >= 2 ? 'warn' : 'watch',
        icon: 'fa-hurricane',
        title: `${sys.basinName} — formation probability ${sys.probPct}% (${sys.levelInfo.word})`,
        body: `Engine seeds a system at <b>${fmtLL(sys.seed.lon, sys.seed.lat)}</b> where genesis potential peaks (OGP ${sys.seed.ogp}, SST ${sys.seed.sst} °C, TCHP ${sys.seed.tchp} kJ/cm²). If it forms, the model track reaches <b>${pkCat.abbr} · ${Math.round(sys.peak.wind_kt)} kt at +${sys.peak.tau_h} h</b>${s ? `, landfall near <b>${fmtLL(s.landfall.lon, s.landfall.lat)}</b> at +${s.landfall.tau_h} h with <b>~${s.surgeM} m surge</b> and ${s.seasM} m seas` : ', no landfall inside +120 h'}. Probability calibrated on 30 yr of real formations; cone sized from backtested track errors.`,
        action: s && s.surgeM >= 2
          ? `Pre-position response near ${fmtLL(s.landfall.lon, s.landfall.lat)}; fishing fleet advised back to port if the system consolidates.`
          : sys.levelInfo.level >= 2 ? 'Genesis watch: monitor scatterometer passes and convective organisation.'
          : 'Routine monitoring of the flagged formation zone.'
      });
    }
    if (!systems.length) {
      const bs = basinOutlook(idx);
      const hi = bs.reduce((a, b) => (b.prob > a.prob ? b : a), bs[0]);
      out.push({
        kind: 'cyclone-clear',
        level: 'info', icon: 'fa-hurricane',
        title: `No cyclogenesis expected — formation probability ${Math.round(hi.prob * 100)}% (${hi.word})`,
        body: `The calibrated formation probability is below the alert threshold in both basins at this pentad (Bay of Bengal ${bs.find(b => b.id === 'bob').probPct}%, Arabian Sea ${bs.find(b => b.id === 'as').probPct}%). The ocean state ${hi.peak > 0.3 ? 'could support development if atmospheric triggers appear' : 'does not favour development'}.`,
        action: 'Routine monitoring.'
      });
    }

    // 2 · marine heatwave
    out.push({
      kind: 'mhw', env,
      level: env.mhw.level >= 3 ? 'warn' : env.mhw.level >= 2 ? 'watch' : 'info',
      icon: 'fa-temperature-arrow-up',
      title: `Marine heatwave screening — ${env.mhw.pct}% of domain > +1 °C`,
      body: env.mhw.loc
        ? `Strongest surface warm anomaly <b>+${env.mhw.max.toFixed(1)} °C</b> near <b>${fmtLL(env.mhw.loc[0], env.mhw.loc[1])}</b> (departure from the WOA23 annual mean at this pentad). ${env.mhw.max > 2 ? 'Category-II MHW conditions likely.' : 'Moderate anomaly range.'}`
        : 'No significant warm anomalies at this timestamp.',
      action: env.mhw.level >= 3 ? 'Issue MHW alert; fisheries and aquaculture advisories.' : 'No action required.'
    });

    // 3 · coral bleaching thermal stress
    if (env.bleach.level >= 2) {
      const w = env.bleach.worst;
      out.push({
        kind: 'bleach', env,
        level: w.hotspot > 1 ? 'warn' : 'watch', icon: 'fa-disease',
        title: `Coral thermal stress — HotSpot +${w.hotspot.toFixed(1)} °C at ${w.name}`,
        body: `SST at <b>${w.name}</b> is ${w.hotspot > 0 ? 'above' : 'near'} the maximum monthly mean (NOAA HotSpot methodology). ${env.bleach.reefs.map(r => `${r.name}: ${r.hotspot >= 0 ? '+' : ''}${r.hotspot.toFixed(1)} °C`).join(' · ')}.`,
        action: w.hotspot > 1 ? 'Bleaching Alert: reef monitoring dives; restrict reef tourism stressors.' : 'Bleaching Watch for the listed reef systems.'
      });
    }

    // 4 · HAB / upwelling
    if (env.hab.level >= 2 || env.upwelling.level >= 1) {
      out.push({
        kind: 'hab', env,
        level: env.hab.level >= 3 ? 'watch' : 'info', icon: 'fa-fish',
        title: env.hab.level >= 2
          ? `Bloom conditions — Kerala shelf chlorophyll ${env.hab.ratio.toFixed(1)}× annual mean`
          : 'Active upwelling — Somali & west-coast PFZ favourable',
        body: `Coastal SST depression <b>${env.upwelling.strength.toFixed(1)} °C</b> vs the open ocean; Kerala-shelf chlorophyll <b>${env.hab.chl.toFixed(2)} mg/m³</b> (${env.hab.ratio.toFixed(1)}× its annual mean). ${env.hab.level >= 3 ? 'Dense-bloom conditions — harmful-algal-bloom risk if dominated by <i>Noctiluca/Trichodesmium</i>.' : 'Productive potential fishing zones along the upwelling fronts.'}`,
        action: env.hab.level >= 3 ? 'HAB watch: water sampling; advise aquaculture cages.' : 'PFZ advisories updated.'
      });
    }

    // 5 · OMZ shoaling
    if (env.omz.level >= 2) {
      out.push({
        kind: 'omz', env,
        level: env.omz.level >= 3 ? 'watch' : 'info', icon: 'fa-lungs',
        title: `Arabian Sea OMZ — hypoxic layer top at ~${env.omz.topM} m`,
        body: `Dissolved O₂ falls below 20 µmol/kg at <b>~${env.omz.topM} m</b> in the OMZ core (real WOA23 O₂ at this pentad; O₂ at 150 m = ${env.omz.o2_150} µmol/kg). Shoaling compresses pelagic habitat toward the surface.`,
        action: 'Demersal fishery advisories; flag hypoxia risk for bottom-set gear.'
      });
    }

    // 6 · monsoon seas
    if (env.seas.monsoon) {
      out.push({
        kind: 'seas', env,
        level: 'watch', icon: 'fa-water',
        title: 'SW-monsoon swell — rough seas, west coast of India',
        body: 'Persistent monsoon winds over the western Arabian Sea drive <b>2.5–4 m significant wave heights</b> toward the Kerala–Karnataka coast. Swell-surge (kallakkadal-type) episodes possible.',
        action: 'Small craft warned; beach advisories in effect for the SW coast.'
      });
    }

    return out;
  },

  // -------------------------------------------------- friendly Telegram text
  /** Non-technical bulletin for field teams. Returns { text, key, level }. */
  buildBulletin(idx = this.state.timeIdx) {
    const adv = this.computeAdvisories(idx);
    const systems = Hazard._systemsFor(idx);
    const env = envIndices(idx);
    const rank = { severe: 3, warn: 2, watch: 1, info: 0 };
    const top = adv.reduce((m, a) => Math.max(m, rank[a.level]), 0);
    const STATUS = [
      ['🟢', 'ALL NORMAL'], ['🟡', 'BE CAREFUL'], ['🟠', 'WARNING'], ['🔴', 'DANGER']
    ][top];
    const hazardL = [], sarL = [], fishL = [];

    for (const sys of systems) {
      const region = seaRegion(sys.seed.lon, sys.seed.lat);
      const cat = CAT_FRIENDLY[imdCat(sys.peak.wind_kt).abbr] || 'a storm';
      const chance = sys.prob >= 0.18 ? 'High chance' : sys.prob >= 0.09 ? 'Fair chance' : 'Small chance';
      const s = sys.surge;
      let line = `*${chance} (${sys.probPct}%)* of a cyclone forming over ${region}.`;
      if (s) {
        line += `\nIf it forms: ${cat} reaching *${coastName(s.landfall.lon, s.landfall.lat)}* around *${fmtTau(idx, s.landfall.tau_h)}*, with sea water about *${s.surgeM} m* above normal at the shore.`;
        sarL.push(`Have teams and boats ready near *${coastName(s.landfall.lon, s.landfall.lat)}* from *${fmtTau(idx, Math.max(0, s.landfall.tau_h - 24))}*.`);
        fishL.push(`*Do not go out* in ${region}. Boats at sea: return to the nearest harbour.`);
      } else {
        line += `\nExpected to stay over open sea for the next 5 days.`;
        sarL.push(`Very rough seas around ${region} — vessels keep well clear.`);
        fishL.push(`Avoid deep-sea trips toward ${region} until this clears.`);
      }
      hazardL.push(line);
    }
    if (!systems.length) hazardL.push('No cyclone expected in the Bay of Bengal or Arabian Sea in the next few days.');

    if (env.mhw.level >= 2 && env.mhw.loc)
      hazardL.push(`Sea surface unusually warm near ${seaRegion(env.mhw.loc[0], env.mhw.loc[1])} — can strengthen storms and shift fish.`);
    if (env.bleach.level >= 2)
      hazardL.push(`Coral reefs near ${env.bleach.worst.name} under heat stress — note for dive and tourism operators.`);

    if (env.seas.monsoon) {
      sarL.push('Monsoon waves *2.5–4 m* on India\u2019s west coast — lifeguards alert, small boats stay in harbour.');
      fishL.push('Kerala–Karnataka coast: rough monsoon seas, small boats should not venture out.');
    }
    if (!sarL.length) sarL.push('No special preparations needed right now.');

    if (env.hab.level >= 3)
      fishL.push('Possible algal bloom off Kerala — avoid discoloured water, report fish kills.');
    else if (env.hab.level >= 2 || env.upwelling.level >= 1)
      fishL.push('Good catch likely along the cool upwelling zones off Kerala and Somalia.');
    if (env.omz.level >= 2)
      fishL.push(`Arabian Sea: fish may move shallower (low oxygen below *~${env.omz.topM} m*) — adjust nets.`);
    if (!fishL.length || (!systems.length && !env.seas.monsoon && env.hab.level < 2 && env.omz.level < 2))
      fishL.push('Normal fishing conditions across both basins.');

    // ---- Telegram HTML formatting ----------------------------------------
    // Telegram only accepts a small HTML subset (b/i/u/s/code/pre/a/blockquote)
    // and renders every other tag as an error, so each generated sentence is
    // escaped and sections are wrapped in <blockquote> — that gives a clean
    // vertical rule per section on both phone and desktop, and unlike ASCII
    // divider bars it never overflows a narrow screen.
    // `*emphasis*` markers inside the generated sentences become <b> so key
    // facts (places, times, surge heights) stand out after escaping.
    const esc = s => String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\*([^*]+)\*/g, '<b>$1</b>');
    const block = lines => `<blockquote>${lines.map(t => esc(t)).join('\n\n')}</blockquote>`;
    const text =
`${STATUS[0]} <b>${STATUS[1]}</b>
🌊 <b>VARUNA</b> · Indian Ocean · <i>${fmtPentad(idx)}</i>

⚠️ <b>HAZARDS</b>
${block(hazardL)}
🛟 <b>SEARCH &amp; RESCUE</b>
${block(sarL)}
🎣 <b>FISHING</b>
${block(fishL)}
<i>Automatic ocean bulletin — sent only when conditions change.</i>`;

    // Dedupe key = pentad + a signature of what the bulletin actually says.
    let h = 0;
    const sig = adv.map(a => a.level + '|' + a.title).join(';');
    for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) >>> 0;
    return { text, key: `p${idx}|${h.toString(36)}`, level: top, adv };
  },

  // ------------------------------------------------------------ send policy
  _persist() {
    // keep the ledger bounded
    const keys = Object.keys(this._sent);
    if (keys.length > 80) for (const k of keys.slice(0, keys.length - 80)) delete this._sent[k];
    try {
      localStorage.setItem('varuna_tg_sent_v1', JSON.stringify(this._sent));
      localStorage.setItem('varuna_tg_chats_v1', JSON.stringify(this._knownChats.slice(0, 50)));
    } catch { /* private mode */ }
  },

  async _tgFetchStatus(force = false) {
    if (!force && this._tgStatus && performance.now() - this._tgAt < 60e3) return this._tgStatus;
    try {
      // Only attach a live report when the CURRENT year's real fields are
      // loaded — an archive year must never leak into Telegram.
      const live = this.state && isCurrentYearView() ? this.buildBulletin(TIME.nowIndex).text : '';
      const r = await fetch('/api/telegram/status', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ live_report: live })
      });
      this._tgStatus = await r.json();
      // Persist server-discovered subscribers locally as a compatibility cache.
      // The authoritative list and dedupe ledger live in D1.
      if (Array.isArray(this._tgStatus.chats)) {
        this._knownChats = [...new Set([
          ...this._knownChats,
          ...this._tgStatus.chats.map(chat => Number(chat.id)).filter(Number.isFinite)
        ])];
        this._persist();
      }
    } catch { this._tgStatus = { configured: false, chats: [] }; }
    this._tgAt = performance.now();
    return this._tgStatus;
  },

  /** One on-duty digest per operator per day, for the live NOW pentad. */
  _dailyDigest() {
    if (!this.auto || !this.state) return;
    if (!isCurrentYearView()) return;   // archive year loaded — fields are historical
    const today = new Date().toISOString().slice(0, 10);
    const key = `daily|${today}`;
    if (this._sent[key]) return;
    const b = this.buildBulletin(TIME.nowIndex);
    this._send(b.text, [key, b.key], { silent: true, label: 'daily ops digest' });
  },

  /** Auto-send check — ALWAYS evaluates the LIVE "now" bulletin, regardless
   *  of where the operator has scrubbed the timeline. Fires at most once per
   *  unique live bulletin, warnings and above only. */
  checkLiveAlert() {
    if (!this.auto || !this.state) return;
    if (!isCurrentYearView()) return;   // never alert from an archive year's fields
    const b = this.buildBulletin(TIME.nowIndex);
    if (b.level < 2) return;                              // watch/info: never auto
    if (this._sent[b.key]) return;                        // already reported once
    if (Date.now() - this._lastSendAt < 90e3) return;     // hard rate limit
    this._send(b.text, [b.key], { silent: true, label: 'live alert' });
  },

  async _send(text, keys, { silent = false, label = 'bulletin' } = {}) {
    this._lastSendAt = Date.now();
    let res;
    try {
      const r = await fetch('/api/telegram/notify', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          dedupe_key: keys[0],
          known_chat_ids: this._knownChats
        })
      });
      res = await r.json();
    } catch (e) { res = { ok: false, error: String(e) }; }
    if (res.ok) {
      const iso = new Date().toISOString();
      for (const k of keys) this._sent[k] = iso;
      this._knownChats = [...new Set([...this._knownChats, ...(res.chats || [])])];
      this._lastReport = { when: iso, sent: res.sent, label };
      this._persist();
      if (!silent) toast(`Alert sent to ${res.sent} Telegram subscriber${res.sent === 1 ? '' : 's'}`, 'fa-paper-plane');
      else toast(`Telegram ${label} sent (${res.sent} subscriber${res.sent === 1 ? '' : 's'})`, 'fa-paper-plane');
    } else if (res.error === 'no subscribers yet') {
      if (!this._hintShown) {
        this._hintShown = true;
        toast('Telegram: no subscribers yet — open @varuna1_bot and press START', 'fa-circle-info');
      }
      if (!silent) toast(res.hint || 'No Telegram subscribers yet', 'fa-circle-info');
    } else if (!silent) {
      toast(`Telegram send failed: ${res.error || 'unknown error'}`, 'fa-triangle-exclamation');
    }
    this._refreshTgSection();
    return res;
  },

  // ------------------------------------------------------------- badge/time
  updateBadge() {
    const b = document.getElementById('adv-badge');
    if (!b) return;
    const idx = this.state ? this.state.timeIdx : 0;
    if (idx === this._badgePentad) return;
    this._badgePentad = idx;
    const n = this.computeAdvisories(idx).filter(a => a.level === 'severe' || a.level === 'warn').length;
    b.textContent = n;
    b.style.display = n ? '' : 'none';
  },

  onTimeChange() {
    this._badgePentad = -1;
    this.updateBadge();
    // NOTE: deliberately no alert check here — Telegram alerts are pinned to
    // the live "now" pentad and must not react to timeline exploration.
    const panel = document.getElementById('advisory-panel');
    if (panel && panel.classList.contains('open')) {
      const now = performance.now();
      if (!this.state.playing || now - this._panelAt > 450) {
        this._panelAt = now;
        this.renderPanel(true);
      }
    }
  },

  // ------------------------------------------------------------------ panel
  renderPanel(refresh = false) {
    const panel = document.getElementById('advisory-panel');
    if (!panel) return;
    if (!refresh) {
      for (const id of ['stats-panel', 'inspector', 'analysis-panel', 'hazard-panel'])
        document.getElementById(id)?.classList.remove('open');
      document.getElementById('btn-hazard')?.classList.remove('active');
      panel.classList.add('open');
      this.checkLiveAlert();
    }
    const body = document.getElementById('adv-body');
    const keepScroll = refresh ? body.scrollTop : 0;
    const idx = this.state.timeIdx;
    const phase = stepPhase(idx);
    const adv = this.computeAdvisories(idx);
    const LVL = { severe: ['SEVERE', '#c05138'], warn: ['WARNING', '#d98a6a'], watch: ['WATCH', '#d4bc5c'], info: ['ADVISORY', '#7fa8cc'] };

    const sec = (icon, title, meta = '') => `
      <div class="hz-sec"><i class="fa-solid ${icon}"></i><span>${title}</span>${meta ? `<em>${meta}</em>` : ''}</div>`;

    // The Telegram card ALWAYS deals in the LIVE "now" bulletin — what field
    // teams would actually receive — independent of the explored timestamp.
    const liveView = isCurrentYearView();
    const liveIdx = TIME.nowIndex;
    const liveBulletin = this.buildBulletin(liveIdx);
    // Render the message the way Telegram will: keep the tags Telegram itself
    // renders (b / i / blockquote) so the preview is faithful, and drop
    // anything else. The bulletin is generated locally and already escaped,
    // but the whitelist keeps this safe if a place name ever gains markup.
    const preview = liveBulletin.text.replace(/<(\/?)(b|i|blockquote)>/g, '\u0001$1$2\u0002')
      .replace(/<[^>]*>/g, '')
      .replace(/\u0001(\/?)(b|i|blockquote)\u0002/g, '<$1$2>');
    const alreadySent = !!this._sent[liveBulletin.key];
    const exploring = idx !== liveIdx || !liveView;

    body.innerHTML = `
      <div class="hz-timestamp">
        <i class="fa-solid fa-clock"></i>
        <b>${fmtPentad(idx)}</b>
        <span class="hz-phase ph-${phase}">${phase.toUpperCase()}</span>
      </div>

      ${sec('fa-tower-broadcast', 'What to watch', `${adv.filter(a => a.level === 'severe' || a.level === 'warn').length || 'no'} active`)}
      ${adv.map(a => `
        <div class="hz-card lvl-${a.level}">
          <div class="hz-card-head">
            <i class="fa-solid ${a.icon}"></i>
            <span class="hz-lvl" style="--lv:${LVL[a.level][1]}">${LVL[a.level][0]}</span>
            <span class="hz-title">${a.title}</span>
          </div>
          <div class="hz-body-text">${a.body}</div>
          <div class="hz-action"><i class="fa-solid fa-bullhorn"></i>${a.action}</div>
        </div>`).join('')}

      ${sec('fa-paper-plane', 'Telegram alerts', liveView ? fmtPentad(liveIdx) : 'archive view')}
      ${liveView ? `<div class="hz-card lvl-info" id="tg-card">
        <div id="tg-status-row" class="tg-status"><i class="fa-solid fa-circle-notch fa-spin"></i> Checking bot…</div>
        ${exploring ? `<div class="tg-pin"><i class="fa-solid fa-thumbtack"></i> Alerts always describe <b>today</b> (${fmtPentad(liveIdx)}), not the date you are exploring.</div>` : ''}
        <div class="tg-controls">
          <button class="tog ${this.auto ? 'on' : ''}" id="tg-auto">
            <span class="tog-swatch" style="--sw:#7fd0a8"></span>
            <span class="tog-name">Auto-alerts</span>
            <span class="tog-meta">daily + new warnings</span>
          </button>
          <button class="mini-btn" id="tg-send"><i class="fa-solid fa-paper-plane"></i> Send now</button>
        </div>
        <div class="tg-meta" id="tg-meta">
          ${alreadySent ? '<i class="fa-solid fa-check"></i> Today\u2019s bulletin delivered.' : '<i class="fa-solid fa-shield-halved"></i> Not sent yet today.'}
          ${this._lastReport ? ` · <i class="fa-solid fa-clock-rotate-left"></i> Last: ${new Date(this._lastReport.when).toUTCString().slice(17, 22)} UTC \u2192 ${this._lastReport.sent} recipient${this._lastReport.sent === 1 ? '' : 's'}` : ''}
        </div>
        <details class="hz-details"><summary><i class="fa-solid fa-chevron-right hz-chev"></i>Preview the message</summary>
          <div class="tg-preview">${preview}</div>
        </details>
      </div>` : `<div class="hz-card lvl-info" id="tg-card">
        <div class="tg-pin"><i class="fa-solid fa-box-archive"></i> Viewing the <b>${TIME.viewYear}</b> archive — these advisories replay that year's real ocean state, not live conditions. Telegram alerts stay pinned to the current year and are paused while browsing history.</div>
      </div>`}
      <div class="hz-source"><i class="fa-solid fa-shield-halved"></i> Each bulletin sent once \u00b7 no repeats</div>`;

    // ---- interactions (Telegram controls only exist in live view) ----
    if (!liveView) { if (refresh) body.scrollTop = keepScroll; return; }
    document.getElementById('tg-auto').onclick = e => {
      this.auto = !this.auto;
      localStorage.setItem('varuna_tg_auto', this.auto ? '1' : '0');
      e.currentTarget.classList.toggle('on', this.auto);
      toast(this.auto ? 'Auto-alerts ON — new warnings will be relayed once' : 'Auto-alerts OFF', this.auto ? 'fa-bell' : 'fa-bell-slash');
    };
    document.getElementById('tg-send').onclick = async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Sending…';
      // Manual send is ALSO pinned to the live "now" bulletin — field teams
      // must never receive a message about an explored/scrubbed date, and
      // never one computed from an archive year's fields.
      if (!isCurrentYearView()) {
        toast('Archive year loaded — return to the current year to send alerts', 'fa-box-archive');
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send now';
        return;
      }
      const b = this.buildBulletin(TIME.nowIndex);
      await this._send(b.text, [b.key], { silent: false, label: 'manual live bulletin' });
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send now';
      this.renderPanel(true);
    };

    this._refreshTgSection();
    if (refresh) body.scrollTop = keepScroll;
  },

  async _refreshTgSection() {
    const row = document.getElementById('tg-status-row');
    if (!row) return;
    const st = await this._tgFetchStatus();
    const row2 = document.getElementById('tg-status-row');  // may have re-rendered
    if (!row2) return;
    if (!st.configured) {
      row2.innerHTML = `<i class="fa-solid fa-circle-xmark" style="color:#c05138"></i> Bot not configured on the server (<code>TELEGRAM_BOT_TOKEN</code>).`;
      return;
    }
    const subs = new Set([...(st.chats || []).map(c => c.id), ...this._knownChats]);
    row2.innerHTML = `
      <i class="fa-solid fa-circle-check" style="color:#7fd0a8"></i>
      Bot <b>@${st.bot.username}</b> connected ·
      <b>${subs.size}</b> subscriber${subs.size === 1 ? '' : 's'}
      ${subs.size === 0 ? ` — <span style="color:#d4bc5c">open Telegram, search <b>@${st.bot.username}</b> and press START to receive alerts</span>` : ''}`;
  }
};
