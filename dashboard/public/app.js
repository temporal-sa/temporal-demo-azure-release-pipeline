// Presenter dashboard page: polls the local dashboard server and renders. No build step.
'use strict';

const STAGES = [
  ['build', 'Build'],
  ['scan', 'Scan'],
  ['sign', 'Sign'],
  ['verify-staging', 'Verify'],
  ['staging-deploy', 'Staging deploy'],
  ['staging-checks', 'Staging checks'],
  ['approval', 'Approval'],
  ['verify-prod', 'Verify'],
  ['prod-rollout', 'Prod rollout'],
];
const STEP_TEXT = {
  createBuildServer: 'creating the build server',
  awaitBuild: 'building on the build server',
  resolveDigest: 'resolving the image digest',
  teardownBuildServer: 'tearing down the build server',
  scanImage: 'scanning the image',
  signImage: 'signing the image',
  verifyImage: 'verifying the signature',
  deployStaging: 'deploying to staging',
  awaitRevisionReady: 'waiting for the new revision',
  runChecks: 'running staging checks',
  getActiveProdRevision: 'reading prod',
  createProdRevision: 'creating the prod revision',
  setTraffic: 'shifting traffic',
  watchHealth: 'watching health',
  deactivateRevision: 'retiring the old revision',
};

const ui = {
  overview: null,
  view: null,
  selected: null,
  pinned: false, // true once the presenter picks a release; otherwise follow the newest
  approvalKey: null,
  approvalError: '',
  busy: false,
  dismissed: null, // startedAt of the banner run whose result was dismissed
};

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const short = (sha) => (sha ? sha.slice(0, 7) : '');
const link = (href, text) =>
  href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>` : '';

function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function duration(start, end) {
  if (!start) return '';
  const s = Math.max(0, Math.round(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

async function api(path, body) {
  const res = await fetch(
    path,
    body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {},
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !('ok' in data)) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// --- Polling -------------------------------------------------------------------------------------

async function pollOverview() {
  try {
    ui.overview = await api('/api/overview');
    const newest = ui.overview.releases[0];
    if (!ui.pinned && newest) ui.selected = newest.id;
    renderHeader();
    renderList();
  } catch (err) {
    $('worker').textContent = `dashboard server unreachable: ${err.message}`;
    $('worker').className = 'pill bad';
  }
}

async function pollDetail() {
  if (!ui.selected) return;
  const id = ui.selected;
  try {
    const view = await api(`/api/releases/${encodeURIComponent(id)}`);
    if (id !== ui.selected) return;
    ui.view = view;
  } catch (err) {
    ui.view = { id, error: err.message };
  }
  renderHeader();
  renderDetail();
}

function loop(fn, ms) {
  const tick = async () => {
    await fn();
    setTimeout(tick, ms);
  };
  tick();
}

// --- Header and list -----------------------------------------------------------------------------

function renderHeader() {
  const o = ui.overview;
  const v = ui.view;
  const w = $('worker');
  if (v && !v.error && v.id === ui.selected) {
    w.textContent = v.worker === 'online' ? 'worker: online' : 'worker: OFFLINE';
    w.className = `pill ${v.worker === 'online' ? 'ok' : 'bad'}`;
  }
  if (!o) return;
  const b = $('builds');
  const az = o.azure;
  if (!az.configured) {
    b.textContent = 'build servers: (Azure not configured)';
    b.className = 'pill';
  } else if (az.buildServers) {
    const n = az.buildServers.length;
    b.textContent = `build servers: ${n}`;
    b.title = az.buildServers.join(', ') || 'none';
    b.className = `pill ${n > 0 ? 'warn' : ''}`;
  }
  if (az.error) b.title = `Azure error: ${az.error}`;
  $('links').innerHTML = [
    link(o.config.temporalUi, 'Temporal UI'),
    link(o.config.stagingUrl, 'staging'),
    link(o.config.prodUrl, 'prod'),
  ].join('');
  renderShip(o.banner);
}

function renderShip(run) {
  const btn = $('ship');
  btn.disabled = ui.busy || run.running;
  btn.textContent = run.running ? 'Opening and merging the PR…' : 'Ship a banner change';
  const box = $('ship-status');
  if (run.running || run.ok === undefined || run.startedAt === ui.dismissed) {
    box.hidden = !run.running;
    box.className = 'notice';
    box.textContent = run.running
      ? 'Opening a PR that sets the banner to the current time, then merging it…'
      : '';
    return;
  }
  box.hidden = false;
  box.className = `notice ${run.ok ? '' : 'bad'}`;
  box.innerHTML = run.ok
    ? `Merged ${link(run.prUrl, run.prUrl || 'the PR')}. The release starts from the push to main. <a href="#" data-dismiss>dismiss</a>`
    : `Couldn't ship the banner change. <a href="#" data-dismiss>dismiss</a><pre>${esc(run.output)}</pre>`;
}

function statusTag(r) {
  if (r.status === 'RUNNING')
    return r.awaitingApproval ? ['waiting', 'awaiting approval'] : ['running', r.stage || 'running'];
  if (r.status === 'COMPLETED') return [r.stage || 'succeeded', r.stage || 'completed'];
  return [
    r.stage === 'cancelled' || r.status === 'CANCELED' ? 'cancelled' : 'failed',
    r.stage && !STAGES.some(([k]) => k === r.stage) ? r.stage : r.status.toLowerCase(),
  ];
}

function renderList() {
  const items = ui.overview.releases.map((r) => {
    const [cls, text] = statusTag(r);
    return `<li data-id="${esc(r.id)}" class="${r.id === ui.selected ? 'selected' : ''}">
      <div class="row"><span class="mono">${esc(short(r.commit))}</span><span class="tag ${esc(cls)}">${esc(text)}</span></div>
      <div class="muted">${esc(ago(r.startTime))}</div></li>`;
  });
  $('releases').innerHTML =
    items.join('') || '<li class="muted">No releases yet. Ship a banner change to start one.</li>';
}

// --- Detail --------------------------------------------------------------------------------------

function renderDetail() {
  const v = ui.view;
  const el = $('detail');
  if (!v) return;
  if (v.error) {
    el.innerHTML = `<div class="card"><p class="error">${esc(v.error)}</p></div>`;
    return;
  }
  if (!el.dataset.id || el.dataset.id !== v.id) {
    el.dataset.id = v.id;
    el.innerHTML = `<div id="d-head" class="card"></div><div id="d-stages" class="card"></div>
      <div id="d-approval"></div><div id="d-prod"></div><div id="d-facts" class="card"></div>`;
    ui.approvalKey = null;
  }
  renderHead(v);
  renderStages(v);
  renderApproval(v);
  renderProd(v);
  renderFacts(v);
}

function renderHead(v) {
  const s = v.state;
  const o = ui.overview?.config;
  const [cls, text] = statusTag(v);
  $('d-head').innerHTML = `
    <div class="row"><h3>Release <span class="mono">${esc(short(v.commit))}</span>
      <span class="tag ${esc(cls)}">${esc(text)}</span></h3>
      <span class="muted">started ${esc(ago(v.startTime))}${s?.author ? ` · by ${esc(s.author)}` : ''}</span></div>
    <nav>${link(o ? o.workflowUrlPrefix + encodeURIComponent(v.id) : '', 'Open in Temporal UI')}
      ${link(s?.staging?.url, 'staging')} ${link(s?.prod?.url, 'prod')}</nav>
    ${v.outcome?.reason ? `<p class="${v.outcome.status === 'succeeded' ? 'muted' : 'error'}">${esc(v.outcome.reason)}</p>` : ''}`;
}

function renderStages(v) {
  const offline = v.worker === 'offline' && v.status === 'RUNNING';
  const box = $('d-stages');
  box.classList.toggle('offline', offline);
  box.classList.toggle('stale', offline);
  const tiles = STAGES.map(([key, label]) => {
    const st = v.stages[key] || { status: 'pending' };
    const time = st.startedAt ? duration(st.startedAt, st.endedAt) : '';
    return `<div class="stage ${esc(st.status)}" title="${esc(st.detail || st.status)}">
      <div class="name">${esc(label)}</div><div class="time">${esc(time || st.status)}</div></div>`;
  }).join('');
  const steps = (v.pending || []).map((p) => {
    const what = STEP_TEXT[p.activity] || p.activity;
    const where =
      p.state === 'scheduled'
        ? 'waiting for a worker'
        : p.state === 'started'
          ? `with a worker${p.lastHeartbeat ? `, last heartbeat ${ago(p.lastHeartbeat)}` : ''}`
          : '';
    return `<li><span class="mono">${esc(p.activity)}</span>: ${esc(what)} (${esc(where)}${p.attempt > 1 ? `, attempt ${p.attempt}` : ''})${
      p.lastFailure ? `<div class="muted">last failure: ${esc(p.lastFailure)}</div>` : ''
    }</li>`;
  });
  box.innerHTML = `
    ${offline ? `<p><span class="pill bad">worker OFFLINE</span> <span class="muted">No worker is answering. Temporal still holds the release: the stage in progress and the step waiting to run are from the Temporal service's own record.</span></p>` : ''}
    <div class="stages">${tiles}</div>
    ${steps.length ? `<h3 style="margin-top:14px">Now</h3><ul class="muted" style="margin:0;padding-left:18px">${steps.join('')}</ul>` : ''}`;
}

function renderApproval(v) {
  const box = $('d-approval');
  const a = v.state?.approval;
  const awaiting = v.status === 'RUNNING' && (a ? a.awaiting : v.awaitingApproval);
  const key = awaiting ? `${v.id}:awaiting` : null;
  if (!awaiting) {
    box.innerHTML = '';
    ui.approvalKey = null;
    return;
  }
  // Build the form once per release so typing isn't interrupted by polling.
  if (ui.approvalKey !== key) {
    ui.approvalKey = key;
    ui.approvalError = '';
    box.innerHTML = `<div class="card"><h3>Approval</h3><div class="grid2">
      <div id="a-facts" class="facts"></div>
      <div><label>Reviewer<input id="a-reviewer" placeholder="your GitHub login" /></label>
      <label>Reason (optional)<input id="a-reason" placeholder="looks good" /></label>
      <div class="actions"><button class="primary" data-decision="approve" type="button">Approve</button>
      <button class="danger" data-decision="reject" type="button">Reject</button></div>
      <div id="a-error" class="error"></div></div></div></div>`;
  }
  const s = v.state;
  // Default the reviewer to the change's author (self-approval is allowed in this demo). The author
  // is known once a worker has answered, so fill it in then, unless the presenter has typed a name.
  const input = $('a-reviewer');
  if (s?.author && !input.value && !input.dataset.edited) input.value = s.author;
  $('a-facts').innerHTML = s
    ? `<span class="k">Author</span><span class="v">${esc(s.author)}</span>
       <span class="k">Image</span><span class="v mono">${esc(s.digest)}</span>
       <span class="k">Scan</span><span class="v">${esc(s.scanSummary)}</span>
       <span class="k">Staging</span><span class="v">${link(s.staging?.url, s.staging?.url)}</span>
       <span class="k">Checks</span><span class="v">${(s.staging?.checks || []).map((c) => `${c.passed ? '✓' : '✗'} ${esc(c.name)}`).join('<br>')}</span>
       <span class="k">Expires</span><span class="v">${esc(a?.deadline ? new Date(a.deadline).toLocaleString() : '')}</span>`
    : `<span class="k">Details</span><span class="v muted">Shown when a worker is online.</span>`;
  $('a-error').textContent = ui.approvalError;
}

function renderProd(v) {
  const box = $('d-prod');
  const traffic = ui.overview?.azure?.prodTraffic;
  const p = v.state?.prod;
  if (!traffic) {
    box.innerHTML = '';
    return;
  }
  const mine = p?.newRevision;
  const bars = traffic
    .slice()
    .sort((a, b) => (a.revision === mine ? -1 : b.revision === mine ? 1 : 0))
    .map((t, i) => {
      const name = t.revision.split('--').pop();
      return `<div class="t${t.revision === mine ? 0 : i === 0 ? 1 : 2}" style="width:${t.weight}%" title="${esc(t.revision)}">${esc(name)} ${t.weight}%</div>`;
    })
    .join('');
  const health = p?.lastHealth ? ` · last health watch: ${p.lastHealth.checks} checks, healthy` : '';
  const watch = p?.watchEndsAt
    ? ` · watching health until ${new Date(p.watchEndsAt).toLocaleTimeString()}`
    : '';
  box.innerHTML = `<div class="card"><h3>Production traffic</h3><div class="traffic">${bars}</div>
    <p class="muted">${mine ? `This release's revision: <span class="mono">${esc(mine)}</span>` : 'Live from Azure.'}${esc(watch)}${esc(health)}</p></div>`;
}

function renderFacts(v) {
  const s = v.state;
  const rows = [
    ['Workflow', `<span class="mono">${esc(v.id)}</span>`],
    ['Commit', `<span class="mono">${esc(v.commit)}</span>`],
    s?.build?.serverName && [
      'Build server',
      `<span class="mono">${esc(s.build.serverName)}</span> (${esc(s.build.state)})`,
    ],
    s?.imageRef && ['Image', `<span class="mono">${esc(s.imageRef)}</span>`],
    s?.scanSummary && ['Scan', esc(s.scanSummary)],
    s?.staging?.checks && [
      'Staging checks',
      s.staging.checks.map((c) => `${c.passed ? '✓' : '✗'} ${esc(c.name)}: ${esc(c.detail)}`).join('<br>'),
    ],
    s?.approval?.decision && [
      'Approval',
      `${s.approval.decision === 'approve' ? 'approved' : 'rejected'} by ${esc(s.approval.reviewer)}${s.approval.reason ? `: ${esc(s.approval.reason)}` : ''}`,
    ],
    [
      'View from',
      v.source === 'live'
        ? 'the worker (live)'
        : v.source === 'cached'
          ? 'the worker (cached, release closed)'
          : "the Temporal service's record",
    ],
  ].filter(Boolean);
  $('d-facts').innerHTML =
    `<div class="facts">${rows.map(([k, val]) => `<span class="k">${esc(k)}</span><span class="v">${val}</span>`).join('')}</div>`;
}

// --- Events --------------------------------------------------------------------------------------

document.addEventListener('click', async (e) => {
  const li = e.target.closest('#releases li[data-id]');
  if (li) {
    ui.selected = li.dataset.id;
    ui.pinned = ui.overview?.releases[0]?.id !== ui.selected; // picking the newest resumes following
    ui.view = null;
    renderList();
    pollDetail();
    return;
  }
  if (e.target.matches('[data-dismiss]')) {
    e.preventDefault();
    $('ship-status').hidden = true;
    ui.dismissed = ui.overview?.banner?.startedAt ?? null;
    return;
  }
  const decision = e.target.dataset?.decision;
  if (decision && ui.view) {
    const reviewer = $('a-reviewer').value.trim();
    document.querySelectorAll('[data-decision]').forEach((b) => (b.disabled = true));
    ui.approvalError = '';
    try {
      const r = await api(`/api/releases/${encodeURIComponent(ui.view.id)}/approval`, {
        reviewer,
        decision,
        reason: $('a-reason').value.trim() || undefined,
      });
      ui.approvalError = r.ok ? '' : r.error;
    } catch (err) {
      ui.approvalError = err.message;
    }
    $('a-error').textContent = ui.approvalError;
    document.querySelectorAll('[data-decision]').forEach((b) => (b.disabled = false));
    pollDetail();
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'a-reviewer') e.target.dataset.edited = 'true';
});

$('ship').addEventListener('click', async () => {
  ui.busy = true;
  renderShip({ running: true });
  ui.pinned = false; // follow the release this starts
  try {
    const run = await api('/api/banner', {});
    if (ui.overview) ui.overview.banner = run;
    renderShip(run);
  } catch (err) {
    renderShip({ running: false, ok: false, output: err.message });
  }
  ui.busy = false;
  pollOverview();
});

loop(pollOverview, 2000);
loop(pollDetail, 1500);
