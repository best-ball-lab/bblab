// ---
//  CONFIG
// ---
const API      = 'https://api.underdogfantasy.com';
const STATS_API = 'https://stats.underdogfantasy.com';
const ROUNDS = 18;
const PICKS_PER_ROUND = 12;
const ARCHETYPE_ROUND_WINDOW = 6;

const POS_COLOR = { QB: '#9b45b4', RB: '#1d957d', WR: '#e37e2c', TE: '#2b80b3' };
const POS_BG    = { QB: 'rgba(155,69,180,0.15)', RB: 'rgba(29,149,125,0.15)', WR: 'rgba(227,126,44,0.15)', TE: 'rgba(43,128,179,0.15)' };

// ---
//  STATE
// ---
let TOKEN = '';
let STATE = {
  drafts: [],
  allEntries: [],
  draftPicks: {},
  players: {},
  appearances: {},
  teams: {},
  entryStyles: {},
  recentAdp: {},
  computed: {
    playerStats: [],
    draftProfiles: []
  }
};

let bubbleChart = null;
let activePosFilter = 'ALL';
let activeArchFilter = 'ALL';
let activeTournamentFilter = 'ALL';
let activePlayerSearch = '';
let activeSort = 'newest';
let valueMapTournamentFilter = 'ALL';

// ---
//  AUTH
// ---
async function handleAuth() {
  const raw = document.getElementById('token-input').value.trim();
  if (!raw) return;
  TOKEN = raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw;
  document.getElementById('auth-btn').disabled = true;
  document.getElementById('auth-error').style.display = 'none';
  try {
    await loadAllData();
  } catch (e) {
    document.getElementById('auth-error').textContent = 'Error: ' + (e.message || 'Failed to connect. Check your token.');
    document.getElementById('auth-error').style.display = 'block';
    document.getElementById('auth-btn').disabled = false;
    showScreen('auth');
  }
}

function logout() {
  TOKEN = '';
  STATE = { drafts: [], allEntries: [], draftPicks: {}, roomPicks: {}, roomUsernames: {}, players: {}, appearances: {}, teams: {}, entryStyles: {}, recentAdp: {}, computed: { playerStats: [], draftProfiles: [] } };
  _fieldWeeklyMeans = null;
  if (bubbleChart) { bubbleChart.destroy(); bubbleChart = null; }
  showScreen('auth');
}

async function refreshData() {
  if (!TOKEN) return;
  showScreen('loading');
  try {
    await loadAllData();
  } catch(e) {
    showScreen('app');
  }
}

// ---
//  API HELPERS
// ---
async function apiFetch(path) {
  const res = await fetch(API + path, {
    headers: {
      'Authorization': 'Bearer ' + TOKEN,
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    }
  });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch(e) {}
    throw new Error(`API ${res.status}: ${path}${body ? ' — ' + body.slice(0, 120) : ''}`);
  }
  return res.json();
}

async function statsFetch(path) {
  const res = await fetch(STATS_API + path, {
    headers: {
      'Authorization': 'Bearer ' + TOKEN,
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    }
  });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch(e) {}
    throw new Error(`STATS API ${res.status}: ${path}${body ? ' — ' + body.slice(0, 120) : ''}`);
  }
  return res.json();
}

// ---
//  DATA LOADING
// ---
async function loadAllData() {
  showScreen('loading');
  setLoading(5, 'Fetching slates...');

  // Load BBM model in parallel with API calls (non-blocking)
  if (!BBM_MODEL) loadBBMModel();

  // 1. Get completed slates, filter to best ball only
  const slatesData = await apiFetch('/v2/user/completed_slates?product=fantasy');
  const allSlates = slatesData.slates || slatesData || [];
  const slates = (Array.isArray(allSlates) ? allSlates : []).filter(s => s.best_ball === true);

  if (slates.length === 0) {
    throw new Error('No best ball slates found. Make sure you have completed best ball drafts.');
  }

  setLoading(10, `Found ${slates.length} best ball slates. Fetching tournament rounds...`);

  // 2. Fetch tournament rounds for each slate in parallel
  const roundResults = await Promise.all(
    slates.map(async slate => {
      const slateId = slate.id;
      try {
        const data = await apiFetch(`/v1/user/slates/${slateId}/tournament_rounds?product=fantasy`);
        const rounds = data.tournament_rounds || data.drafts || data || [];
        // Tag each round with its slate_id so we can scope player/appearance fetches
        return (Array.isArray(rounds) ? rounds : []).map(r => ({ ...r, slate_id: slateId }));
      } catch(e) { return []; }
    })
  );

  // Flatten all rounds into one drafts array
  const allDrafts = roundResults.flat();
  STATE.drafts = allDrafts.filter(d => d && (d.id || d.draft_id));

  if (STATE.drafts.length === 0) {
    throw new Error('No drafts found across your slates.');
  }

  // Filter out Eliminator rounds
  STATE.drafts = STATE.drafts.filter(d => !d.tournament?.title?.toLowerCase().includes('eliminator'));

  if (STATE.drafts.length === 0) {
    throw new Error('No best ball drafts found (non-eliminator).');
  }

  setLoading(20, `Found ${STATE.drafts.length} best ball rounds. Loading players + appearances...`);

  // Fetch entry styles to get fee data
  try {
    const esData = await statsFetch(`/v2/entry_styles?product=fantasy`);
    const esList = esData.entry_styles || esData || [];
    esList.forEach(es => { STATE.entryStyles[es.id] = es; });
    console.log('Entry styles loaded:', Object.keys(STATE.entryStyles).length);
  } catch(e) {
    console.warn('Entry styles fetch failed:', e.message);
  }

  // 3. For each slate, fetch players and appearances
  const slateIds = [...new Set(STATE.drafts.map(d => d.slate_id).filter(Boolean))];
  slates.forEach(s => { if (s.id && !slateIds.includes(s.id)) slateIds.push(s.id); });

  // Known best ball scoring type ID from Underdog's API
  const SCORING_TYPE_ID = 'ccf300b0-9197-5951-bd96-cba84ad71e86';

  await Promise.all(slateIds.map(async slateId => {
    try {
      const pd = await statsFetch(`/v1/slates/${slateId}/players?product=fantasy`);
      const plist = pd.players || pd || [];
      plist.forEach(p => { STATE.players[p.id] = p; });
    } catch(e) {
      console.warn('Players fetch failed for slate', slateId, e.message);
    }

    // Fetch teams to build UUID -> name map (only need to do once)
    if (Object.keys(STATE.teams).length === 0) {
      try {
        const td = await statsFetch(`/v1/teams?product=fantasy`);
        const tlist = td.teams || td || [];
        tlist.forEach(t => { STATE.teams[t.id] = t; });
        console.log('Teams loaded:', tlist.length, '| sample:', JSON.stringify(tlist[0]));
      } catch(e) {
        console.warn('Teams fetch failed:', e.message);
      }
    }

    try {
      const ad = await statsFetch(`/v1/slates/${slateId}/scoring_types/${SCORING_TYPE_ID}/appearances?product=fantasy`);
      const alist = ad.appearances || ad || [];
      alist.forEach(a => { STATE.appearances[a.id] = a; });
      console.log(`Slate ${slateId} appearances:`, alist.length);
    } catch(e) {
      console.warn('Appearances fetch failed for slate', slateId, e.message);
    }
  }));

  console.log('Total players:', Object.keys(STATE.players).length, '| appearances:', Object.keys(STATE.appearances).length);

  setLoading(30, 'Fetching your draft entries...');

  // 4. Fetch actual draft entries per round — paginate until exhausted
  STATE.allEntries = [];
  const total = STATE.drafts.length;
  let done = 0;

  await Promise.all(STATE.drafts.map(async round => {
    const roundId = round.id;
    let page = 1;
    let keepGoing = true;
    while (keepGoing) {
      try {
        const data = await apiFetch(`/v1/user/tournament_rounds/${roundId}/drafts?page=${page}&product=fantasy`);
        const entries = data.drafts || data.tournament_round_drafts || data || [];
        const entryList = Array.isArray(entries) ? entries : [];
        entryList.forEach(e => {
          STATE.allEntries.push({ ...e, round_title: round.title, tournament_title: round.tournament?.title, slate_id: round.slate_id });
        });
        // Stop if we got fewer than 25 — means last page
        keepGoing = entryList.length >= 25;
        page++;
      } catch(e) {
        console.warn('Entries fetch failed for round', roundId, 'page', page, e.message);
        keepGoing = false;
      }
    }
    done++;
    setLoading(30 + Math.round((done / total) * 25), `Loading draft entries... (${done}/${total})`);
  }));

  console.log('Total entries found:', STATE.allEntries.length);

  // Use allEntries as drafts for downstream processing
  const draftEntries = STATE.allEntries;

  setLoading(55, 'Fetching pick data...');

  // 5. Fetch picks per draft entry using user_draft_entry_id
  const pickTotal = draftEntries.length;
  let pickDone = 0;
  const BATCH = 8;

  for (let i = 0; i < draftEntries.length; i += BATCH) {
    const batch = draftEntries.slice(i, i + BATCH);
    await Promise.all(batch.map(async entry => {
      // user_draft_entry_id is the specific entry ID, id is the draft room ID
      const entryId = entry.user_draft_entry_id || entry.id;
      const draftId = entry.id;
      if (!entryId) { pickDone++; return; }
      try {
        const data = await apiFetch(`/v2/drafts/${draftId}?product=fantasy`);
        const draft = data.draft || data;
        const picks = draft.picks || draft.draft_picks || [];
        // Filter to just this user's picks using user_draft_entry_id
        const myPicks = picks.filter(p => p.draft_entry_id === entryId || !p.draft_entry_id);
        STATE.draftPicks[entryId] = Array.isArray(myPicks) && myPicks.length > 0 ? myPicks : (Array.isArray(picks) ? picks : []);

        // Store ALL teams' picks keyed by draft_entry_id so we can simulate the full room
        // Group picks by draft_entry_id — each entry_id is one team in the room
        if (picks.length > 0 && picks[0].draft_entry_id) {
          const byEntry = {};
          picks.forEach(pk => {
            const eid = pk.draft_entry_id;
            if (!byEntry[eid]) byEntry[eid] = [];
            byEntry[eid].push(pk);
          });
          if (!STATE.roomPicks) STATE.roomPicks = {};
          STATE.roomPicks[draftId] = byEntry;
        }

        // Build entry_id → username map from draft_entries + users arrays
        const draftEntryList = draft.draft_entries || [];
        const userList       = draft.users || [];
        if (draftEntryList.length > 0 && userList.length > 0) {
          // users array: [{id, username, display_name, ...}]
          const userById = {};
          userList.forEach(u => { userById[u.id] = u.username || u.display_name || u.name || `User ${u.id?.slice(0,6)}`; });
          // draft_entries: [{id, user_id, ...}] — id is the entry_id
          if (!STATE.roomUsernames) STATE.roomUsernames = {};
          draftEntryList.forEach(de => {
            const username = userById[de.user_id] || de.username || de.display_name;
            if (username) STATE.roomUsernames[de.id] = username;
          });
        }

        if (pickDone === 0) {
          console.log('First picks response keys:', Object.keys(draft));
          console.log('Total picks in draft:', picks.length, '| My picks:', myPicks.length);
          console.log('Pick sample:', JSON.stringify(picks[0]));
          console.log('draft_entries sample:', JSON.stringify((draft.draft_entries || []).slice(0,2)));
          console.log('users sample:', JSON.stringify((draft.users || []).slice(0,2)));
        }
      } catch(e) {
        // Try with user_draft_entry_id directly
        try {
          const data = await apiFetch(`/v2/drafts/${entryId}?product=fantasy`);
          const draft = data.draft || data;
          const picks = draft.picks || draft.draft_picks || [];
          STATE.draftPicks[entryId] = Array.isArray(picks) ? picks : [];
          if (pickDone === 0) console.log('Entry ID picks response:', JSON.stringify(data).slice(0, 300));
        } catch(e2) {
          STATE.draftPicks[entryId] = [];
          if (pickDone < 3) console.warn('Picks failed for', entryId, e2.message);
        }
      }
      pickDone++;
      setLoading(55 + Math.round((pickDone / pickTotal) * 30), `Loading picks... (${pickDone}/${pickTotal})`);
    }));
  }

  console.log('Picks loaded:', Object.values(STATE.draftPicks).filter(p => p.length > 0).length, 'of', pickTotal);

  // Replace STATE.drafts with entries, keyed by user_draft_entry_id
  STATE.drafts = draftEntries.map(e => ({ ...e, _entryId: e.user_draft_entry_id || e.id }));

  setLoading(88, 'Computing stats...');
  computeStats();
  setLoading(95, 'Rendering dashboard...');
  renderAll();
  setLoading(100, 'Done!');
  setTimeout(() => showScreen('app'), 300);
}

// ---
//  COMPUTATION
// ---
function computePlayerStats(drafts) {
  const totalDrafts = drafts.length;
  // Key by aid first (fast), then merge by player_id to handle same player
  // appearing with different appearance_ids across slates
  const pickData = {};

  drafts.forEach(draft => {
    const draftId = draft._entryId || draft.user_draft_entry_id || draft.id;
    const picks = STATE.draftPicks[draftId] || [];
    // Deduplicate aids within a single draft so one roster doesn't double-count
    const seenAids = new Set();
    picks.forEach(pick => {
      const aid = pick.appearance_id;
      if (!aid || seenAids.has(aid)) return;
      seenAids.add(aid);
      if (!pickData[aid]) pickData[aid] = { count: 0, pickNumSum: 0 };
      pickData[aid].count++;
      pickData[aid].pickNumSum += (pick.number || 0);
    });
  });

  // Build per-aid stats, then merge entries for the same player_id
  const byPlayerId = {};
  Object.entries(pickData).forEach(([aid, pd]) => {
    const app = STATE.appearances[aid];
    if (!app) return;
    const player = STATE.players[app.player_id];
    if (!player) return;
    const pos = player.position_name;
    if (!['QB','RB','WR','TE'].includes(pos)) return;

    const playerId = app.player_id;
    if (!byPlayerId[playerId]) {
      byPlayerId[playerId] = {
        aid,           // keep one representative aid (for ADP lookup)
        playerId,
        name: `${player.first_name} ${player.last_name}`,
        pos,
        pickCount: 0,
        pickNumSum: 0,
        posRank: parseInt(app.position_rank) || 99,
        imageUrl: player.image_url || '',
      };
    }
    byPlayerId[playerId].pickCount  += pd.count;
    byPlayerId[playerId].pickNumSum += pd.pickNumSum;
    // Prefer the aid that has a known ADP (more likely the most-drafted slate)
    if (STATE.recentAdp?.[aid] && !STATE.recentAdp?.[byPlayerId[playerId].aid]) {
      byPlayerId[playerId].aid = aid;
    }
  });

  const stats = Object.values(byPlayerId).map(p => {
    const yourAvgPick = p.pickCount > 0 ? p.pickNumSum / p.pickCount : 0;
    const currentAdp  = STATE.recentAdp?.[p.aid] || yourAvgPick;
    return {
      aid:         p.aid,
      playerId:    p.playerId,
      name:        p.name,
      pos:         p.pos,
      exposure:    Math.round((p.pickCount / totalDrafts) * 100),
      pickCount:   p.pickCount,
      yourAvgPick: Math.round(yourAvgPick * 10) / 10,
      currentAdp:  Math.round(currentAdp * 10) / 10,
      delta:       Math.round((yourAvgPick - currentAdp) * 10) / 10,
      posRank:     p.posRank,
      imageUrl:    p.imageUrl,
    };
  });

  return stats.filter(s => s.exposure > 0);
}

function computeStats() {
  // Build global current ADP: for each player, use projection_adp from their most recent pick
  const sortedDrafts = [...STATE.drafts]
    .filter(d => d.draft_at)
    .sort((a, b) => new Date(b.draft_at) - new Date(a.draft_at));

  STATE.recentAdp = {};
  sortedDrafts.forEach(draft => {
    const draftId = draft._entryId || draft.user_draft_entry_id || draft.id;
    const picks = STATE.draftPicks[draftId] || [];
    picks.forEach(pick => {
      const aid = pick.appearance_id;
      const projAdp = parseFloat(pick.projection_adp);
      if (!aid || !projAdp) return;
      // Only store if we haven't seen a more recent pick for this player yet
      if (!STATE.recentAdp[aid]) STATE.recentAdp[aid] = projAdp;
    });
  });
  console.log('Recent ADP entries:', Object.keys(STATE.recentAdp).length);
  STATE.computed.playerStats = computePlayerStats(STATE.drafts);
  console.log('playerStats total:', STATE.computed.playerStats.length);

  // Build draft profiles
  STATE.computed.draftProfiles = STATE.drafts.map(draft => {
    const draftId = draft._entryId || draft.user_draft_entry_id || draft.id;
    const picks   = STATE.draftPicks[draftId] || [];

    // Enrich picks with player data
    const enriched = picks.map(pick => {
      const app    = STATE.appearances[pick.appearance_id];
      const player = app ? STATE.players[app.player_id] : null;
      return {
        number: pick.number || 0,
        round: Math.ceil((pick.number || 1) / PICKS_PER_ROUND),
        pos: player ? player.position_name : '?',
        name: player ? `${player.first_name} ${player.last_name}` : 'Unknown',
        adp: app ? parseFloat(app.adp) || 0 : 0,
        aid: pick.appearance_id
      };
    }).filter(p => p.round > 0).sort((a, b) => a.number - b.number);

    const early6 = enriched.filter(p => p.round <= ARCHETYPE_ROUND_WINDOW);
    const early5 = enriched.filter(p => p.round <= 5);
    const early4  = enriched.filter(p => p.round <= 4);
    const rbsEarly6 = early6.filter(p => p.pos === 'RB').length;
    const rbsEarly5 = early5.filter(p => p.pos === 'RB').length;
    const qbRound   = enriched.find(p => p.pos === 'QB')?.round || 99;
    const wrsFirst4 = early4.filter(p => p.pos === 'WR').length;
    const teFirst4  = early4.filter(p => p.pos === 'TE').length;

    const archetypes = [];
    if (rbsEarly6 === 0)                        archetypes.push('ZERO_RB');
    else if (rbsEarly6 === 1)                   archetypes.push('HERO_RB');
    else if (rbsEarly5 >= 3)                    archetypes.push('ROBUST_RB');
    if (qbRound <= 5)                           archetypes.push('ELITE_QB');
    else if (qbRound >= 10)                     archetypes.push('LATE_QB');
    if (wrsFirst4 >= 3)                         archetypes.push('WR_PREMIUM');
    if (teFirst4 >= 1)                          archetypes.push('ELITE_TE');
    if (archetypes.length === 0)                archetypes.push('BALANCED');

    return {
      draftId,
      title: draft.title || `Draft ${draftId.slice(0,8)}`,
      draftAt: draft.draft_at || draft.created_at || '',
      entryCount: draft.entry_count || PICKS_PER_ROUND,
      tournamentTitle: draft.tournament_title || '',
      archetypes,
      picks: enriched.slice(0, 20),
      posCounts: {
        QB: enriched.filter(p => p.pos === 'QB').length,
        RB: enriched.filter(p => p.pos === 'RB').length,
        WR: enriched.filter(p => p.pos === 'WR').length,
        TE: enriched.filter(p => p.pos === 'TE').length,
      },
      proj: Math.round(enriched.reduce((sum, pick) => {
        const app = STATE.appearances[pick.aid];
        return sum + (parseFloat(app?.projection?.points) || 0);
      }, 0) * 10) / 10,
      draftNativeId: draft.id,
    };
  });

  // Advance % — rank by proj within each draft
  const draftGroups = {};
  STATE.computed.draftProfiles.forEach(p => {
    const key = p.draftNativeId || p.draftId;
    if (!draftGroups[key]) draftGroups[key] = [];
    draftGroups[key].push(p);
  });
  STATE.computed.draftProfiles.forEach(p => {
    const key = p.draftNativeId || p.draftId;
    const group = draftGroups[key];
    if (group.length <= 1) {
      p.advancePct = null;
    } else {
      const sorted = [...group].sort((a, b) => b.proj - a.proj);
      const rank = sorted.findIndex(g => g.draftId === p.draftId) + 1;
      const total = group.length;
      p.advancePct = Math.max(0, Math.round(((total - rank + 1) / total) * 100));
      p.draftRank = rank;
      p.draftSize = total;
    }
  });

  // Pre-compute luck scores for all draft profiles
  STATE.computed.draftProfiles.forEach(profile => {
    const picks = STATE.draftPicks[profile.draftId] || [];
    const enriched = picks.map(pick => {
      const app = STATE.appearances[pick.appearance_id];
      const player = app ? STATE.players[app.player_id] : null;
      if (!player) return null;
      const projAdp = parseFloat(pick.projection_adp) || 0;
      const pickNum = pick.number || 0;
      const round = Math.ceil(pickNum / 12);
      const delta = projAdp > 0 ? pickNum - projAdp : 0;
      return { round, delta, pos: player.position_name, teamId: player.team_id };
    }).filter(Boolean);

    const qbTeamIds = new Set(enriched.filter(p => p.pos === 'QB').map(p => p.teamId).filter(Boolean));
    let raw = 0;
    enriched.forEach(p => {
      if (p.delta <= 0) return;
    const weight = p.round <= 14 ? (15 - p.round) / 14 : 0.2;
      const stackBonus = (p.pos !== 'QB' && qbTeamIds.has(p.teamId)) ? 1.25 : 1;
      raw += p.delta * weight * stackBonus;
    });
    profile._luckRaw = Math.round(raw * 10) / 10;

    const s = profile._luckRaw;
    if (s >= 25)      profile._luckGrade = 'S';
    else if (s >= 20) profile._luckGrade = 'A';
    else if (s >= 15) profile._luckGrade = 'B';
    else if (s >= 10) profile._luckGrade = 'C';
    else if (s >= 5)  profile._luckGrade = 'D';
    else              profile._luckGrade = 'F';
  });
}

// ---
//  RENDER
// ---
function renderAll() {
  renderMetrics();
  // Build vmap tournament buttons from real data
  const tournaments = [...new Set(STATE.drafts.map(d => d.tournament_title).filter(Boolean))].sort();
  document.getElementById('vmap-tournament-btns').innerHTML = tournaments.map(t =>
    `<button class="filter-btn vmap-t" data-vmap-tournament="${t}"  style="font-size:10px;">${t}</button>`
  ).join('');
  buildStacksTournamentButtons();
  buildExpTournamentButtons();
  renderBubbleChart();
  renderMispriceList();
  renderRosterView();
}

function renderMetrics() {
  const rosterActive = document.getElementById('view-roster')?.classList.contains('active');
  const pairsActive  = document.getElementById('view-pairs')?.classList.contains('active');
  const stacksActive = document.getElementById('view-stacks')?.classList.contains('active');
  const expActive    = document.getElementById('view-exposures')?.classList.contains('active');

  const TOURNAMENT_FEES = {
    'Best Ball Mania VII': 25, 'The Big Board': 10, 'The Dachshund': 8,
    'The Little Board': 3, 'The Puppy': 5, 'The UDFA 2': 2,
    'The UDFA 3': 2, 'The War Room 2': 25,
  };

  // Helper to get filtered drafts for a given tournament filter var
  const getDrafts = (tournFilter) => tournFilter === 'ALL'
    ? STATE.drafts
    : STATE.drafts.filter(d => d.tournament_title === tournFilter);

  const setLabel = (id, text) => {
    const el = document.querySelector(`[data-metric="${id}"]`);
    if (el) el.textContent = text;
  };

  let drafts, stats;

  if (rosterActive) {
    drafts = getDrafts(activeTournamentFilter);
    if (activeArchFilter !== 'ALL') {
      const profileIds = new Set(STATE.computed.draftProfiles.filter(p => p.archetypes.includes(activeArchFilter)).map(p => p.draftId));
      drafts = drafts.filter(d => profileIds.has(d._entryId || d.user_draft_entry_id || d.id));
    }
    stats = computePlayerStats(drafts);

    // Bespoke roster metrics
    setLabel('top-value', 'Top Exposure');
    setLabel('most-overpaid', 'Top Build');

    document.getElementById('m-entries').textContent = drafts.length;
    document.getElementById('m-players').textContent = '$' + drafts.reduce((s,d) => s + (TOURNAMENT_FEES[d.tournament_title]||0), 0).toLocaleString() || '—';
    document.getElementById('m-max-exp').textContent = stats.length ? stats.reduce((a,b) => a.exposure > b.exposure ? a : b).exposure + '%' : '—';

    // Top exposure player
    const topExp = stats.length ? stats.reduce((a,b) => a.exposure > b.exposure ? a : b) : null;
    const topVal = document.getElementById('m-top-value');
    topVal.textContent = topExp ? topExp.name : '—';
    topVal.style.color = topExp ? 'var(--green)' : '';

    // Favorite build = most common archetype
    const counts = { ZERO_RB:0, HERO_RB:0, ROBUST_RB:0, ELITE_QB:0, LATE_QB:0, WR_PREMIUM:0, ELITE_TE:0, BALANCED:0 };
    STATE.computed.draftProfiles.filter(p => drafts.some(d => (d._entryId||d.id) === p.draftId))
      .forEach(p => p.archetypes.forEach(a => { if (counts[a] !== undefined) counts[a]++; }));
    const favBuild = Object.entries(counts).sort((a,b) => b[1]-a[1])[0];
    const topOver = document.getElementById('m-top-over');
    topOver.textContent = favBuild && favBuild[1] > 0 ? ARCH_LABELS[favBuild[0]]?.label : '—';
    topOver.style.color = favBuild && favBuild[1] > 0 ? 'var(--green)' : '';

  } else if (expActive) {
    const drafts = expTournamentFilter === 'ALL' ? STATE.drafts : STATE.drafts.filter(d => d.tournament_title === expTournamentFilter);
    const stats = computePlayerStats(drafts);
    setLabel('top-value', 'Top Exposure');
    setLabel('most-overpaid', 'Top Value');
    document.getElementById('m-entries').textContent = drafts.length;
    document.getElementById('m-players').textContent = '$' + drafts.reduce((s,d) => s + (TOURNAMENT_FEES[d.tournament_title]||0), 0).toLocaleString() || '—';
    const topExpP = stats.length ? stats.reduce((a,b) => a.exposure > b.exposure ? a : b) : null;
    document.getElementById('m-max-exp').textContent = topExpP ? topExpP.exposure + '%' : '—';
    const topVal = document.getElementById('m-top-value');
    topVal.textContent = topExpP ? topExpP.name : '—';
    topVal.style.color = topExpP ? 'var(--green)' : '';
    const bestVal = stats.filter(s => s.delta > 2).sort((a,b) => b.delta - a.delta)[0];
    const topOver = document.getElementById('m-top-over');
    topOver.textContent = bestVal ? bestVal.name : '—';
    topOver.style.color = bestVal ? 'var(--green)' : '';

  } else if (pairsActive) {
    const tournFilter = pairsTournamentFilter;
    drafts = getDrafts(tournFilter);
    stats = computePlayerStats(drafts);

    setLabel('top-value', 'Most Paired');
    setLabel('most-overpaid', 'Top Co-Draft');

    document.getElementById('m-entries').textContent = drafts.length;
    document.getElementById('m-players').textContent = '$' + drafts.reduce((s,d) => s + (TOURNAMENT_FEES[d.tournament_title]||0), 0).toLocaleString() || '—';
    document.getElementById('m-max-exp').textContent = stats.length ? stats.reduce((a,b) => a.exposure > b.exposure ? a : b).exposure + '%' : '—';

    // Most paired = player with most co-draft connections
    if (selectedPairsAid) {
      const coMap = getPairsCoMap(drafts);
      const partners = coMap[selectedPairsAid] || {};
      const topPartner = Object.entries(partners).sort((a,b) => b[1]-a[1])[0];
      const partnerStats = stats.find(s => s.aid === topPartner?.[0]);
      const topVal = document.getElementById('m-top-value');
      const topOver = document.getElementById('m-top-over');
      const searchedPlayer = stats.find(s => s.aid === selectedPairsAid) ||
        computePlayerStats(STATE.drafts).find(s => s.aid === selectedPairsAid);
      topVal.textContent = searchedPlayer ? searchedPlayer.name : '—';
      topVal.style.color = 'var(--green)';
      topOver.textContent = partnerStats ? partnerStats.name + ' (' + topPartner[1] + ')' : '—';
      topOver.style.color = partnerStats ? 'var(--te)' : '';
    } else {
      document.getElementById('m-top-value').textContent = '—';
      document.getElementById('m-top-over').textContent = '—';
      document.getElementById('m-top-value').style.color = '';
      document.getElementById('m-top-over').style.color = '';
    }

  } else if (stacksActive) {
    const tournFilter = stacksTournamentFilter;
    drafts = getDrafts(tournFilter);
    stats = computePlayerStats(drafts);

    setLabel('top-value', 'Top QB Stack');
    setLabel('most-overpaid', 'Top Team');

    document.getElementById('m-entries').textContent = drafts.length;
    document.getElementById('m-players').textContent = '$' + drafts.reduce((s,d) => s + (TOURNAMENT_FEES[d.tournament_title]||0), 0).toLocaleString() || '—';
    document.getElementById('m-max-exp').textContent = stats.length ? stats.reduce((a,b) => a.exposure > b.exposure ? a : b).exposure + '%' : '—';

    // Top QB = most drafted QB
    const qbStats = stats.filter(s => s.pos === 'QB').sort((a,b) => b.pickCount - a.pickCount);
    const topVal = document.getElementById('m-top-value');
    const topOver = document.getElementById('m-top-over');
    topVal.textContent = qbStats[0] ? qbStats[0].name : '—';
    topVal.style.color = qbStats[0] ? 'var(--qb)' : '';
    // Top team = NFL team with most total stack instances across all drafts
    const teamStackCounts = {};
    STATE.computed.draftProfiles
      .filter(p => drafts.some(d => (d._entryId||d.id) === p.draftId))
      .forEach(p => {
        const picks = STATE.draftPicks[p.draftId] || [];
        const qbTeamIds = new Set(
          picks.filter(pk => STATE.players[STATE.appearances[pk.appearance_id]?.player_id]?.position_name === 'QB')
               .map(pk => STATE.players[STATE.appearances[pk.appearance_id]?.player_id]?.team_id).filter(Boolean)
        );
        picks.forEach(pk => {
          const pl = STATE.players[STATE.appearances[pk.appearance_id]?.player_id];
          if (pl && pl.position_name !== 'QB' && qbTeamIds.has(pl.team_id)) {
            teamStackCounts[pl.team_id] = (teamStackCounts[pl.team_id] || 0) + 1;
          }
        });
      });
    const topTeamEntry = Object.entries(teamStackCounts).sort((a,b) => b[1]-a[1])[0];
    const topTeamObj = topTeamEntry ? STATE.teams[topTeamEntry[0]] : null;
    const topTeamName = topTeamObj ? (topTeamObj.abbr || topTeamObj.name || topTeamObj.city || '—') : '—';
    topOver.textContent = topTeamEntry ? topTeamName + ' (' + topTeamEntry[1] + ')' : '—';
    topOver.style.color = topTeamEntry ? 'var(--green)' : '';

  } else {
    // Value map
    drafts = getDrafts(valueMapTournamentFilter);
    const allStats = STATE.computed.playerStats;
    stats = activePosFilter === 'ALL' ? allStats : allStats.filter(s => s.pos === activePosFilter);

    setLabel('top-value', 'Top Value');
    setLabel('most-overpaid', 'Most Overpaid');

    document.getElementById('m-entries').textContent = drafts.length;
    document.getElementById('m-players').textContent = '$' + drafts.reduce((s,d) => s + (TOURNAMENT_FEES[d.tournament_title]||0), 0).toLocaleString() || '—';
    document.getElementById('m-max-exp').textContent = stats.length ? stats.reduce((a,b) => a.exposure > b.exposure ? a : b).exposure + '%' : '—';

    const values = stats.filter(s => s.delta > 2).sort((a,b) => b.delta - a.delta);
    const overs  = stats.filter(s => s.delta < -2).sort((a,b) => a.delta - b.delta);
    const topVal = document.getElementById('m-top-value');
    const topOver = document.getElementById('m-top-over');
    if (values[0]) { topVal.textContent = values[0].name; topVal.style.color = 'var(--green)'; }
    else           { topVal.textContent = '—'; topVal.style.color = ''; }
    if (overs[0])  { topOver.textContent = overs[0].name; topOver.style.color = 'var(--orange)'; }
    else           { topOver.textContent = '—'; topOver.style.color = ''; }
  }
}

function buildBubbleDatasets(posFilter) {
  const stats = STATE.computed.playerStats;
  const filtered = posFilter === 'ALL' ? stats : stats.filter(s => s.pos === posFilter);
  const groups = {};
  filtered.forEach(s => {
    if (!groups[s.pos]) groups[s.pos] = [];
    groups[s.pos].push({
      x: s.currentAdp,
      y: s.yourAvgPick,
      r: Math.max(4, s.exposure * 0.5),
      stat: s
    });
  });
  return Object.entries(groups).map(([pos, data]) => ({
    label: pos,
    data,
    backgroundColor: POS_BG[pos],
    borderColor: POS_COLOR[pos],
    borderWidth: 1.5,
    hoverBorderWidth: 2,
    hoverBackgroundColor: POS_COLOR[pos] + '44',
    hoverBorderColor: POS_COLOR[pos],
  }));
}

function fairValuePlugin() {
  return {
    id: 'fairLine',
    beforeDatasetsDraw(chart) {
      const { ctx, scales: { x, y } } = chart;
      const x1 = x.getPixelForValue(x.min), y1 = y.getPixelForValue(x.min);
      const x2 = x.getPixelForValue(x.max), y2 = y.getPixelForValue(x.max);
      ctx.save();
      ctx.setLineDash([4, 7]);
      ctx.strokeStyle = 'rgba(74,222,128,0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      ctx.restore();
    }
  };
}

function quadrantPlugin() {
  return {
    id: 'quadLabels',
    afterDraw(chart) {
      const { ctx, chartArea: { left, right, top, bottom } } = chart;
      ctx.save();
      ctx.font = '10px "DM Mono", monospace';
      ctx.fillStyle = 'rgba(74,222,128,0.2)';
      ctx.textAlign = 'left';
      ctx.fillText('getting value ↙', left + 6, bottom - 10);
      ctx.fillStyle = 'rgba(251,146,60,0.2)';
      ctx.textAlign = 'right';
      ctx.fillText('overpaying ↗', right - 6, top + 16);
      ctx.restore();
    }
  };
}

function renderBubbleChart() {
  if (bubbleChart) { bubbleChart.destroy(); bubbleChart = null; }
  const stats = STATE.computed.playerStats;
  if (!stats.length) return;

  const maxVal = Math.max(...stats.map(s => Math.max(s.currentAdp, s.yourAvgPick))) + 10;
  const ctx = document.getElementById('bubbleChart').getContext('2d');

  bubbleChart = new Chart(ctx, {
    type: 'bubble',
    plugins: [fairValuePlugin(), quadrantPlugin()],
    data: { datasets: buildBubbleDatasets(activePosFilter) },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
      scales: {
        x: {
          title: { display: true, text: 'Current ADP →', color: '#4b5563', font: { size: 10, family: "'DM Mono', monospace" } },
          min: 0, max: maxVal,
          grid: { color: '#131920' },
          ticks: { color: '#4b5563', font: { size: 10, family: "'DM Mono', monospace" }, maxTicksLimit: 10 },
          border: { color: '#1e2530' }
        },
        y: {
          title: { display: true, text: '← Your avg draft price', color: '#4b5563', font: { size: 10, family: "'DM Mono', monospace" } },
          min: 0, max: maxVal,
          grid: { color: '#131920' },
          ticks: { color: '#4b5563', font: { size: 10, family: "'DM Mono', monospace" }, maxTicksLimit: 10 },
          border: { color: '#1e2530' }
        }
      },
      layout: { padding: { top: 10, right: 20 } },
      animation: { duration: 400 }
    }
  });

  const canvas = document.getElementById('bubbleChart');
  const tooltip = document.getElementById('tooltip');

  canvas.addEventListener('mousemove', e => {
    const pts = bubbleChart.getElementsAtEventForMode(e, 'nearest', { intersect: true }, true);
    if (pts.length) {
      const d = bubbleChart.data.datasets[pts[0].datasetIndex].data[pts[0].index];
      const s = d.stat;
      const delta = s.delta;
      document.getElementById('tt-name').textContent = s.name;
      document.getElementById('tt-pos').textContent = s.pos;
      document.getElementById('tt-exp').textContent = s.exposure + '%';
      document.getElementById('tt-count').textContent = s.pickCount + ' drafts';
      document.getElementById('tt-adp').textContent = s.currentAdp.toFixed(1);

      const yoursEl = document.getElementById('tt-yours');
      yoursEl.textContent = s.yourAvgPick.toFixed(1);
      yoursEl.className = 'tt-val' + (delta < -1 ? ' early' : delta > 1 ? ' late' : '');

      const deltaEl = document.getElementById('tt-delta');
      const sign = delta > 0 ? '+' : '';
      deltaEl.textContent = sign + delta.toFixed(1) + (delta > 1 ? ' (value)' : delta < -1 ? ' (overpay)' : ' (market)');
      deltaEl.className = 'tt-val' + (delta > 1 ? ' early' : delta < -1 ? ' late' : '');

      document.getElementById('tt-rank').textContent = s.pos + s.posRank;

      tooltip.style.display = 'block';
      const tx = Math.min(e.clientX + 14, window.innerWidth - 220);
      tooltip.style.left = tx + 'px';
      tooltip.style.top = (e.clientY - 10) + 'px';
      canvas.style.cursor = 'pointer';
    } else {
      tooltip.style.display = 'none';
      canvas.style.cursor = 'default';
    }
  });

  canvas.addEventListener('mouseleave', () => { tooltip.style.display = 'none'; });
}

function renderMispriceList() {
  const allStats = STATE.computed.playerStats;
  const stats = activePosFilter === 'ALL' ? allStats : allStats.filter(s => s.pos === activePosFilter);

  const best  = [...stats].filter(s => s.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 15);
  const worst = [...stats].filter(s => s.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 15);

  function row(s) {
    const isPos = s.delta > 0;
    const cls = isPos ? 'delta-early' : 'delta-late';
    const sign = isPos ? '+' : '';
    return `
      <div class="player-row" 
        onmouseenter="showSidebarTooltip(event, '${s.aid}')"
        onmousemove="moveSidebarTooltip(event)"
        onmouseleave="hideSidebarTooltip()">
        <div class="pos-dot ${s.pos}"></div>
        <div class="player-name">${s.name}</div>
        <div class="delta-badge ${cls}">${sign}${s.delta.toFixed(1)}</div>
      </div>`;
  }

  document.getElementById('best-picks-list').innerHTML  = best.map(row).join('');
  document.getElementById('worst-picks-list').innerHTML = worst.map(row).join('');
}

const ARCH_LABELS = {
  ZERO_RB:    { label: 'Zero RB',    cls: 'arch-zerorb' },
  HERO_RB:    { label: 'Hero RB',    cls: 'arch-herorb' },
  ROBUST_RB:  { label: 'Robust RB',  cls: 'arch-robustrb' },
  ELITE_QB:   { label: 'Elite QB',   cls: 'arch-eliteqb' },
  LATE_QB:    { label: 'Late QB',    cls: 'arch-lateqb' },
  WR_PREMIUM: { label: 'WR Premium', cls: 'arch-wrpremium' },
  ELITE_TE:   { label: 'Elite TE',   cls: 'arch-eliteqb' },
  BALANCED:   { label: 'Balanced',   cls: 'arch-lateqb' }
};

function renderRosterView() {
  const profiles = STATE.computed.draftProfiles;

  // Build tournament filter buttons dynamically
  const tournaments = [...new Set(profiles.map(p => p.tournamentTitle).filter(Boolean))].sort();
  document.getElementById('tournament-btns').innerHTML = tournaments.map(t =>
    `<button class="archetype-btn${activeTournamentFilter === t ? ' active' : ''}" data-tournament="${t}" >${t}</button>`
  ).join('');

  // Also restore the All button active state
  const allBtn = document.querySelector('[data-tournament="ALL"]');
  if (allBtn) allBtn.classList.toggle('active', activeTournamentFilter === 'ALL');

  // Filter profiles to current tournament selection before counting
  const filteredProfiles = activeTournamentFilter === 'ALL'
    ? profiles
    : profiles.filter(p => p.tournamentTitle === activeTournamentFilter);

  // Summary counts scoped to filtered profiles
  const counts = { ZERO_RB:0, HERO_RB:0, ROBUST_RB:0, ELITE_QB:0, LATE_QB:0, WR_PREMIUM:0, ELITE_TE:0, BALANCED:0 };
  filteredProfiles.forEach(p => p.archetypes.forEach(a => { if (counts[a] !== undefined) counts[a]++; }));

  const maxCount = Math.max(...Object.values(counts), 1);
  const archColors = {
    ZERO_RB: 'var(--wr)', HERO_RB: 'var(--rb)', ROBUST_RB: 'var(--qb)',
    ELITE_QB: 'var(--te)', LATE_QB: '#6b7280', WR_PREMIUM: '#f59e0b', ELITE_TE: '#e879f9', BALANCED: '#4b5563'
  };

  document.getElementById('arch-summary').innerHTML = `
    <div style="display:flex; align-items:flex-end; gap:6px; height:160px; padding:0 0 0 0;">
      ${Object.entries(counts).map(([key, val]) => {
        const barHeight = val > 0 ? Math.max(8, Math.round((val / maxCount) * 110)) : 3;
        const color = archColors[key];
        const isActive = activeArchFilter === key;
        return `
          <div style="flex:1; display:flex; flex-direction:column; align-items:center; gap:3px; justify-content:flex-end; min-width:0; cursor:pointer; opacity:${isActive ? '1' : '0.85'};"
            data-arch-key="${key}"
            >
            <div style="font-family:'Syne',sans-serif; font-size:14px; font-weight:700; color:${val > 0 ? color : 'var(--text3)'}; line-height:1;">${val}</div>
            <div style="width:100%; border-radius:3px 3px 0 0; background:${color}; opacity:${val > 0 ? '0.85' : '0.15'}; height:${barHeight}px; outline:${isActive ? '2px solid ' + color : 'none'};"></div>
            <div style="font-size:11px; color:${isActive ? color : 'var(--text3)'}; text-align:center; letter-spacing:0.02em; line-height:1.2; overflow:hidden; width:100%; font-weight:${isActive ? '700' : '400'};">${ARCH_LABELS[key]?.label?.replace(' ', '\n') || key}</div>
          </div>`;
      }).join('')}
    </div>
  `;

  renderDraftCards(activeArchFilter, activeTournamentFilter);
}

function renderDraftCards(archFilter, tournamentFilter) {
  const profiles = STATE.computed.draftProfiles;
  let filtered = profiles;
  if (archFilter && archFilter !== 'ALL') filtered = filtered.filter(p => p.archetypes.includes(archFilter));
  if (tournamentFilter && tournamentFilter !== 'ALL') filtered = filtered.filter(p => p.tournamentTitle === tournamentFilter);
  if (activePlayerSearch) {
    const q = activePlayerSearch.toLowerCase();
    filtered = filtered.filter(p =>
      p.picks && p.picks.some(pick => (pick.name || '').toLowerCase().includes(q))
    );
  }

  if (activeSort === 'newest') {
    filtered = [...filtered].sort((a, b) => new Date(b.draftAt) - new Date(a.draftAt));
  } else if (activeSort === 'oldest') {
    filtered = [...filtered].sort((a, b) => new Date(a.draftAt) - new Date(b.draftAt));
  } else if (activeSort === 'luckiest') {
    filtered = [...filtered].sort((a, b) => (b._luckRaw || 0) - (a._luckRaw || 0));
  } else if (activeSort === 'proj') {
    filtered = [...filtered].sort((a, b) => (b.proj || 0) - (a.proj || 0));
  } else if (activeSort === 'advance') {
    filtered = [...filtered].sort((a, b) => (b.simAdvancePct ?? -1) - (a.simAdvancePct ?? -1));
  }

  const grid = document.getElementById('roster-grid');

  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state"><div class="empty-state-title">No drafts match this filter</div></div>`;
    return;
  }

  grid.innerHTML = filtered.map(p => {
    const archTags = p.archetypes.map(a =>
      `<span class="arch-tag ${ARCH_LABELS[a]?.cls || ''}">${ARCH_LABELS[a]?.label || a}</span>`
    ).join('');

    const dateStr = p.draftAt ? new Date(p.draftAt).toLocaleDateString('en-US', { month:'short', day:'numeric' }) : '';

    const picksHtml = p.picks.map(pick => `
      <div class="roster-pick">
        <span class="pick-round">${pick.round}</span>
        <span class="pick-pos ${pick.pos}">${pick.pos}</span>
        <span class="pick-name">${pick.name}</span>
        <span class="pick-adp">${pick.adp > 0 ? pick.adp.toFixed(0) : ''}</span>
      </div>
    `).join('');

    return `
      <div class="draft-card" data-draft-id="${p.draftId}" style="cursor:pointer;">\
        <div class="draft-card-header">
          <div>
            <div class="draft-title">${p.title}</div>
            <div class="draft-meta">${dateStr}${dateStr ? ' · ' : ''}${p.posCounts ? `${p.posCounts.QB}-${p.posCounts.RB}-${p.posCounts.WR}-${p.posCounts.TE}` : `${p.entryCount}-team`}</div>
          </div>
          <div style="display:flex; flex-direction:column; align-items:flex-end; gap:5px;">
            <div class="draft-archetypes">${archTags}</div>
            ${p.simAdvancePct != null ? (() => {
              const pct = p.simAdvancePct;
              const color = pct >= 40 ? '#4ade80' : pct >= 25 ? '#facc15' : pct >= 12 ? '#fb923c' : '#f87171';
              return `<div style="font-family:'Syne',sans-serif; font-size:13px; font-weight:700; color:${color}; letter-spacing:-0.3px;">${pct}% <span style="font-size:9px; color:var(--text3); font-weight:400; letter-spacing:0.04em;">ADV</span></div>`;
            })() : ''}
          </div>
        </div>
        <div class="draft-roster">${picksHtml}</div>
      </div>
    `;
  }).join('');
}

// ---
//  UI INTERACTIONS
// ---
function filterValueMapTournament(btn) {
  document.querySelectorAll('[data-vmap-tournament]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  valueMapTournamentFilter = btn.dataset.vmapTournament;
  console.log('Tournament switch | activePosFilter:', activePosFilter);
  const filteredDrafts = valueMapTournamentFilter === 'ALL'
    ? STATE.drafts
    : STATE.drafts.filter(d => d.tournament_title === valueMapTournamentFilter);
  STATE.computed.playerStats = computePlayerStats(filteredDrafts);

  if (bubbleChart) {
    console.log('Updating chart with pos filter:', activePosFilter);
    bubbleChart.data.datasets = buildBubbleDatasets(activePosFilter);
    bubbleChart.update();
  } else {
    renderBubbleChart();
  }
  renderMetrics();
  renderMispriceList();
}

function showSidebarTooltip(e, aid) {
  const s = STATE.computed.playerStats.find(p => p.aid === aid);
  if (!s) return;
  const delta = s.delta;
  document.getElementById('tt-name').textContent = s.name;
  document.getElementById('tt-pos').textContent = s.pos;
  document.getElementById('tt-exp').textContent = s.exposure + '%';
  document.getElementById('tt-count').textContent = s.pickCount + ' drafts';
  document.getElementById('tt-adp').textContent = s.currentAdp.toFixed(1);

  const yoursEl = document.getElementById('tt-yours');
  yoursEl.textContent = s.yourAvgPick.toFixed(1);
  yoursEl.className = 'tt-val' + (delta > 1 ? ' early' : delta < -1 ? ' late' : '');

  const deltaEl = document.getElementById('tt-delta');
  const sign = delta > 0 ? '+' : '';
  deltaEl.textContent = sign + delta.toFixed(1) + (delta > 1 ? ' (value)' : delta < -1 ? ' (overpay)' : ' (market)');
  deltaEl.className = 'tt-val' + (delta > 1 ? ' early' : delta < -1 ? ' late' : '');

  document.getElementById('tt-rank').textContent = s.pos + s.posRank;

  const tooltip = document.getElementById('tooltip');
  tooltip.style.display = 'block';
  tooltip.style.left = (e.clientX - 210) + 'px';
  tooltip.style.top = (e.clientY - 10) + 'px';
}

function moveSidebarTooltip(e) {
  const tooltip = document.getElementById('tooltip');
  tooltip.style.left = (e.clientX - 210) + 'px';
  tooltip.style.top = (e.clientY - 10) + 'px';
}

function hideSidebarTooltip() {
  document.getElementById('tooltip').style.display = 'none';
}

function filterBubbles(btn) {
  document.querySelectorAll('.filter-btn[data-pos]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  activePosFilter = btn.dataset.pos;
  if (bubbleChart) {
    bubbleChart.data.datasets = buildBubbleDatasets(activePosFilter);
    bubbleChart.update();
  }
  renderMetrics();
  renderMispriceList();
}

function toggleArchFromChart(key) {
  const newFilter = activeArchFilter === key ? 'ALL' : key;
  const btn = document.querySelector(`[data-arch="${newFilter}"]`) || document.querySelector('[data-arch="ALL"]');
  if (btn) filterDrafts(btn);
  else {
    activeArchFilter = newFilter;
    renderRosterView();
    renderMetrics();
  }
}

function filterDrafts(btn) {
  document.querySelectorAll('[data-arch]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  activeArchFilter = btn.dataset.arch;
  renderDraftCards(activeArchFilter, activeTournamentFilter);
  renderMetrics();
}

function filterTournament(btn) {
  document.querySelectorAll('[data-tournament]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  activeTournamentFilter = btn.dataset.tournament;
  renderRosterView();
  renderMetrics();
}

function showView(view, btn) {
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-' + view).classList.add('active');
  renderMetrics();
  if (view === 'stacks') renderStacks();
  if (view === 'exposures') renderExposuresTable();
  if (view === 'pairs' && STATE.computed.playerStats.length > 0) {
    // nothing to init — search-driven
  }
}

// ---
//  WEEK 17 MATCHUPS
// ---
// Each pair is [away, home] using full team names matching Underdog's team data
// Week 17 matchups — keyed by NFL team abbreviation as used in Underdog
const WEEK17_PAIRS = [
  ['BAL','CIN'], ['WAS','JAX'], ['KC','LAC'],  ['DEN','NE'],
  ['LAR','TB'],  ['NO','ATL'],  ['SEA','CAR'], ['IND','CLE'],
  ['NYG','DAL'], ['BUF','MIA'], ['MIN','NYJ'], ['PIT','TEN'],
  ['LV','ARI'],  ['DET','CHI'], ['PHI','SF'],  ['HOU','GB'],
];

// Given enriched roster players, return matched W17 pairs where both teams are represented
function getW17MatchupPairs(players) {
  const abbrToPlayers = {};
  players.forEach(p => {
    const abbr = STATE.teams[p.teamId]?.abbr;
    if (!abbr) return;
    if (!abbrToPlayers[abbr]) abbrToPlayers[abbr] = [];
    abbrToPlayers[abbr].push(p);
  });
  const pairs = [];
  for (const [teamA, teamB] of WEEK17_PAIRS) {
    if (abbrToPlayers[teamA]?.length > 0 && abbrToPlayers[teamB]?.length > 0) {
      pairs.push({ label: `${teamA} vs ${teamB}`, players: [...abbrToPlayers[teamA], ...abbrToPlayers[teamB]] });
    }
  }
  return pairs;
}

function getWeek17Game(aid) {
  const player = STATE.players[STATE.appearances[aid]?.player_id];
  if (!player?.team_id) return null;
  const abbr = STATE.teams[player.team_id]?.abbr;
  if (!abbr) return null;
  return WEEK17_PAIRS.findIndex(([a, b]) => a === abbr || b === abbr);
}

let pairsCoMap = null;
let selectedPairsAid = null;
let pairsTournamentFilter = 'ALL';
let pairsPosFilter = 'ALL';

// --- EXPOSURES STATE ---
let expPosFilter = 'ALL';
let expTournamentFilter = 'ALL';
let expSortCol = 'exposure';
let expSortDir = 'desc'; // 'asc' | 'desc'
let expSelectedAid = null;

function filterPairsPos(btn) {
  document.querySelectorAll('[data-pairs-pos]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  pairsPosFilter = btn.dataset.pairsPos;
  if (selectedPairsAid) selectPairsPlayer(selectedPairsAid);
}

function getPairsCoMap(drafts) {
  // Build co-occurrence map keyed by player_id (not aid) so players
  // drafted across multiple slates (different aids) are correctly merged.
  const coMap = {};
  drafts.forEach(draft => {
    const draftId = draft._entryId || draft.user_draft_entry_id || draft.id;
    const picks = STATE.draftPicks[draftId] || [];
    // Resolve each pick to a player_id, deduplicate within this roster
    const playerIds = [...new Set(
      picks.map(p => {
        const app = STATE.appearances[p.appearance_id];
        return app ? app.player_id : null;
      }).filter(Boolean)
    )];
    for (let i = 0; i < playerIds.length; i++) {
      for (let j = i + 1; j < playerIds.length; j++) {
        const a = playerIds[i], b = playerIds[j];
        if (!coMap[a]) coMap[a] = {};
        if (!coMap[b]) coMap[b] = {};
        coMap[a][b] = (coMap[a][b] || 0) + 1;
        coMap[b][a] = (coMap[b][a] || 0) + 1;
      }
    }
  });
  return coMap;
}

function getFilteredPairsDrafts() {
  return pairsTournamentFilter === 'ALL'
    ? STATE.drafts
    : STATE.drafts.filter(d => d.tournament_title === pairsTournamentFilter);
}

function filterPairsTournament(btn) {
  document.querySelectorAll('[data-pairs-tournament]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  pairsTournamentFilter = btn.dataset.pairsTournament;
  if (selectedPairsAid) selectPairsPlayer(selectedPairsAid);
  renderMetrics();
}

function buildPairsTournamentButtons() {
  const el = document.getElementById('pairs-tournament-btns');
  if (!el) return;
  const tournaments = [...new Set(STATE.drafts.map(d => d.tournament_title).filter(Boolean))].sort();
  el.innerHTML = tournaments.map(t =>
    `<button class="archetype-btn" data-pairs-tournament="${t}" >${t}</button>`
  ).join('');
}

function onPairsSearch(val) {
  const dropdown = document.getElementById('pairs-dropdown');
  if (!dropdown) return;
  if (!val.trim()) { dropdown.style.display = 'none'; return; }
  const q = val.toLowerCase();

  // Deduplicate by name — keep highest pickCount entry
  const allStats = computePlayerStats(STATE.drafts);
  const byName = {};
  allStats.forEach(s => {
    if (!s.name.toLowerCase().includes(q)) return;
    if (!byName[s.name] || s.pickCount > byName[s.name].pickCount) byName[s.name] = s;
  });

  const matches = Object.values(byName)
    .sort((a, b) => b.exposure - a.exposure)
    .slice(0, 8);

  if (!matches.length) { dropdown.style.display = 'none'; return; }
  dropdown.style.display = 'block';
  dropdown.innerHTML = matches.map(s => `
    <div data-pairs-aid="${s.aid}"
      style="padding:9px 14px; cursor:pointer; display:flex; align-items:center; gap:10px; border-bottom:1px solid var(--border);"
      >
      <div style="width:6px;height:6px;border-radius:50%;background:${POS_COLOR[s.pos]};flex-shrink:0;"></div>
      <span style="font-size:13px;color:var(--text);flex:1;">${s.name}</span>
      <span style="font-size:11px;color:var(--text3);">${s.pos} · ${s.exposure}%</span>
    </div>
  `).join('');
}

function showPairsDropdown() {
  const el = document.getElementById('pairs-search');
  if (!el) return;
  const val = el.value;
  if (val.trim()) onPairsSearch(val);
}

function selectPairsPlayer(aid) {
  const filteredDrafts = getFilteredPairsDrafts();
  const allStats = computePlayerStats(filteredDrafts);

  // First try exact aid match
  let player = allStats.find(s => s.aid === aid);

  // If not found (different slate has different aid), match by player name
  if (!player) {
    const fullStats = computePlayerStats(STATE.drafts);
    const fullPlayer = fullStats.find(s => s.aid === aid);
    if (fullPlayer) {
      player = allStats.find(s => s.name === fullPlayer.name);
    }
  }

  const pairsResults = document.getElementById('pairs-results');
  if (!player) {
    if (pairsResults) pairsResults.innerHTML = `
      <div class="empty-state"><div class="empty-state-title">This player has no drafts in the selected tournament</div></div>`;
    return;
  }

  selectedPairsAid = player.aid;
  const pairsSearch = document.getElementById('pairs-search');
  const pairsDropdown = document.getElementById('pairs-dropdown');
  if (pairsSearch) pairsSearch.value = player.name;
  if (pairsDropdown) pairsDropdown.style.display = 'none';
  renderPairsResults(player.aid, player, allStats, filteredDrafts);
}

function renderPairsResults(aid, player, allStats, drafts) {
  const results = document.getElementById('pairs-results');
  if (!results) return;

  const coMap = getPairsCoMap(drafts);
  const partners = coMap[aid] || {};
  const totalDrafts = drafts.length;

  const statsById = {};
  allStats.forEach(s => { statsById[s.aid] = s; });

  const ranked = Object.entries(partners)
    .map(([partnerAid, count]) => ({ ...statsById[partnerAid], count, pct: Math.round((count / player.pickCount) * 100) }))
    .filter(p => p.name)
    .filter(p => pairsPosFilter === 'ALL' || p.pos === pairsPosFilter)
    .sort((a, b) => b.count - a.count);

  // Week 17 detection — simple abbr matching
  const anchorPlayer = STATE.players[STATE.appearances[aid]?.player_id];
  const anchorAbbr   = anchorPlayer?.team_id ? STATE.teams[anchorPlayer.team_id]?.abbr : null;
  const anchorPair   = anchorAbbr ? WEEK17_PAIRS.find(([a, b]) => a === anchorAbbr || b === anchorAbbr) : null;

  function isW17Partner(partnerAid) {
    if (!anchorPair) return false;
    const app  = STATE.appearances[partnerAid];
    const pl   = app ? STATE.players[app.player_id] : null;
    const abbr = pl?.team_id ? STATE.teams[pl.team_id]?.abbr : null;
    if (!abbr) return false;
    const [a, b] = anchorPair;
    return abbr === (anchorAbbr === a ? b : a);
  }

  // Group by count
  const groups = {};
  ranked.forEach(p => {
    if (!groups[p.count]) groups[p.count] = [];
    groups[p.count].push(p);
  });
  const sortedCounts = Object.keys(groups).map(Number).sort((a, b) => b - a);

  results.innerHTML = `
    <div style="padding:20px 0 16px; border-bottom:1px solid var(--border); margin-bottom:20px;">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:4px;">
        <div style="width:10px;height:10px;border-radius:50%;background:${POS_COLOR[player.pos]};"></div>
        <span style="font-family:'Syne',sans-serif; font-weight:700; font-size:18px; color:var(--text);">${player.name}</span>
        <span style="font-size:11px; color:var(--text3); margin-left:4px;">${player.pos} · ${player.exposure}% exposure · ${player.pickCount} drafts · ${drafts.length} entries in filter</span>
      </div>
      <div style="font-size:11px; color:var(--text3);">${ranked.length} co-draft partners found${anchorPair ? ' · <span style="color:#f59e0b;">⚡ Week 17 game highlighted</span>' : ''}</div>
    </div>

    ${sortedCounts.map(count => {
      const players = groups[count];
      const label = count === 1 ? '1 team together' : `${count} teams together`;
      return `
        <div style="margin-bottom:24px;">
          <div style="font-size:10px; letter-spacing:0.1em; text-transform:uppercase; color:var(--text3); margin-bottom:10px; display:flex; align-items:center; gap:10px;">
            <span>${label}</span>
            <span style="flex:1; height:1px; background:var(--border);"></span>
            <span>${players.length} player${players.length !== 1 ? 's' : ''}</span>
          </div>
          <div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:8px;">
            ${players.map((p, i) => {
              const isW17 = isW17Partner(p.aid);
              const borderStyle = isW17 ? 'border-color:#92400e;' : '';
              const bgStyle = isW17 ? 'background:rgba(245,158,11,0.07);' : '';
              const w17Badge = isW17 ? `<span style="font-size:9px;background:#92400e;color:#fbbf24;padding:2px 6px;border-radius:3px;letter-spacing:0.06em;margin-left:6px;flex-shrink:0;">WK17</span>` : '';
              return `
                <div style="background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:11px 14px;display:flex;align-items:center;gap:10px;cursor:pointer;${borderStyle}${bgStyle}"
                  
                  
                  data-pairs-aid="${p.aid}">
                  <div style="width:8px;height:8px;border-radius:50%;background:${POS_COLOR[p.pos]};flex-shrink:0;"></div>
                  <div style="flex:1;min-width:0;">
                    <div style="font-size:13px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;">
                      ${p.name}${w17Badge}
                    </div>
                    <div style="font-size:10px;color:var(--text3);margin-top:2px;">${p.pos} · ${p.exposure || 0}% overall exposure</div>
                  </div>
                  <div style="font-size:10px;color:var(--text3);flex-shrink:0;">${p.pct}% of teams</div>
                </div>`;
            }).join('')}
          </div>
        </div>`;
    }).join('')}
  `;
}

// ---
//  EXPOSURES
// ---
function buildExpTournamentButtons() {
  const tournaments = [...new Set(STATE.drafts.map(d => d.tournament_title).filter(Boolean))].sort();
  const el = document.getElementById('exp-tournament-btns');
  if (el) el.innerHTML = tournaments.map(t =>
    `<button class="archetype-btn" data-exp-tournament="${t}">${t}</button>`
  ).join('');
}

function filterExpPos(btn) {
  document.querySelectorAll('[data-exp-pos]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  expPosFilter = btn.dataset.expPos;
  renderExposuresTable();
}

function filterExpTournament(btn) {
  document.querySelectorAll('[data-exp-tournament]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  expTournamentFilter = btn.dataset.expTournament;
  renderExposuresTable();
  renderMetrics();
}

// Exposures search filter
let _expSearchQuery = '';
function filterExpSearch(query) {
  _expSearchQuery = query.toLowerCase().trim();
  renderExposuresTable();
}

function renderExposuresTable() {
  const drafts = expTournamentFilter === 'ALL'
    ? STATE.drafts
    : STATE.drafts.filter(d => d.tournament_title === expTournamentFilter);
  let stats = computePlayerStats(drafts);
  if (expPosFilter !== 'ALL') stats = stats.filter(s => s.pos === expPosFilter);
  // Search filter
  if (_expSearchQuery) stats = stats.filter(s => s.name.toLowerCase().includes(_expSearchQuery));

  // Week 17 — not shown on exposures table, only in roster modal

  // Sort
  stats = [...stats].sort((a, b) => {
    const va = a[expSortCol] ?? 0, vb = b[expSortCol] ?? 0;
    const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return expSortDir === 'asc' ? cmp : -cmp;
  });

  // Update sort header indicators
  document.querySelectorAll('.exp-th').forEach(th => {
    th.classList.remove('sorted', 'asc');
    if (th.dataset.sortCol === expSortCol) {
      th.classList.add('sorted');
      if (expSortDir === 'asc') th.classList.add('asc');
    }
  });

  const maxExp = stats.length ? Math.max(...stats.map(s => s.exposure)) : 1;

  const tbody = document.getElementById('exp-tbody');
  const empty = document.getElementById('exp-empty');

  if (!stats.length) {
    tbody.innerHTML = '';
    if (empty) empty.style.display = 'flex';
    return;
  }
  if (empty) empty.style.display = 'none';

  tbody.innerHTML = stats.map(s => {
    const barW     = Math.round((s.exposure / maxExp) * 70);
    const posColor = POS_COLOR[s.pos] || '#6b7280';
    const deltaVal = s.delta;
    const deltaStr = (deltaVal > 0 ? '+' : '') + deltaVal.toFixed(1);
    const deltaCls = deltaVal > 1 ? 'delta-early' : deltaVal < -1 ? 'delta-late' : 'delta-flat';

    const avatarHtml = s.imageUrl
      ? `<div style="width:38px;height:38px;border-radius:50%;overflow:hidden;border:2px solid ${posColor}44;background:var(--bg3);">
           <img src="${s.imageUrl}" alt="${s.name}"
             style="width:100%;height:100%;object-fit:cover;object-position:top;"
             loading="lazy" onerror="this.style.display='none'" />
         </div>`
      : `<div style="width:38px;height:38px;border-radius:50%;border:2px solid ${posColor}44;background:${posColor}22;display:flex;align-items:center;justify-content:center;">
           <span style="font-size:10px;font-weight:700;color:${posColor};">${s.pos}</span>
         </div>`;

    return `
      <tr class="exp-row" data-exp-aid="${s.aid}">
        <td><span class="pos-badge ${s.pos}">${s.pos}</span></td>
        <td style="padding:6px 8px;"><div style="display:flex;justify-content:center;">${avatarHtml}</div></td>
        <td style="color:var(--text); font-size:15px; font-weight:500;">${s.name}</td>
        <td style="color:var(--text2);">${s.pickCount}</td>
        <td>
          <span style="color:${posColor}; font-weight:700; font-size:15px;">${s.exposure}%</span>
          <span class="exp-bar-wrap"><span class="exp-bar" style="width:${barW}px; background:${posColor};"></span></span>
        </td>
        <td style="color:var(--text2);">${s.yourAvgPick.toFixed(1)}</td>
        <td style="color:var(--text3);">${s.currentAdp.toFixed(1)}</td>
        <td><span class="delta-badge ${deltaCls}">${deltaStr}</span></td>
      </tr>`;
  }).join('');
}

function openExpPopup(aid) {
  const drafts = expTournamentFilter === 'ALL'
    ? STATE.drafts
    : STATE.drafts.filter(d => d.tournament_title === expTournamentFilter);
  const stats = computePlayerStats(drafts);
  const player = stats.find(s => s.aid === aid);
  if (!player) return;

  expSelectedAid = aid;
  const playerId = player.playerId;

  // Which drafts contain this player? Match by player_id across any aid/slate
  const draftsWith = [];
  drafts.forEach(draft => {
    const draftId = draft._entryId || draft.user_draft_entry_id || draft.id;
    const picks = STATE.draftPicks[draftId] || [];
    const pick = picks.find(p => {
      const app = STATE.appearances[p.appearance_id];
      return app && app.player_id === playerId;
    });
    if (pick) {
      const profile = STATE.computed.draftProfiles.find(p => p.draftId === draftId);
      draftsWith.push({ draft, pick, profile, draftId });
    }
  });

  // Co-draft partners — coMap is now keyed by player_id
  const coMap = getPairsCoMap(drafts);
  const partners = coMap[playerId] || {};
  // Build lookup by player_id for stats
  const statsByPlayerId = {};
  stats.forEach(s => { statsByPlayerId[s.playerId] = s; });
  const topPartners = Object.entries(partners)
    .map(([partnerPlayerId, count]) => {
      const ps = statsByPlayerId[partnerPlayerId];
      return ps ? { ...ps, count, pct: Math.round((count / player.pickCount) * 100) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  // Tournaments breakdown
  const tournCounts = {};
  draftsWith.forEach(({ draft }) => {
    const t = draft.tournament_title || 'Unknown';
    tournCounts[t] = (tournCounts[t] || 0) + 1;
  });

  const popupName = document.getElementById('exp-popup-name');
  const popupMeta = document.getElementById('exp-popup-meta');
  const popupBody = document.getElementById('exp-popup-body');

  const posColor = POS_COLOR[player.pos] || '#6b7280';
  const avatarHtml = player.imageUrl
    ? `<div style="width:56px;height:56px;border-radius:50%;overflow:hidden;border:2px solid ${posColor}44;flex-shrink:0;">
         <img src="${player.imageUrl}" style="width:100%;height:100%;object-fit:cover;object-position:top;" loading="lazy" onerror="this.parentNode.style.display='none'" />
       </div>`
    : '';

  popupName.innerHTML = `
    <div style="display:flex;align-items:center;gap:14px;">
      ${avatarHtml}
      <div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
          <span class="pos-badge ${player.pos}" style="font-size:11px;">${player.pos}</span>
          <span style="font-family:'Syne',sans-serif;font-size:20px;font-weight:700;">${player.name}</span>
        </div>
        <div id="exp-popup-meta-inner" style="font-size:12px;color:var(--text3);"></div>
      </div>
    </div>`;
  popupMeta.innerHTML = '';
  const metaInner = document.getElementById('exp-popup-meta-inner');
  if (metaInner) metaInner.textContent = `${player.pickCount} rosters · ${player.exposure}% exposure · Avg pick ${player.yourAvgPick.toFixed(1)} · ADP ${player.currentAdp.toFixed(1)}`;

  const draftListHtml = draftsWith
    .sort((a, b) => new Date(b.draft.draft_at || 0) - new Date(a.draft.draft_at || 0))
    .slice(0, 20)
    .map(({ draft, pick, profile }) => {
      const dateStr = draft.draft_at ? new Date(draft.draft_at).toLocaleDateString('en-US', { month:'short', day:'numeric' }) : '';
      const archTags = profile ? profile.archetypes.map(a =>
        `<span class="arch-tag ${ARCH_LABELS[a]?.cls || ''}" style="font-size:9px;">${ARCH_LABELS[a]?.label || a}</span>`
      ).join('') : '';
      const rnd = Math.ceil((pick.number || 1) / PICKS_PER_ROUND);
      return `
        <div style="display:flex; align-items:center; gap:10px; padding:8px 0; border-bottom:1px solid var(--border);">
          <div style="font-size:11px; color:var(--text3); width:60px; flex-shrink:0;">${dateStr}</div>
          <div style="flex:1; min-width:0;">
            <div style="font-size:12px; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${draft.round_title || draft.tournament_title || 'Draft'}</div>
            <div style="margin-top:3px; display:flex; gap:4px; flex-wrap:wrap;">${archTags}</div>
          </div>
          <div style="font-size:11px; color:var(--text2); flex-shrink:0;">Rd ${rnd} · Pick ${pick.number}</div>
        </div>`;
    }).join('');

  const tournHtml = Object.entries(tournCounts)
    .sort((a,b) => b[1]-a[1])
    .map(([t, c]) => `
      <div style="display:flex; justify-content:space-between; padding:5px 0; border-bottom:1px solid var(--border); font-size:12px;">
        <span style="color:var(--text2);">${t}</span>
        <span style="color:var(--green);">${c} roster${c !== 1 ? 's' : ''}</span>
      </div>`)
    .join('');

  const partnersHtml = topPartners.map(p => {
    const col = POS_COLOR[p.pos] || '#6b7280';
    const partnerAvatar = p.imageUrl
      ? `<div style="width:32px;height:32px;border-radius:50%;overflow:hidden;border:1.5px solid ${col}44;flex-shrink:0;">
           <img src="${p.imageUrl}" style="width:100%;height:100%;object-fit:cover;object-position:top;" loading="lazy" onerror="this.style.display='none'" />
         </div>`
      : `<div style="width:32px;height:32px;border-radius:50%;background:${col}22;border:1.5px solid ${col}44;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
           <span style="font-size:9px;font-weight:700;color:${col};">${p.pos}</span>
         </div>`;
    return `
      <div style="display:flex; align-items:center; gap:10px; padding:8px 12px; background:var(--bg); border:1px solid var(--border); border-radius:6px;">
        ${partnerAvatar}
        <div style="flex:1; font-size:12px; color:var(--text);">${p.name}</div>
        <div style="font-size:11px; color:var(--text3);">${p.pos}</div>
        <div style="font-size:11px; color:var(--text2);">${p.count}x · ${p.pct}%</div>
      </div>`;
  }).join('');

  popupBody.innerHTML = `
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:20px;">
      <div>
        <div style="font-size:10px; letter-spacing:0.1em; text-transform:uppercase; color:var(--text3); margin-bottom:10px;">Appears In</div>
        ${tournHtml}
      </div>
      <div>
        <div style="font-size:10px; letter-spacing:0.1em; text-transform:uppercase; color:var(--text3); margin-bottom:10px;">Top Co-Draft Partners</div>
        <div style="display:flex; flex-direction:column; gap:6px;">${partnersHtml || '<div style="color:var(--text3); font-size:12px;">No partners found</div>'}</div>
      </div>
    </div>
    <div style="margin-top:20px;">
      <div style="font-size:10px; letter-spacing:0.1em; text-transform:uppercase; color:var(--text3); margin-bottom:10px;">Draft History (${draftsWith.length} total, showing ${Math.min(draftsWith.length, 20)})</div>
      ${draftListHtml}
    </div>
  `;

  const overlay = document.getElementById('exp-popup-overlay');
  overlay.style.display = 'flex';
  document.getElementById('exp-popup').scrollTop = 0;
}

function closeExpPopup(e) {
  if (e && e.target !== document.getElementById('exp-popup-overlay')) return;
  document.getElementById('exp-popup-overlay').style.display = 'none';
}

// ---
//  STACKS
// ---
let stacksTournamentFilter = 'ALL';

function buildStacksTournamentButtons() {
  const tournaments = [...new Set(STATE.drafts.map(d => d.tournament_title).filter(Boolean))].sort();
  document.getElementById('stacks-tournament-btns').innerHTML = tournaments.map(t =>
    `<button class="archetype-btn" data-stacks-tournament="${t}" >${t}</button>`
  ).join('');
}

function filterStacks(btn) {
  document.querySelectorAll('[data-stacks-tournament]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  stacksTournamentFilter = btn.dataset.stacksTournament;
  renderStacks();
  renderMetrics();
}

function getPlayerTeamId(aid) {
  const app = STATE.appearances[aid];
  if (!app) return null;
  const player = STATE.players[app.player_id];
  return player?.team_id || null;
}

// Default stacks panel — top teams by stack count shown as cards
function renderStacksDefaultPanel(sorted, teamStacks) {
  const topTeams = sorted.slice().sort((a, b) => b[1].stackCount - a[1].stackCount).slice(0, 16);
  return `
    <div style="font-size:10px; color:var(--text3); letter-spacing:0.09em; text-transform:uppercase; margin-bottom:12px;">
      Top Stacks — click any bar to drill in
    </div>
    <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(260px, 1fr)); gap:10px;">
      ${topTeams.map(([teamId, team]) => {
        const color = team.color && team.color !== '#000000' ? team.color : '#4ade80';
        const partnerCounts = {};
        team.entries.forEach(entry => {
          entry.partners.forEach(p => {
            if (!partnerCounts[p.name]) partnerCounts[p.name] = { count: 0, pos: p.pos };
            partnerCounts[p.name].count++;
          });
        });
        const topPartners = Object.entries(partnerCounts).sort((a, b) => b[1].count - a[1].count).slice(0, 4);
        const qbSet = [...new Set(team.entries.map(e => e.qbName))];
        return `
          <div style="background:var(--bg2); border:1px solid var(--border); border-radius:6px; padding:12px 14px; border-left:3px solid ${color};">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="font-family:'Syne',sans-serif; font-size:14px; font-weight:700; color:${color};">${team.abbr}</div>
              <div style="font-size:11px; color:var(--text3);">${team.stackCount}×</div>
              <div style="margin-left:auto; font-size:10px; color:var(--text3); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:120px;">${qbSet.join(', ')}</div>
            </div>
            <div style="display:flex; flex-direction:column; gap:3px;">
              ${topPartners.map(([name, { count, pos }]) => `
                <div style="display:flex; align-items:center; gap:6px; font-size:11px;">
                  <div style="width:4px;height:4px;border-radius:50%;background:${POS_COLOR[pos] || '#888'};flex-shrink:0;"></div>
                  <span style="color:var(--text2); flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${name}</span>
                  <span style="color:var(--text3); flex-shrink:0;">${count}×</span>
                </div>`).join('')}
            </div>
          </div>`;
      }).join('')}
    </div>`;
}

function renderStacks() {
  const drafts = stacksTournamentFilter === 'ALL'
    ? STATE.drafts
    : STATE.drafts.filter(d => d.tournament_title === stacksTournamentFilter);

  const totalDrafts = drafts.length;

  // Build per-NFL-team stack data:
  // For each draft, find QBs → group same-team non-QB partners as stacks
  // teamStacks[teamId] = { abbr, stackCount, drafts: [{qbName, partners: []}] }
  const teamStacks = {};

  drafts.forEach(draft => {
    const draftId = draft._entryId || draft.user_draft_entry_id || draft.id;
    const picks   = STATE.draftPicks[draftId] || [];

    const qbs = picks.filter(p => {
      const app    = STATE.appearances[p.appearance_id];
      const player = app ? STATE.players[app.player_id] : null;
      return player?.position_name === 'QB';
    });

    qbs.forEach(qbPick => {
      const qbApp    = STATE.appearances[qbPick.appearance_id];
      const qbPlayer = qbApp ? STATE.players[qbApp.player_id] : null;
      if (!qbPlayer) return;
      const teamId = qbPlayer.team_id;
      if (!teamId) return;

      // Find same-team non-QB partners
      const partners = picks
        .filter(p => {
          if (p.appearance_id === qbPick.appearance_id) return false;
          const app    = STATE.appearances[p.appearance_id];
          const player = app ? STATE.players[app.player_id] : null;
          return player && player.position_name !== 'QB' && player.team_id === teamId;
        })
        .map(p => {
          const app    = STATE.appearances[p.appearance_id];
          const player = STATE.players[app?.player_id];
          return {
            name: player ? `${player.first_name} ${player.last_name}` : 'Unknown',
            pos:  player?.position_name || '?',
          };
        });

      if (partners.length === 0) return; // QB alone isn't a stack

      if (!teamStacks[teamId]) {
        const team = STATE.teams[teamId];
        teamStacks[teamId] = {
          abbr:       team?.abbr || team?.short_name || 'UNK',
          name:       team?.name || teamId,
          color:      team?.primary_color_dark_mode || '#4b5563',
          stackCount: 0,
          entries:    [],
        };
      }
      teamStacks[teamId].stackCount++;
      teamStacks[teamId].entries.push({
        qbName:   `${qbPlayer.first_name} ${qbPlayer.last_name}`,
        partners,
        title:    draft.title || draft.tournament_title || '',
      });
    });
  });

  const content = document.getElementById('stacks-content');

  if (Object.keys(teamStacks).length === 0) {
    content.innerHTML = `<div class="empty-state"><div class="empty-state-title">No stacks found</div></div>`;
    return;
  }

  // Sort alphabetically by team abbreviation
  const sorted = Object.entries(teamStacks).sort((a, b) => a[1].abbr.localeCompare(b[1].abbr));
  const maxCount = Math.max(...sorted.map(([, t]) => t.stackCount));

  // Build HTML — bar chart with hover tooltip
  content.innerHTML = `
    <div style="padding:8px 0 24px;">
      <div id="stacks-tooltip" style="
        display:none; position:fixed; z-index:9000;
        background:#0f1318; border:1px solid var(--border2); border-radius:6px;
        padding:12px 16px; min-width:220px; max-width:320px;
        pointer-events:none; box-shadow:0 4px 24px rgba(0,0,0,0.4);
      "></div>

      <div style="display:flex; align-items:flex-end; gap:6px; height:320px; padding:0 8px 0 0; margin-bottom:6px;">
        ${sorted.map(([teamId, team]) => {
          const barH = Math.max(6, Math.round((team.stackCount / maxCount) * 280));
          const color = team.color && team.color !== '#000000' ? team.color : '#4ade80';
          return `
            <div class="stack-bar-col" data-team-id="${teamId}"
              style="flex:1; display:flex; flex-direction:column; align-items:center; justify-content:flex-end; gap:3px; cursor:pointer; min-width:0;">
              <div style="font-size:13px; font-weight:700; color:${color}; line-height:1;">${team.stackCount}</div>
              <div class="stack-bar" style="width:100%; border-radius:3px 3px 0 0; background:${color}; height:${barH}px; opacity:0.75; transition:opacity 0.1s, filter 0.1s;"></div>
            </div>`;
        }).join('')}
      </div>

      <!-- Team abbreviation labels -->
      <div style="display:flex; gap:6px; padding:0 8px 0 0;">
        ${sorted.map(([teamId, team]) => {
          const color = team.color && team.color !== '#000000' ? team.color : '#4ade80';
          return `
            <div class="stack-bar-col" data-team-id="${teamId}"
              style="flex:1; text-align:center; cursor:pointer; min-width:0; overflow:hidden;">
              <div style="font-size:11px; color:var(--text3); letter-spacing:0.04em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${team.abbr}</div>
            </div>`;
        }).join('')}
      </div>

      <!-- Detail panel — shows top stacks by default, selected team on click -->
      <div id="stacks-detail" style="margin-top:28px; border-top:1px solid var(--border); padding-top:20px; min-height:200px;">
        ${renderStacksDefaultPanel(sorted, teamStacks)}
      </div>

    </div>
  `;

  // Store team data for tooltip + click
  const teamData = Object.fromEntries(sorted);

  // Helper: build the full detail view for a single team
  function renderTeamDetail(teamId, team) {
    const color = team.color && team.color !== '#000000' ? team.color : '#4ade80';

    // Group entries by QB
    const byQb = {};
    team.entries.forEach(e => {
      if (!byQb[e.qbName]) byQb[e.qbName] = [];
      byQb[e.qbName].push(e);
    });

    const qbEntries = Object.entries(byQb);
    const multiQb   = qbEntries.length > 1;

    const qbSections = qbEntries.map(([qbName, entries]) => {
      const partnerCounts = {};
      entries.forEach(entry => {
        entry.partners.forEach(p => {
          if (!partnerCounts[p.name]) partnerCounts[p.name] = { count: 0, pos: p.pos };
          partnerCounts[p.name].count++;
        });
      });
      const partners = Object.entries(partnerCounts).sort((a, b) => b[1].count - a[1].count);
      const maxCount = partners[0]?.[1].count || 1;

      const partnerRows = partners.map(([name, { count, pos }]) => {
        const barW = Math.round((count / maxCount) * 100);
        return `
          <div style="display:flex; align-items:center; gap:10px; padding:6px 0; border-bottom:1px solid #0d1117;">
            <div style="width:6px;height:6px;border-radius:50%;background:${POS_COLOR[pos] || '#888'};flex-shrink:0;"></div>
            <span style="color:var(--text); font-size:13px; flex:1;">${name}</span>
            <span style="font-size:11px; color:var(--text3); width:28px;">${pos}</span>
            <div style="flex:1; max-width:160px; height:4px; background:var(--border); border-radius:2px;">
              <div style="width:${barW}%; height:100%; background:${color}; border-radius:2px; opacity:0.8;"></div>
            </div>
            <span style="font-size:12px; color:var(--text2); font-weight:600; min-width:28px; text-align:right;">${count}×</span>
          </div>`;
      }).join('');

      const draftRows = entries.map(e => {
        const partnerNames = e.partners.map(p => {
          const dot = `<span style="display:inline-block;width:5px;height:5px;border-radius:50%;background:${POS_COLOR[p.pos]||'#888'};margin-right:4px;vertical-align:middle;"></span>`;
          return dot + p.name.split(' ').pop();
        }).join('&nbsp;&nbsp;');
        return `
          <div style="display:flex; align-items:center; gap:12px; padding:5px 0; border-bottom:1px solid #0d1117; font-size:12px;">
            <span style="color:var(--text2); flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${e.title || 'Draft'}</span>
            <span style="color:var(--text3); flex-shrink:0;">${partnerNames}</span>
          </div>`;
      }).join('');

      const qbHeader = multiQb ? `
        <div style="display:flex; align-items:center; gap:8px; margin-bottom:14px; padding-bottom:10px; border-bottom:1px solid var(--border);">
          <div style="width:8px;height:8px;border-radius:50%;background:var(--qb);"></div>
          <div style="font-family:'Syne',sans-serif; font-size:14px; font-weight:700; color:var(--text);">${qbName}</div>
          <div style="font-size:11px; color:var(--text3);">${entries.length} draft${entries.length !== 1 ? 's' : ''}</div>
        </div>` : '';

      return `
        <div style="${multiQb ? `border:1px solid var(--border);border-radius:8px;padding:18px;border-top:3px solid ${color};` : ''}">
          ${qbHeader}
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:32px;">
            <div>
              <div style="font-size:9px;color:var(--text3);letter-spacing:0.08em;text-transform:uppercase;margin-bottom:8px;">Stack Partners</div>
              ${partnerRows}
            </div>
            <div>
              <div style="font-size:9px;color:var(--text3);letter-spacing:0.08em;text-transform:uppercase;margin-bottom:8px;">All ${entries.length} Draft${entries.length !== 1 ? 's' : ''}</div>
              ${draftRows}
            </div>
          </div>
        </div>`;
    }).join('<div style="height:20px;"></div>');

    return `
      <div style="display:flex; align-items:center; gap:12px; margin-bottom:20px; flex-wrap:wrap;">
        <div style="font-family:'Syne',sans-serif; font-size:22px; font-weight:800; color:${color};">${team.abbr}</div>
        <div style="font-size:14px; color:var(--text2);">${team.name}</div>
        <div style="font-size:12px; color:var(--text3);">${team.stackCount} stack${team.stackCount !== 1 ? 's' : ''} across your portfolio</div>
        <button id="stacks-back-btn" style="margin-left:auto; background:none; border:1px solid var(--border2); border-radius:4px; color:var(--text3); font-size:11px; padding:4px 10px; cursor:pointer; letter-spacing:0.04em;">← All Teams</button>
      </div>
      ${qbSections}`;
  }

  // Hover logic — tooltip on mousemove
  const tooltip = document.getElementById('stacks-tooltip');

  content.addEventListener('mousemove', e => {
    const col = e.target.closest('.stack-bar-col[data-team-id]');
    if (!col) {
      tooltip.style.display = 'none';
      content.querySelectorAll('.stack-bar').forEach(b => { b.style.opacity = '0.75'; b.style.filter = ''; });
      return;
    }

    const teamId = col.dataset.teamId;
    const team   = teamData[teamId];
    if (!team) return;

    content.querySelectorAll('.stack-bar-col[data-team-id]').forEach(c => {
      const bar = c.querySelector('.stack-bar');
      if (!bar) return;
      bar.style.opacity = c.dataset.teamId === teamId ? '1' : '0.3';
      bar.style.filter  = c.dataset.teamId === teamId ? 'brightness(1.3)' : '';
    });

    const color = team.color && team.color !== '#000000' ? team.color : '#4ade80';
    tooltip.innerHTML = `
      <div style="font-family:'Syne',sans-serif; font-size:13px; font-weight:700; color:${color}; margin-bottom:6px;">
        ${team.abbr} — ${team.stackCount} stack${team.stackCount !== 1 ? 's' : ''}
      </div>
      <div style="font-size:11px; color:var(--text3);">Click to see full detail</div>
    `;
    tooltip.style.display = 'block';
    const tx = Math.min(e.clientX + 16, window.innerWidth - 340);
    const ty = Math.max(8, e.clientY - tooltip.offsetHeight / 2);
    tooltip.style.left = tx + 'px';
    tooltip.style.top  = ty + 'px';
  });

  content.addEventListener('mouseleave', () => {
    tooltip.style.display = 'none';
    content.querySelectorAll('.stack-bar').forEach(b => { b.style.opacity = '0.75'; b.style.filter = ''; });
  });

  // Click — populate detail panel
  content.addEventListener('click', e => {
    const col = e.target.closest('.stack-bar-col[data-team-id]');
    const backBtn = e.target.closest('#stacks-back-btn');

    const detail = document.getElementById('stacks-detail');
    if (!detail) return;

    if (backBtn) {
      // Reset to default top stacks view
      content.querySelectorAll('.stack-bar').forEach(b => { b.style.opacity = '0.75'; b.style.filter = ''; });
      detail.innerHTML = renderStacksDefaultPanel(sorted, teamStacks);
      return;
    }

    if (!col) return;
    const teamId = col.dataset.teamId;
    const team   = teamData[teamId];
    if (!team) return;

    tooltip.style.display = 'none';

    // Highlight selected bar permanently
    content.querySelectorAll('.stack-bar-col[data-team-id]').forEach(c => {
      const bar = c.querySelector('.stack-bar');
      if (!bar) return;
      bar.style.opacity = c.dataset.teamId === teamId ? '1' : '0.25';
      bar.style.filter  = c.dataset.teamId === teamId ? 'brightness(1.3)' : '';
    });

    detail.innerHTML = renderTeamDetail(teamId, team);
    detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}
// ---
//  TEAM DETAIL MODAL
// ---
function openTeamModal(draftId) {
  const profile = STATE.computed.draftProfiles.find(p => p.draftId === draftId);
  if (!profile) return;

  const draft = STATE.drafts.find(d => (d._entryId || d.user_draft_entry_id || d.id) === draftId);
  const picks = STATE.draftPicks[draftId] || [];

  // Enrich picks with full player data
  const enriched = picks.map(pick => {
    const app = STATE.appearances[pick.appearance_id];
    const player = app ? STATE.players[app.player_id] : null;
    if (!player) return null;
    const projAdp = parseFloat(pick.projection_adp) || 0;
    const pickNum = pick.number || 0;
    const round = Math.ceil(pickNum / 12);
    const delta = projAdp > 0 ? pickNum - projAdp : 0;
    return {
      pickNum, round,
      name: `${player.first_name} ${player.last_name}`,
      pos: player.position_name,
      teamId: player.team_id,
      projAdp: Math.round(projAdp * 10) / 10,
      delta: Math.round(delta * 10) / 10,
      aid: pick.appearance_id
    };
  }).filter(Boolean).sort((a, b) => a.pickNum - b.pickNum);

  // Group by position in Underdog order
  const posOrder = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
  const byPos = {};
  posOrder.forEach(p => { byPos[p] = []; });
  enriched.forEach(p => {
    if (!byPos[p.pos]) byPos[p.pos] = [];
    byPos[p.pos].push(p);
  });

  // Find QB team IDs for stack detection
  const qbTeamIds = new Set(byPos['QB']?.map(p => p.teamId).filter(Boolean));

  // Header
  document.getElementById('tm-title').textContent = profile.title;
  const dateStr = profile.draftAt ? new Date(profile.draftAt).toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' }) : '';
  document.getElementById('tm-meta').textContent = `${profile.tournamentTitle} · ${dateStr} · ${profile.posCounts ? `${profile.posCounts.QB}-${profile.posCounts.RB}-${profile.posCounts.WR}-${profile.posCounts.TE}` : `${profile.entryCount}-team`}`;

  // Archetype tags
  document.getElementById('tm-tags').innerHTML = profile.archetypes.map(a =>
    `<span class="arch-tag ${ARCH_LABELS[a]?.cls || ''}">${ARCH_LABELS[a]?.label || a}</span>`
  ).join('');

  // Roster by position — compact single-column
  const rosterHtml = posOrder.map(pos => {
    const players = byPos[pos];
    if (!players?.length) return '';
    return `
      <div style="margin-bottom:10px;">
        <div style="font-size:9px; letter-spacing:0.1em; text-transform:uppercase; color:${POS_COLOR[pos]}; font-weight:600; margin-bottom:3px;">${pos}</div>
        ${players.map(p => {
          const isStack    = p.pos !== 'QB' && qbTeamIds.has(p.teamId);
          const deltaColor = p.delta > 2 ? 'var(--green)' : p.delta < -2 ? 'var(--orange)' : 'var(--text3)';
          const sign       = p.delta > 0 ? '+' : '';
          const deltaStr   = p.projAdp > 0 ? sign + p.delta : '—';
          return `
            <div style="display:flex; align-items:center; gap:7px; padding:2px 0; border-bottom:1px solid #0d1117;">
              <div style="width:22px; font-size:10px; color:var(--text3); text-align:right; flex-shrink:0;">${p.pickNum}</div>
              <div style="width:5px; height:5px; border-radius:50%; background:${POS_COLOR[p.pos] || '#888'}; flex-shrink:0;"></div>
              <div style="flex:1; font-size:11px; color:var(--text); min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                ${p.name}${isStack ? `<span style="font-size:8px;background:#1a2535;color:#c9f5d7;padding:1px 4px;border-radius:3px;margin-left:4px;">STK</span>` : ''}
              </div>
              <div style="font-size:10px; color:${deltaColor}; font-weight:500; flex-shrink:0; min-width:30px; text-align:right;">${deltaStr}</div>
            </div>`;
        }).join('')}
      </div>`;
  }).join('');

  document.getElementById('tm-roster').innerHTML = rosterHtml;

  // Shared variables
  const rawLuck  = profile._luckRaw ?? 0;
  const grade    = profile._luckGrade ?? '—';
  const gradeColor = grade === 'S' ? '#f59e0b' : grade === 'A' ? 'var(--green)' :
                     grade === 'B' ? '#60a5fa' : grade === 'C' ? 'var(--orange)' : '#f87171';
  const modelActive    = !!BBM_MODEL;
  const roomKey        = profile.draftNativeId || profile.draftId;
  const roomProfiles   = STATE.computed.draftProfiles.filter(p => (p.draftNativeId || p.draftId) === roomKey);
  const alreadySimulated = roomProfiles.some(p => p.simAdvancePct != null);

  // Col 2 — Simulation (center)
  document.getElementById('tm-sim').innerHTML = modelActive ? `
    <div style="font-size:10px; color:var(--text3); letter-spacing:0.09em; text-transform:uppercase; margin-bottom:10px;">Lobby Simulation</div>
    <div id="sim-panel-${draftId}">
      ${alreadySimulated
        ? renderSimResults(draftId, roomProfiles.map(p => ({ ...p, isMe: p.draftId === draftId, entryId: p.draftId })))
        : `<button data-sim-draft-id="${draftId}" style="
            width:100%; padding:13px 0; background:var(--bg3); border:1px solid var(--border2);
            border-radius:6px; cursor:pointer; font-family:'Syne',sans-serif;
            font-size:13px; font-weight:700; color:var(--text);
            letter-spacing:0.04em; transition:border-color 0.15s, color 0.15s;">
            ⚡ Simulate This Lobby</button>`}
    </div>
  ` : '<div style="font-size:12px; color:var(--text3);">Model not loaded</div>';

  // Col 3 — Luck Score
  // Week 17 pairs — simple: both teams from a matchup must be on this roster
  const w17Pairs = getW17MatchupPairs(enriched);

  const w17Html = w17Pairs.length === 0
    ? '<div style="font-size:11px; color:var(--text3);">No week 17 matchup pairs on this roster</div>'
    : w17Pairs.map(({ label, players }) => `
        <div style="margin-bottom:10px;">
          <div style="font-size:9px; color:var(--text3); letter-spacing:0.06em; text-transform:uppercase; margin-bottom:5px;">${label}</div>
          ${players.map(p => {
            const teamAbbr = STATE.teams[p.teamId]?.abbr || '';
            return `
            <div style="display:flex; align-items:center; gap:7px; font-size:11px; padding:4px 0; border-bottom:1px solid #0d1117;">
              <div style="width:5px;height:5px;border-radius:50%;background:${POS_COLOR[p.pos]};flex-shrink:0;"></div>
              <span style="color:var(--text); flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${p.name}</span>
              <span style="font-size:9px; color:var(--text3); flex-shrink:0;">${teamAbbr}</span>
              <span style="font-size:9px;background:#92400e;color:#fbbf24;padding:1px 5px;border-radius:3px;flex-shrink:0;">WK17</span>
            </div>`;
          }).join('')}
        </div>`
    ).join('');

  document.getElementById('tm-luck').innerHTML = `
    <div style="font-size:10px; color:var(--text3); letter-spacing:0.09em; text-transform:uppercase; margin-bottom:10px;">Draft Luck</div>
    <div style="display:flex; align-items:center; gap:10px; background:var(--bg3); border:1px solid var(--border2); border-radius:6px; padding:10px 14px; margin-bottom:14px;">
      <div style="font-family:'Syne',sans-serif; font-size:32px; font-weight:800; line-height:1; color:${gradeColor};">${grade}</div>
      <div style="width:1px; height:36px; background:var(--border);"></div>
      <div>
        <div style="font-family:'Syne',sans-serif; font-size:20px; font-weight:700; line-height:1; color:var(--text);">+${rawLuck}</div>
        <div style="font-size:9px; color:var(--text3); margin-top:2px; letter-spacing:0.06em; text-transform:uppercase;">Luck pts</div>
      </div>
    </div>
    <div style="font-size:10px; color:var(--text3); letter-spacing:0.06em; margin-bottom:6px; text-transform:uppercase;">Top Fallers</div>
    ${enriched.filter(p => p.delta > 0 && p.projAdp > 0).sort((a,b) => b.delta - a.delta).slice(0, 6).map(p => {
      const isStack = p.pos !== 'QB' && qbTeamIds.has(p.teamId);
      return `<div style="display:flex; align-items:center; gap:7px; font-size:11px; padding:4px 0; border-bottom:1px solid var(--border);">
        <div style="width:5px;height:5px;border-radius:50%;background:${POS_COLOR[p.pos]};flex-shrink:0;"></div>
        <span style="color:var(--text); flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${p.name}</span>
        ${isStack ? '<span style="font-size:8px;background:#1a2535;color:#c9f5d7;padding:1px 4px;border-radius:3px;flex-shrink:0;">STK</span>' : ''}
        <span style="color:var(--green); font-weight:600; flex-shrink:0;">+${p.delta}</span>
        <span style="color:var(--text3); flex-shrink:0; font-size:10px; min-width:28px;">Rd ${p.round}</span>
      </div>`;
    }).join('') || '<div style="font-size:11px; color:var(--text3);">No fallers on this team</div>'}

    <!-- Week 17 section -->
    <div style="margin-top:16px; padding-top:14px; border-top:1px solid var(--border);">
      <div style="font-size:10px; color:#fbbf24; letter-spacing:0.06em; margin-bottom:8px; text-transform:uppercase; display:flex; align-items:center; gap:6px;">
        <span style="font-size:9px;background:#92400e;color:#fbbf24;padding:1px 5px;border-radius:3px;">WK17</span>
        Matchups
      </div>
      ${w17Html}
    </div>
  `;

  // Show modal
  document.getElementById('team-modal-overlay').style.display = 'flex';
}

function closeTeamModal(event) {
  if (event && event.target !== document.getElementById('team-modal-overlay')) return;
  document.getElementById('team-modal-overlay').style.display = 'none';
}


// ─── Extension: auto-load token from chrome.storage ───────────────────────
function tryExtensionToken() {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
  try {
    chrome.runtime.sendMessage({ type: 'GET_TOKEN' }, (resp) => {
      if (chrome.runtime.lastError || !resp?.token) return;
      TOKEN = resp.token;
      // Also set token-input in case user opens manual section
      const ti = document.getElementById('token-input');
      if (ti) ti.value = resp.token;
      // Update the status box to show ready state
      const dot  = document.getElementById('auth-status-dot');
      const text = document.getElementById('auth-status-text');
      const box  = document.getElementById('auth-status-box');
      if (dot)  { dot.classList.remove('waiting'); }
      if (box)  { box.style.borderColor = 'rgba(74,222,128,0.3)'; box.style.background = 'rgba(74,222,128,0.06)'; }
      if (text) { text.innerHTML = '<strong>Ready to connect.</strong> Your Underdog account was detected automatically.'; }
    });
  } catch(e) {}
}

tryExtensionToken();

document.addEventListener('click', (e) => {
  if (!e.target.closest('#pairs-search') && !e.target.closest('#pairs-dropdown')) {
    const dd = document.getElementById('pairs-dropdown');
    if (dd) dd.style.display = 'none';
  }
  // Draft card click — use closest to handle clicks on child elements
  const card = e.target.closest('.draft-card[data-draft-id]');
  if (card) {
    const draftId = card.dataset.draftId;
    if (draftId) openTeamModal(draftId);
  }
});

// ---
//  SCREEN MANAGEMENT
// ---
function showScreen(name) {
  document.getElementById('auth-screen').style.display    = name === 'auth'    ? 'flex'   : 'none';
  document.getElementById('loading-screen').style.display = name === 'loading' ? 'flex'   : 'none';
  document.getElementById('app').style.display            = name === 'app'     ? 'flex'   : 'none';
  if (name === 'app') {
    const app = document.getElementById('app');
    app.style.flexDirection = 'column';
    app.style.height = '100vh';
    app.style.overflow = 'hidden';
  }
}

function setLoading(pct, msg) {
  document.getElementById('loading-bar').style.width = pct + '%';
  document.getElementById('loading-status').textContent = msg;
}

// Init
showScreen('auth');

// ---
//  EVENT WIRING (moved from inline onclick/oninput/onfocus attributes)
//  Required for MV3 CSP compliance — no inline event handlers allowed.
// ---
document.addEventListener('DOMContentLoaded', function() {

  // Exposures search — wire in JS (inline oninput can't reach extension scope)
  const expSearch = document.getElementById('exp-search');
  if (expSearch) {
    expSearch.addEventListener('input', function() { filterExpSearch(this.value); });
    expSearch.addEventListener('focus', function() { this.style.borderColor = 'var(--green)'; });
    expSearch.addEventListener('blur',  function() { this.style.borderColor = 'var(--border2)'; });
  }

  // Auth screen
  const authBtn = document.getElementById('auth-btn');
  if (authBtn) authBtn.addEventListener('click', handleAuth);

  // Nav buttons — use data attributes already on the elements
  document.querySelectorAll('.nav-btn[data-view]').forEach(btn => {
    btn.addEventListener('click', function() { showView(this.dataset.view, this); });
  });

  // Refresh / Logout
  const refreshBtn = document.querySelector('.refresh-btn[data-action="refresh"]');
  if (refreshBtn) refreshBtn.addEventListener('click', refreshData);
  const logoutBtn = document.querySelector('.refresh-btn[data-action="logout"]');
  if (logoutBtn) logoutBtn.addEventListener('click', logout);

  // Value Map: position filter buttons
  document.querySelectorAll('.filter-btn[data-pos]').forEach(btn => {
    btn.addEventListener('click', function() { filterBubbles(this); });
  });

  // Value Map: tournament filter buttons
  document.querySelectorAll('.filter-btn[data-vmap-tournament]').forEach(btn => {
    btn.addEventListener('click', function() { filterValueMapTournament(this); });
  });

  // Rosters: tournament filter
  document.querySelectorAll('.archetype-btn[data-tournament]').forEach(btn => {
    btn.addEventListener('click', function() { filterTournament(this); });
  });

  // Rosters: archetype filter
  document.querySelectorAll('.archetype-btn[data-arch]').forEach(btn => {
    btn.addEventListener('click', function() { filterDrafts(this); });
  });

  // Pairs: search input
  const pairsSearch = document.getElementById('pairs-search');
  if (pairsSearch) {
    pairsSearch.addEventListener('input', function() { onPairsSearch(this.value); });
    pairsSearch.addEventListener('focus', showPairsDropdown);
  }

  // Pairs: tournament filter
  document.querySelectorAll('.archetype-btn[data-pairs-tournament]').forEach(btn => {
    btn.addEventListener('click', function() { filterPairsTournament(this); });
  });

  // Pairs: position filter
  document.querySelectorAll('.filter-btn[data-pairs-pos]').forEach(btn => {
    btn.addEventListener('click', function() { filterPairsPos(this); });
  });

  // Stacks: tournament filter
  document.querySelectorAll('.archetype-btn[data-stacks-tournament]').forEach(btn => {
    btn.addEventListener('click', function() { filterStacks(this); });
  });

  // Exposures: position filter
  document.querySelectorAll('.filter-btn[data-exp-pos]').forEach(btn => {
    btn.addEventListener('click', function() { filterExpPos(this); });
  });

  // Exposures: tournament filter (static All button)
  document.querySelectorAll('.archetype-btn[data-exp-tournament]').forEach(btn => {
    btn.addEventListener('click', function() { filterExpTournament(this); });
  });

  // Exposures: table header sort
  document.addEventListener('click', function(e) {
    const th = e.target.closest('.exp-th[data-sort-col]');
    if (th) {
      const col = th.dataset.sortCol;
      if (expSortCol === col) {
        expSortDir = expSortDir === 'desc' ? 'asc' : 'desc';
      } else {
        expSortCol = col;
        expSortDir = col === 'name' || col === 'pos' ? 'asc' : 'desc';
      }
      renderExposuresTable();
    }
  });

  // Exposures: row click -> popup
  document.addEventListener('click', function(e) {
    const row = e.target.closest('.exp-row[data-exp-aid]');
    if (row) { openExpPopup(row.dataset.expAid); return; }
  });

  // Exposures: popup close
  const expClose = document.getElementById('exp-popup-close');
  if (expClose) expClose.addEventListener('click', () => {
    document.getElementById('exp-popup-overlay').style.display = 'none';
  });
  const expOverlay = document.getElementById('exp-popup-overlay');
  if (expOverlay) expOverlay.addEventListener('click', closeExpPopup);

  // Team modal overlay click-to-close
  const modalOverlay = document.getElementById('team-modal-overlay');
  if (modalOverlay) {
    modalOverlay.addEventListener('click', function(e) { closeTeamModal(e); });
  }
  document.addEventListener('click', function(e) {
    if (e.target.id === 'tm-close-btn' || e.target.closest?.('#tm-close-btn')) {
      document.getElementById('team-modal-overlay').style.display = 'none';
    }
  });

  // Roster sort
  const rosterSort = document.getElementById('roster-sort');
  if (rosterSort) {
    rosterSort.addEventListener('change', function() {
      activeSort = this.value;
      renderDraftCards(activeArchFilter, activeTournamentFilter);
    });
  }

  // Roster player search
  const rosterSearch = document.getElementById('roster-player-search');
  const rosterSearchClear = document.getElementById('roster-player-search-clear');
  if (rosterSearch) {
    rosterSearch.addEventListener('input', function() {
      activePlayerSearch = this.value.trim();
      if (rosterSearchClear) rosterSearchClear.style.display = activePlayerSearch ? 'block' : 'none';
      renderDraftCards(activeArchFilter, activeTournamentFilter);
    });
    rosterSearch.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') {
        this.value = '';
        activePlayerSearch = '';
        if (rosterSearchClear) rosterSearchClear.style.display = 'none';
        renderDraftCards(activeArchFilter, activeTournamentFilter);
      }
    });
  }
  if (rosterSearchClear) {
    rosterSearchClear.addEventListener('click', function() {
      if (rosterSearch) rosterSearch.value = '';
      activePlayerSearch = '';
      this.style.display = 'none';
      if (rosterSearch) rosterSearch.focus();
      renderDraftCards(activeArchFilter, activeTournamentFilter);
    });
  }

  // Simulate lobby button (initial + re-run)
  document.addEventListener('click', function(e) {
    const btn = e.target.closest('button[data-sim-draft-id]');
    if (!btn) return;
    const draftId = btn.dataset.simDraftId;
    if (!draftId) return;
    const panelEl = document.getElementById(`sim-panel-${draftId}`)
                 || document.getElementById('tm-sim')
                 || btn.closest('[id^="sim-panel"]');
    if (!panelEl) return;
    // Clear cached results so re-run actually re-simulates
    const myProfile = STATE.computed.draftProfiles.find(p => p.draftId === draftId);
    if (myProfile) {
      const roomKey = myProfile.draftNativeId || myProfile.draftId;
      STATE.computed.draftProfiles
        .filter(p => (p.draftNativeId || p.draftId) === roomKey)
        .forEach(p => { p.simAdvancePct = null; });
    }
    btn.disabled = true;
    runLobbySimulation(draftId, panelEl);
  });

  // ── Event delegation for dynamically generated elements ────────────────────
  // Handles: arch chart bars, dynamic tournament buttons, pairs player items
  document.addEventListener('click', function(e) {
    // Arch chart bars (have data-arch-key)
    const archBar = e.target.closest('[data-arch-key]');
    if (archBar) {
      toggleArchFromChart(archBar.dataset.archKey);
      return;
    }

    // Pairs player dropdown/list items (have data-pairs-aid)
    const pairsItem = e.target.closest('[data-pairs-aid]');
    if (pairsItem) {
      selectPairsPlayer(pairsItem.dataset.pairsAid);
      return;
    }

    const btn = e.target.closest('button');
    if (!btn) return;

    // Dynamic vmap tournament buttons
    if (btn.dataset.vmapTournament !== undefined && btn.classList.contains('vmap-t')) {
      filterValueMapTournament(btn);
      return;
    }
    // Dynamic roster tournament buttons
    if (btn.dataset.tournament !== undefined && btn.dataset.pairsTournament === undefined && btn.dataset.stacksTournament === undefined) {
      filterTournament(btn);
      return;
    }
    // Dynamic pairs tournament buttons
    if (btn.dataset.pairsTournament !== undefined) {
      filterPairsTournament(btn);
      return;
    }
    // Dynamic stacks tournament buttons
    if (btn.dataset.stacksTournament !== undefined) {
      filterStacks(btn);
      return;
    }
    // Dynamic exposures tournament buttons
    if (btn.dataset.expTournament !== undefined) {
      filterExpTournament(btn);
      return;
    }
  });
});

// ============================================================
//  BBM SIMULATION ENGINE
//  Loaded from bbm_final_model.json bundled with the extension
// ============================================================

let BBM_MODEL = null;  // loaded async on app start

// Normalize a player name for model lookup (matches Python pipeline logic)
function normalizeName(name) {
  return name
    .toLowerCase()
    .replace(/[.\'\-]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+(jr|sr|ii|iii|iv)$/i, '')
    .trim();
}

// Build normalized name index from model
function buildModelNameIndex(model) {
  const idx = {};
  const src = { ...(model.nfl_stats || {}), ...(model.player_rates || {}) };
  for (const name of Object.keys(src)) {
    idx[normalizeName(name)] = name;
  }
  return idx;
}

// ── TIER SYSTEM FOR PLAYER SCORING PROFILES ─────────────────────────────
//
// ── PLAYER PROFILE SYSTEM ────────────────────────────────────────────────────
//
// Two tiers only:
//
// Tier 1+2 (combined): Player has BOTH nflverse history AND Underdog projection.
//   → Underdog projection anchors the mean (what we expect this season)
//   → nflverse historical std describes volatility (how boom-or-bust they are)
//   Both signals together give the most accurate profile.
//
// Tier 2 only: Player has Underdog projection but NO nflverse history.
//   → Rookies, 2025 breakouts, newly relevant players.
//   → Use projection mean + CV-derived std (position-based volatility assumption).
//
// No projection: Player scores 0 in the simulation.
//   → If Underdog doesn't have them projected, they shouldn't be on a roster
//     and their realistic contribution is zero.
//   → No slot model fallback — that was introducing historical scale mismatches.
//
// ─────────────────────────────────────────────────────────────────────────────

const POS_INJURY_RATE = { QB: 0.06, RB: 0.14, WR: 0.11, TE: 0.09 };

// Look up nflverse historical weekly profile (variance shape only)
function getPlayerProfile(name, pos, modelNameIdx) {
  if (!BBM_MODEL) return null;
  const norm      = normalizeName(name);
  const canonical = modelNameIdx[norm];
  if (!canonical) return null;

  const pr = BBM_MODEL.player_rates?.[canonical];
  const ns = BBM_MODEL.nfl_stats?.[canonical];

  if (pr?.weekly) return { ...pr.weekly, tier: 1 };
  if (ns?.mean_weekly) {
    return {
      mean:        ns.mean_weekly,
      std:         ns.std_weekly,
      floor:       ns.floor,
      ceiling:     ns.ceiling,
      injury_rate: ns.injury_rate,
      tier:        1,
    };
  }
  return null;
}

// Compute the positional field average from Underdog's own projections.
// Used as regression target so elite players are pulled toward realistic outcomes.
let _fieldWeeklyMeans = null;
function getFieldWeeklyMeans() {
  if (_fieldWeeklyMeans) return _fieldWeeklyMeans;
  const sums = { QB: 0, RB: 0, WR: 0, TE: 0 };
  const cnts = { QB: 0, RB: 0, WR: 0, TE: 0 };
  Object.values(STATE.appearances).forEach(app => {
    const player = STATE.players[app.player_id];
    const pos    = player?.position_name;
    if (!pos || !sums[pos]) return;
    const w = parseFloat(app?.projection?.avg_weekly_points) || 0;
    if (w > 0 && w < 30) { sums[pos] += w; cnts[pos]++; }
  });
  _fieldWeeklyMeans = {};
  for (const pos of ['QB','RB','WR','TE']) {
    _fieldWeeklyMeans[pos] = cnts[pos] > 0 ? sums[pos] / cnts[pos] : 8;
  }
  console.log('[BBM] Positional field means:', _fieldWeeklyMeans);
  return _fieldWeeklyMeans;
}

// Get and validate Underdog's projection for a player.
// Applies round-based caps to catch corrupted projection data (e.g. Malik Willis at 18.3/wk).
function getUnderdogProjection(aid, round) {
  if (!aid) return null;
  const app  = STATE.appearances[aid];
  const proj = app?.projection;
  if (!proj) return null;

  const points     = parseFloat(proj.points)            || 0;
  const weeklyMean = parseFloat(proj.avg_weekly_points) || 0;
  if (points <= 0 && weeklyMean <= 0) return null;

  const WEEKLY_CAPS = { QB: 22, RB: 20, WR: 18, TE: 14 };
  const ROUND_CAPS  = {
    QB: [22, 20, 18, 16, 14, 13, 12, 11, 10,  9,  8,  7,  7,  6,  6,  5,  5,  5],
    RB: [20, 17, 15, 13, 12, 11, 10,  9,  8,  7,  6,  5,  5,  4,  4,  3,  3,  3],
    WR: [18, 16, 14, 12, 11, 10,  9,  8,  7,  6,  5,  5,  4,  4,  3,  3,  3,  3],
    TE: [14, 12, 11, 10,  9,  8,  7,  6,  5,  5,  4,  4,  3,  3,  3,  3,  3,  3],
  };

  const player = STATE.players[app?.player_id];
  const pos    = player?.position_name;

  let w = weeklyMean, pts = points;
  if (pos && WEEKLY_CAPS[pos] && round > 0) {
    const cap = Math.min(WEEKLY_CAPS[pos], ROUND_CAPS[pos]?.[Math.max(0, Math.min(17, round - 1))] ?? 99);
    if (w > cap) {
      w   = cap;
      pts = cap * 17 * (1 - (POS_INJURY_RATE[pos] ?? 0.10));
    }
  }
  return { points: pts, weeklyMean: w };
}

// Build a final simulation profile combining Underdog projection + optional historical variance.
// If historicalProfile is provided (Tier 1+2): use its std — historical weekly variance
//   is the best measure of how boom-or-bust this player actually is.
// If no historical profile (Tier 2 only): derive std from positional CV assumptions.
// In both cases, regress the mean 45% toward the positional field average to model
// the real-world fact that projections have ~40-45% unexplained variance.
function buildProfile(underdogProj, pos, historicalProfile) {
  const injRate = POS_INJURY_RATE[pos] ?? 0.10;

  const rawMean = underdogProj.weeklyMean > 0
    ? underdogProj.weeklyMean
    : underdogProj.points / (17 * (1 - injRate));

  // Regression to positional field mean
  const REGRESSION = 0.45;
  const fieldMean  = (getFieldWeeklyMeans()[pos] || 8);
  const mean       = rawMean * (1 - REGRESSION) + fieldMean * REGRESSION;

  // Std: borrow from historical profile if available, otherwise use CV assumption
  const MIN_CV  = { QB: 0.50, RB: 0.65, WR: 0.70, TE: 0.65 };
  const MIN_STD = { QB: 5.0,  RB: 3.5,  WR: 3.0,  TE: 2.5  };

  let std;
  if (historicalProfile?.std > 0) {
    // Use historical std directly — it reflects actual NFL week-to-week variance
    // for this player's position and role. Only scale up if the projection is
    // well above the historical baseline (genuinely elite season expected).
    std = (historicalProfile.mean > 0 && mean > historicalProfile.mean * 1.5)
      ? historicalProfile.std * (mean / historicalProfile.mean)
      : historicalProfile.std;
  } else {
    // No history — derive std from position volatility assumption
    std = mean * (MIN_CV[pos] ?? 0.65);
  }

  // Enforce minimums — no player can be implausibly stable week-to-week
  std = Math.max(std, MIN_STD[pos] ?? 3.0, mean * (MIN_CV[pos] ?? 0.65));

  return {
    mean,
    std,
    floor:       Math.max(0, mean - std * 1.2),
    ceiling:     mean + std * 1.8,
    injury_rate: historicalProfile?.injury_rate ?? injRate,
    tier:        historicalProfile ? 12 : 2,  // 12 = combined T1+T2
  };
}

// Per-simulation cache — avoids resolving the same player repeatedly across teams
let _profileCache = {};

// Resolve the best available profile for a player.
// Returns null if no Underdog projection exists — that player contributes 0 to the sim.
function resolveProfile(name, pos, round, aid) {
  if (!BBM_MODEL) return null;

  const cacheKey = `${aid}:${round}`;
  if (aid && _profileCache[cacheKey] !== undefined) return _profileCache[cacheKey];

  const underdogProj = getUnderdogProjection(aid, round);

  // No Underdog projection → player scores zero (realistic: Underdog excluded them)
  if (!underdogProj) {
    if (aid) _profileCache[cacheKey] = null;
    return null;
  }

  // Get nflverse historical profile for variance shape (optional)
  const modelNameIdx      = _cachedModelNameIdx || (_cachedModelNameIdx = buildModelNameIndex(BBM_MODEL));
  const historicalProfile = getPlayerProfile(name, pos, modelNameIdx);

  const profile = buildProfile(underdogProj, pos, historicalProfile);
  if (aid) _profileCache[cacheKey] = profile;
  return profile;
}

// Cache the name index across the simulation run (rebuilt once per runAllSimulations call)
let _cachedModelNameIdx = null;

// Draw a single season simulation for a roster
// Returns simulated season score using best-ball weekly selection
function simulateSeason(rosterPlayers) {
  const WEEKS = 17;

  // Underdog BBM lineup: 1 QB, 2 RB, 3 WR, 1 TE, 1 FLEX (RB/WR/TE)
  const STARTER_SLOTS = { QB: 1, RB: 2, WR: 3, TE: 1 };
  const FLEX_ELIGIBLE = new Set(['RB', 'WR', 'TE']);

  // Half-PPR discount for historical (full-PPR) profiles
  const HALF_PPR_DISCOUNT = { QB: 1.0, RB: 0.92, WR: 0.88, TE: 0.90 };

  // Weekly variance calibration (empirically derived)
  const STD_CALIBRATION = 1.75;

  // Season-level projection uncertainty: Underdog projections are noisy estimates,
  // not ground truth. Even a player projected at 14 pts/week might realistically
  // average anywhere from 8 to 20 due to role changes, injuries, scheme shifts.
  // We model this as a per-player multiplier drawn once per season simulation.
  // CV (coefficient of variation) of ~22% matches historical projection accuracy:
  // a player projected at 200 pts has a std of ~44 pts around that projection.
  // This is the primary mechanism that creates realistic upset rates — without it,
  // a team with superior projections wins nearly every simulation.
  const PROJECTION_UNCERTAINTY_CV = 0.22;

  let totalScore = 0;

  const playerWeeklyScores = rosterPlayers.map(p => {
    const profile = resolveProfile(p.name, p.pos, p.round, p.aid);

    // No Underdog projection → scores zero every week
    if (!profile) return { pos: p.pos, weeks: Array(WEEKS).fill(0) };

    // Half-PPR discount only for tier 12 (combined T1+T2) — historical data was
    // computed at full PPR. Tier 2-only profiles use Underdog projections directly
    // which are already in half-PPR, so no discount needed.
    const discount = profile.tier === 12 ? (HALF_PPR_DISCOUNT[p.pos] ?? 1.0) : 1.0;
    const baseMean = (profile.mean || 6) * discount;
    const std      = (profile.std  || 5) * STD_CALIBRATION;
    const injRate  = profile.injury_rate ?? 0.10;

    // Draw a season-level multiplier for this player in this simulation.
    // This represents projection error: the player might outperform or underperform
    // their projection for the entire season due to factors we can't predict.
    const u1 = Math.random(), u2 = Math.random();
    const z  = Math.sqrt(-2 * Math.log(Math.max(u1, 1e-10))) * Math.cos(2 * Math.PI * u2);
    const seasonMultiplier = Math.max(0.3, 1.0 + z * PROJECTION_UNCERTAINTY_CV);
    const mean = baseMean * seasonMultiplier;

    const weeks = [];
    for (let w = 0; w < WEEKS; w++) {
      if (Math.random() < injRate) { weeks.push(0); continue; }
      const wu1 = Math.random(), wu2 = Math.random();
      const wz  = Math.sqrt(-2 * Math.log(Math.max(wu1, 1e-10))) * Math.cos(2 * Math.PI * wu2);
      weeks.push(Math.max(0, mean + wz * std));
    }
    return { pos: p.pos, weeks };
  });

  for (let w = 0; w < WEEKS; w++) {
    const byPos = { QB: [], RB: [], WR: [], TE: [] };
    playerWeeklyScores.forEach(p => {
      if (byPos[p.pos]) byPos[p.pos].push(p.weeks[w]);
    });

    let weekScore = 0;
    const usedIndices = { QB: 0, RB: 0, WR: 0, TE: 0 };

    // Fill required starter slots
    for (const [pos, slots] of Object.entries(STARTER_SLOTS)) {
      const scores = (byPos[pos] || []).sort((a, b) => b - a);
      for (let i = 0; i < slots && i < scores.length; i++) {
        weekScore += scores[i];
        usedIndices[pos] = (usedIndices[pos] || 0) + 1;
      }
    }

    // Fill flex slot: best remaining RB/WR/TE
    let flexBest = 0;
    for (const pos of FLEX_ELIGIBLE) {
      const scores  = (byPos[pos] || []).sort((a, b) => b - a);
      const already = usedIndices[pos] || 0;
      if (scores.length > already) {
        flexBest = Math.max(flexBest, scores[already]);
      }
    }
    weekScore += flexBest;

    totalScore += weekScore;
  }

  return totalScore;
}

// Run Monte Carlo simulation for all teams in a draft room
// Returns advance probability (0–100) for myTeamId
// Render simulation results for a room — all teams ranked by advance %
// Renders simulation results — accepts array of {entryId, isMe, simAdvancePct, title}
function renderSimResults(myDraftId, results) {
  const sorted = [...results].sort((a, b) => (b.simAdvancePct ?? 0) - (a.simAdvancePct ?? 0));
  const myResult = results.find(r => r.isMe || r.draftId === myDraftId || r.entryId === myDraftId);
  const myRank   = sorted.findIndex(r => r === myResult) + 1;
  const myPct    = myResult?.simAdvancePct ?? null;

  const simColor = myPct == null ? 'var(--text3)'
    : myPct >= 40 ? '#4ade80' : myPct >= 25 ? '#facc15'
    : myPct >= 12 ? '#fb923c' : '#f87171';


  const rowsHtml = sorted.map((r, i) => {
    const isMe  = r === myResult;
    const pct   = r.simAdvancePct ?? 0;
    const color = pct >= 40 ? '#4ade80' : pct >= 25 ? '#facc15' : pct >= 12 ? '#fb923c' : '#f87171';
    const barW  = Math.min(100, pct * 2.5);
    return `
      <div style="display:flex; align-items:center; gap:10px; padding:8px 10px; border-radius:5px;
        background:${isMe ? 'rgba(74,222,128,0.06)' : 'transparent'};
        border:1px solid ${isMe ? 'rgba(74,222,128,0.2)' : 'transparent'};
        margin-bottom:4px;">
        <div style="font-size:11px; color:var(--text3); width:18px; text-align:center; flex-shrink:0;">${i + 1}</div>
        <div style="flex:1; min-width:0;">
          <div style="font-size:12px; color:${isMe ? 'var(--green)' : 'var(--text)'}; font-weight:${isMe ? '600' : '400'};
            white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
            ${isMe ? '▶ Your team' : (r.title || `Team ${i + 1}`)}
          </div>
          <div style="margin-top:4px; background:var(--border); border-radius:2px; height:3px; overflow:hidden;">
            <div style="height:100%; border-radius:2px; background:${color}; width:${barW}%;"></div>
          </div>
        </div>
        <div style="font-family:'Syne',sans-serif; font-size:14px; font-weight:700; color:${color}; flex-shrink:0; min-width:38px; text-align:right;">${pct}%</div>
      </div>`;
  }).join('');

  return `
    <div style="display:flex; align-items:flex-start; gap:8px; margin-bottom:14px;">
      <div style="flex:1;">
        <div style="display:flex; align-items:center; gap:10px;">
          <div style="font-family:'Syne',sans-serif; font-size:14px; font-weight:700; color:var(--text);">Lobby Simulation</div>
          <button data-sim-draft-id="${myDraftId}"
            style="background:none; border:1px solid var(--border2); border-radius:4px; color:var(--text3); font-size:10px; padding:2px 8px; cursor:pointer; letter-spacing:0.04em; transition:border-color 0.15s, color 0.15s;">
            ↻ Re-run
          </button>
        </div>
      </div>
      <div style="display:flex; align-items:center; gap:10px; flex-shrink:0;">
        <div style="text-align:right;">
          <div style="font-family:'Syne',sans-serif; font-size:28px; font-weight:800; line-height:1; color:${simColor};">${myPct ?? '—'}%</div>
          <div style="font-size:9px; color:var(--text3); margin-top:3px; letter-spacing:0.07em; text-transform:uppercase;">Advance Rate</div>
        </div>
        <div style="background:var(--bg3); border:1px solid var(--border2); border-radius:6px; padding:8px 12px; text-align:center;">
          <div style="font-family:'Syne',sans-serif; font-size:22px; font-weight:800; line-height:1; color:var(--text2);">#${myRank}</div>
          <div style="font-size:8px; color:var(--text3); margin-top:2px; letter-spacing:0.05em;">of ${sorted.length}</div>
        </div>
      </div>
    </div>
    <div>${rowsHtml}</div>`;
}

// Run full lobby simulation — all 12 teams in the room, not just mine
async function runLobbySimulation(myDraftId, panelEl) {
  if (!BBM_MODEL) return;

  _cachedModelNameIdx = buildModelNameIndex(BBM_MODEL);
  _profileCache = {};  // reset per-simulation profile cache

  const myProfile = STATE.computed.draftProfiles.find(p => p.draftId === myDraftId);
  if (!myProfile) return;

  const nativeDraftId = myProfile.draftNativeId;
  const myEntryId     = myDraftId;

  // Get all teams' picks for this room
  const roomPicksByEntry = STATE.roomPicks?.[nativeDraftId];

  let rosters = [];
  if (roomPicksByEntry && Object.keys(roomPicksByEntry).length > 1) {
    rosters = Object.entries(roomPicksByEntry).map(([entryId, picks]) => {
      const players = picks.map(pick => {
        const app    = STATE.appearances[pick.appearance_id];
        const player = app ? STATE.players[app.player_id] : null;
        if (!player) return null;
        const pos = player.position_name;
        if (!['QB','RB','WR','TE'].includes(pos)) return null;
        return {
          name:  `${player.first_name} ${player.last_name}`,
          pos,
          round: Math.ceil((pick.number || 1) / PICKS_PER_ROUND),
          aid:   pick.appearance_id,
        };
      }).filter(Boolean);
      return { entryId, isMe: entryId === myEntryId, players };
    });
  } else {
    // Fallback: only my team available
    rosters = [{
      entryId: myEntryId,
      isMe: true,
      players: (myProfile.picks || []).filter(p => ['QB','RB','WR','TE'].includes(p.pos)),
    }];
  }

  const totalTeams = rosters.length;

  panelEl.innerHTML = `
    <div style="font-family:'Syne',sans-serif; font-size:14px; font-weight:700; color:var(--text); margin-bottom:6px;">Lobby Simulation</div>
    <div style="font-size:11px; color:var(--text3); margin-bottom:14px;">Running 3,000 simulations across ${totalTeams} teams…</div>
    <div style="background:var(--border); border-radius:3px; height:4px; overflow:hidden;">
      <div id="sim-progress-bar" style="height:100%; border-radius:3px; background:var(--green); width:0%; transition:width 0.2s ease;"></div>
    </div>`;

  const ITERS         = 3000;
  const ADVANCE_SPOTS = 3;
  const BATCH_SIZE    = 150;

  const advances = {};
  rosters.forEach(r => { advances[r.entryId] = 0; });

  for (let done = 0; done < ITERS; done += BATCH_SIZE) {
    const batchEnd = Math.min(done + BATCH_SIZE, ITERS);
    for (let it = done; it < batchEnd; it++) {
      const scores = rosters.map(r => ({
        entryId: r.entryId,
        score: simulateSeason(r.players),
      }));
      scores.sort((a, b) => b.score - a.score);
      for (let s = 0; s < ADVANCE_SPOTS && s < scores.length; s++) {
        advances[scores[s].entryId]++;
      }
    }
    const progressBar = document.getElementById('sim-progress-bar');
    if (progressBar) progressBar.style.width = `${Math.round((batchEnd / ITERS) * 100)}%`;
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  const results = rosters.map(r => ({
    entryId:       r.entryId,
    isMe:          r.isMe,
    simAdvancePct: Math.round((advances[r.entryId] / ITERS) * 100),
    title: r.isMe
      ? (STATE.roomUsernames?.[r.entryId] || myProfile.title || 'Your team')
      : (STATE.roomUsernames?.[r.entryId] || `Team ${r.entryId.slice(0, 6)}`),
  })).sort((a, b) => b.simAdvancePct - a.simAdvancePct);

  if (myProfile) myProfile.simAdvancePct = results.find(r => r.isMe)?.simAdvancePct ?? null;

  const simTarget = document.getElementById(`sim-panel-${myDraftId}`) || document.getElementById('tm-sim');
  if (simTarget) simTarget.innerHTML = renderSimResults(myDraftId, results);
  renderDraftCards(activeArchFilter, activeTournamentFilter);
}

// Run simulations for ALL draft profiles (called after data loads)
async function runAllSimulations() {
  if (!BBM_MODEL) return;

  setLoading(97, 'Running advance simulations…');
  _cachedModelNameIdx = buildModelNameIndex(BBM_MODEL);
  _profileCache = {};

  const rooms = {};
  STATE.computed.draftProfiles.forEach(p => {
    const key = p.draftNativeId || p.draftId;
    if (!rooms[key]) rooms[key] = [];
    rooms[key].push(p);
  });

  const ITERS = 1000;
  const ADVANCE_SPOTS = 3;
  const roomKeys = Object.keys(rooms);
  const BATCH = 5;

  for (let i = 0; i < roomKeys.length; i += BATCH) {
    const batch = roomKeys.slice(i, i + BATCH);
    batch.forEach(roomKey => {
      const roomProfiles = rooms[roomKey];
      if (roomProfiles.length <= 1) {
        roomProfiles.forEach(p => { p.simAdvancePct = null; });
        return;
      }
      const rosters = roomProfiles.map(p => ({
        draftId: p.draftId,
        players: (p.picks || []).filter(px => ['QB','RB','WR','TE'].includes(px.pos)),
      }));
      const advances = {};
      rosters.forEach(r => { advances[r.draftId] = 0; });
      for (let it = 0; it < ITERS; it++) {
        const scores = rosters.map(r => ({ draftId: r.draftId, score: simulateSeason(r.players) }));
        scores.sort((a, b) => b.score - a.score);
        for (let s = 0; s < ADVANCE_SPOTS && s < scores.length; s++) {
          advances[scores[s].draftId]++;
        }
      }
      roomProfiles.forEach(p => {
        p.simAdvancePct = Math.round((advances[p.draftId] / ITERS) * 100);
      });
    });
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  setLoading(99, 'Done!');
}

// Load the BBM model JSON from the extension bundle
async function loadBBMModel() {
  try {
    const url = typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('bbm_final_model.json')
      : 'bbm_final_model.json';
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('Model not found');
    BBM_MODEL = await resp.json();
    console.log(`BBM model loaded: ${BBM_MODEL.meta.total_teams.toLocaleString()} historical teams, ${BBM_MODEL.meta.nfl_players} player profiles`);
  } catch (e) {
    console.warn('BBM model not loaded:', e.message, '— simulation features disabled');
    BBM_MODEL = null;
  }
}
