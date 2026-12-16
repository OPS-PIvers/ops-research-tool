/**
 * Teacher Console endpoints — called from the Console HTML via
 * google.script.run. All endpoints share the same auth pattern:
 *
 *   const actorEmail = getActorEmail_();
 *   const staff = assertStaff_(actorEmail);   // throws 'Not authorized' if null
 *
 * Identity comes from the GAS session. Clients cannot spoof; non-staff
 * users hitting the URL or crafting manual google.script.run calls are
 * rejected at the server.
 */

/**
 * Compose a display name from roster Last + First, falling back to email
 * when both name fields are blank. Matches the 7-col roster schema.
 * @param {Object} rosterRow - object with Last, First, Email properties
 * @returns {string}
 */
function composeStudentName_(rosterRow) {
  const composed = (String(rosterRow.Last || '') + ', ' + String(rosterRow.First || '')).replace(/^, |, $/g, '');
  return composed || String(rosterRow.Email || '');
}

/**
 * Bootstrap data: caller identity + staff entry + role + classes the
 * caller teaches. The Console JS gates the UI on `staff === null`.
 */
function consoleGetContext() {
  const actorEmail = getActorEmail_();
  const staff = getStaffEntry_(actorEmail);
  if (!staff) {
    return { ok: true, actor: actorEmail, staff: null, role: null, teacherClasses: [] };
  }
  const role = staff.Role === ROLES.ADMIN ? 'admin' : 'teacher';
  const teacherClasses = role === 'admin' ? null : listClassesTaughtBy_(actorEmail);
  return {
    ok: true, actor: actorEmail, staff, role, teacherClasses,
    classLabels: buildClassLabelMap_(),
    sampleDataEnabled: consoleSampleDataEnabled_(),   // drives the header demo toggle
  };
}

/**
 * Class KEY → clean display parts, loaded once with the session so the client
 * can render "Name · Period" instead of the composed key ("Name Period — Last")
 * everywhere, appending the teacher only where two visible labels collide.
 * Legacy rows (blank Name) label as their key — no visual change for them.
 */
function buildClassLabelMap_() {
  const staffLast = {};
  readAllAsObjects_(getTab_(rosterWorkbook_(), TABS.STAFF), HEADERS.STAFF).forEach((s) => {
    const parts = String(s.Name || '').trim().split(/\s+/).filter(Boolean);
    staffLast[String(s.Email || '').toLowerCase()] = parts.length ? parts[parts.length - 1] : '';
  });
  const map = {};
  listClasses_().forEach((c) => {
    map[c.Class] = {
      label: classDisplayLabel_(c),
      teacherName: staffLast[c.TeacherEmail] || '',
    };
  });
  return map;
}

/**
 * First-paint bundle for the Console: context + the caller's project list in
 * ONE google.script.run round-trip (the client used to chain two). Non-staff
 * get ctx only (projects: null) so the unauthorized panel still renders.
 */
function consoleBootstrap(filter) {
  const ctx = consoleGetContext();
  if (!ctx || !ctx.staff) return { ok: true, ctx, projects: null };
  const projects = consoleGetMyProjects(filter || 'active');
  return { ok: true, ctx, projects: projects.projects || [] };
}

// listClassesTaughtBy_ now lives in 40_roster_model.js (Classes v2): it reads the
// Classes tab's TeacherEmail (one teacher per class) instead of scanning every
// student row. Defined there, not here, to avoid same-name shadowing.

/**
 * Throws 'Not authorized' if the caller isn't on the Staff sheet. Returns
 * the staff entry so callers can read .Role without re-fetching.
 */
function assertStaff_(actorEmail) {
  const staff = getStaffEntry_(actorEmail);
  if (!staff) throw new Error('Not authorized');
  return staff;
}

/** Convenience: true iff the staff entry's Role is admin. */
function isAdmin_(staff) {
  return staff && staff.Role === ROLES.ADMIN;
}

/**
 * Projects the caller has access to. Teachers see projects whose
 * memberClasses intersect classes they teach; admins see all.
 *
 * filter: 'active' (default) or 'archived'.
 *
 * Per spec §6: the project list is read-light. No per-student-sheet opens
 * happen here. Each card's studentCount is computed from the Roster
 * (rows whose Class ∈ memberClasses ∩ teacherClasses).
 */
function consoleGetMyProjects(filter) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  const wantStatus = (filter === 'archived') ? PROJECT_STATUS.ARCHIVED : PROJECT_STATUS.ACTIVE;

  const all = listProjects_();
  const bundles = listBundles_();
  const bundleById = {};
  bundles.forEach((b) => { bundleById[b.bundleId] = b; });

  const teacherClasses = isAdmin_(staff) ? null : listClassesTaughtBy_(actorEmail);

  const visible = all.filter((p) => {
    if (p.status !== wantStatus) return false;
    if (isAdmin_(staff)) return true;
    const projectClasses = projectClassList_(p);
    return projectClasses.some((c) => teacherClasses.indexOf(c) >= 0);
  });

  const projects = visible.map((p) => {
    const projectClasses = projectClassList_(p);
    const scopedClasses = isAdmin_(staff)
      ? projectClasses
      : projectClasses.filter((c) => teacherClasses.indexOf(c) >= 0);
    // Distinct students enrolled in any scoped class (multi-class aware, deduped).
    const studentCount = excludeSampleIfDisabled_(studentsInClasses_(scopedClasses)).length;
    const bundle = bundleById[p.bundleId] || null;
    return {
      projectId: p.projectId,
      name: p.name,
      schoolYear: p.schoolYear,
      bundleId: p.bundleId,
      bundleName: bundle ? bundle.name : '(unknown bundle)',
      memberClasses: projectClasses,
      scopedClasses,         // classes the caller actually sees
      studentCount,
      status: p.status,
      requirements: parseProjectRequirements_(p),
    };
  });

  // Sort: schoolYear desc, then name asc.
  projects.sort((a, b) => {
    if (a.schoolYear !== b.schoolYear) return a.schoolYear > b.schoolYear ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { ok: true, projects };
}

/** Parse a project's comma-separated memberClasses into a trimmed string array. */
function projectClassList_(project) {
  return String(project.memberClasses || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Validate raw requirements form input → a compact object suitable for
 * JSON.stringify into the registry. Unset (blank/undefined/0) numeric fields are
 * OMITTED; requireCitation / requireClassification / requireAnnotation always
 * present (default true). Throws on a bad
 * number so the teacher gets a clear message. Pure.
 */
function validateRequirementsInput_(raw) {
  raw = raw || {};
  const out = {};
  const intField = (v, label, max) => {
    if (v === '' || v === null || v === undefined) return undefined;  // unset
    const n = Math.floor(Number(v));
    if (n === 0) return undefined;   // teachers type 0 to remove a minimum
    if (!isFinite(n) || n < 1) throw new Error(label + ' must be a whole number ≥ 1');
    if (max && n > max) throw new Error(label + ' cannot exceed ' + max);
    return n;
  };
  const ms = intField(raw.minSources, 'Min sources');                          if (ms !== undefined) out.minSources = ms;
  const mt = intField(raw.minTotalHighlights, 'Min total highlights');         if (mt !== undefined) out.minTotalHighlights = mt;
  const mp = intField(raw.minPrimarySources, 'Min primary sources');          if (mp !== undefined) out.minPrimarySources = mp;
  const mq = intField(raw.minSecondarySources, 'Min secondary sources');      if (mq !== undefined) out.minSecondarySources = mq;
  const mh = intField(raw.minHighlightsPerSource, 'Min highlights per source'); if (mh !== undefined) out.minHighlightsPerSource = mh;
  const mc = intField(raw.minDistinctCategories, 'Min distinct categories', 5); if (mc !== undefined) out.minDistinctCategories = mc;
  out.requireCitation = raw.requireCitation === false ? false : true;
  out.requireClassification = raw.requireClassification === false ? false : true;
  out.requireAnnotation = raw.requireAnnotation === false ? false : true;
  return out;
}

/**
 * Create a project from the Console wizard. Server validates inputs and
 * calls the existing createProject_ helper, which provisions the project
 * folder. Returns the new project record (same shape as
 * consoleGetMyProjects but for a single project).
 */
function consoleCreateProject(args) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!args) throw new Error('args required');
  const name = String(args.name || '').trim();
  const schoolYear = String(args.schoolYear || '').trim();
  const bundleId = String(args.bundleId || '').trim();
  const memberClasses = Array.isArray(args.memberClasses)
    ? args.memberClasses.map((s) => String(s).trim()).filter(Boolean)
    : [];

  if (!name || name.length > 80)                  throw new Error('Name must be 1–80 characters');
  if (!schoolYear)                                throw new Error('School year required');
  if (!bundleId)                                  throw new Error('Bundle required');
  if (!getBundle_(bundleId))                      throw new Error('Unknown bundle');
  if (memberClasses.length === 0)                 throw new Error('At least one class required');

  // Teachers can only assign classes they themselves teach.
  if (!isAdmin_(staff)) {
    const taught = listClassesTaughtBy_(actorEmail);
    const outside = memberClasses.filter((c) => taught.indexOf(c) < 0);
    if (outside.length > 0) {
      throw new Error('You cannot assign classes you do not teach: ' + outside.join(', '));
    }
  }

  const requirements = validateRequirementsInput_(args.requirements);

  const project = createProject_({
    name, schoolYear, bundleId, memberClasses,
    createdBy: actorEmail, requirements,
  });

  // Return a shape compatible with consoleGetMyProjects entries (sans the
  // computed studentCount — the client refetches the list anyway).
  const bundle = getBundle_(bundleId);
  return {
    ok: true,
    project: {
      projectId: project.projectId,
      name: project.name,
      schoolYear: project.schoolYear,
      bundleId: project.bundleId,
      bundleName: bundle.name,
      memberClasses,
      scopedClasses: memberClasses,
      studentCount: 0,    // client will refetch for accurate counts
      status: project.status,
      requirements: parseProjectRequirements_(project),
    },
  };
}

/**
 * Flip a project's status to archived, move its Drive folder under
 * Archived/, clear any stale activeProjectId prefs, and write an audit
 * event. Anyone on staff can archive any project (authorization is by
 * staff role, not project ownership — both admins and teachers).
 */
function consoleArchiveProject(projectId) {
  const actorEmail = getActorEmail_();
  assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const result = archiveProjectFully_(projectId, AUDIT_ACTIONS.ARCHIVE, actorEmail, '');
  return { ok: true, projectId, errors: result.errors };
}

function consoleUnarchiveProject(projectId) {
  const actorEmail = getActorEmail_();
  assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const result = unarchiveProjectFully_(projectId, actorEmail, '');
  return { ok: true, projectId, errors: result.errors };
}

/**
 * Edit a project's requirements after creation. Soft settings — staff-gated
 * (any staff, like archive/unarchive), no class-ownership restriction. Rewrites
 * only the requirements cell. Returns the normalized requirements.
 */
function consoleUpdateProjectRequirements(projectId, requirements) {
  const actorEmail = getActorEmail_();
  assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  const validated = validateRequirementsInput_(requirements);
  const ss = SpreadsheetApp.openById(CONFIG.PROJECTS_SHEET_ID);
  const tab = getTab_(ss, TABS.PROJECTS);
  ensureHeaders_(tab, HEADERS.PROJECTS);   // heals the trailing column if absent
  const rowIdx = findRowByKey_(tab, HEADERS.PROJECTS, 'projectId', projectId);
  if (rowIdx < 0) throw new Error('Unknown projectId ' + projectId);
  const col = HEADERS.PROJECTS.indexOf('requirements') + 1;
  const json = JSON.stringify(validated);
  tab.getRange(rowIdx, col).setValue(json);
  invalidateProjectsCache_();
  return { ok: true, projectId, requirements: parseProjectRequirements_({ requirements: json }) };
}

/**
 * Per-project dashboard data. Returns precomputed aggregates per student
 * (no raw highlight/source data crosses the wire for the dashboard).
 *
 * Teacher: only sees students whose Class ∈ classes they teach AND ∈
 * project.memberClasses. Admin: sees all students in the project.
 */
// Dashboard cache TTL (seconds). Short by design — the cache is correctness-
// neutral (the per-student Sheets stay authoritative; stale ≤ TTL), and the
// Refresh button bypasses it. Keeps repeated navigation/refocus instant
// without a write-path invalidation hook.
var DASH_CACHE_TTL_SEC = 45;

/**
 * @param {string} projectId
 * @param {string} [className]   Narrow to a single class (drives the client's
 *                               per-class fan-out). Omit for the actor's full scope.
 * @param {boolean} [bypassCache] Skip the read cache (Refresh button).
 */
function consoleGetProjectDashboard(projectId, className, bypassCache) {
  const t0 = Date.now();
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  const bundle = getBundle_(project.bundleId);
  resetGroupSheetCache_();

  const projectClasses = projectClassList_(project);
  const teacherClasses = isAdmin_(staff) ? null : listClassesTaughtBy_(actorEmail);
  let scopedClasses = isAdmin_(staff)
    ? projectClasses
    : projectClasses.filter((c) => teacherClasses.indexOf(c) >= 0);
  // The caller's full set of classes for this project (BEFORE any single-class
  // filter) — drives the dashboard's class-period toggle.
  const availableClasses = scopedClasses.slice().sort();
  if (className) {
    const cn = String(className).trim();
    scopedClasses = scopedClasses.filter((c) => c === cn);
  }

  // Scope-keyed short-TTL cache. Classes fully determine the data, so two
  // teachers with the same scope share an entry; the actor email is not needed
  // in the key.
  const cache = CacheService.getScriptCache();
  // Sample-data state changes the enrolled set, so it must key the cache —
  // otherwise toggling would serve a stale (with/without sample) dashboard.
  const reqFp = shortHash_(JSON.stringify(parseProjectRequirements_(project)));
  const cacheKey = 'dash:v1:' + projectId + ':' + scopedClasses.slice().sort().join(',') +
    (consoleSampleDataEnabled_() ? ':s1' : ':s0') + ':r' + reqFp;
  if (!bypassCache) {
    const hit = cache.get(cacheKey);
    if (hit) { try { return JSON.parse(hit); } catch (e) { /* corrupt — recompute */ } }
  }

  // Parallel read is the fast path. If it wholesale-fails (e.g. the Sheets API
  // is disabled in the GCP project, or a transient outage), fall back to the
  // serial SpreadsheetApp path so the dashboard is never empty — correct-but-
  // slow beats fast-but-blank. A partial failure (one bad sheet) keeps the
  // parallel result; that sheet just shows zeros and is logged.
  // Timing — decides whether the deferred precomputed rollup (CLAUDE.md §4) is
  // worth building. Read it from the Executions log on a real whole-class load.
  const tRead = Date.now();
  let path = 'parallel';
  let result;
  try {
    result = computeDashboardParallel_(project, scopedClasses, bundle);
    if (result.readRequested > 0 && result.readErrors >= result.readRequested) {
      console.warn('[OPS] dashboard parallel read fully failed (' + result.readErrors +
        '/' + result.readRequested + ' sheets); falling back to serial.');
      path = 'serial';
      result = computeDashboardSerial_(project, scopedClasses, bundle);
    }
  } catch (e) {
    console.warn('[OPS] dashboard parallel path threw; serial fallback: ' + (e && e.message || e));
    path = 'serial';
    result = computeDashboardSerial_(project, scopedClasses, bundle);
  }
  const timing = {
    path: path,
    classes: scopedClasses.length,
    students: (result.students || []).length,
    sheets: result.readRequested || 0,
    setupMs: tRead - t0,
    readMs: Date.now() - tRead,
  };
  const students = result.students;
  const groups = result.groups;

  const unarchive = latestUnarchiveFor_(project.projectId);
  const banner = (function () {
    if (!unarchive) return undefined;
    const ageMs = Date.now() - new Date(unarchive.at).getTime();
    if (ageMs < 0 || ageMs > 7 * 24 * 3600 * 1000) return undefined;
    return { eventId: unarchive.eventId, actor: unarchive.actor, at: unarchive.at };
  })();

  const resp = {
    ok: true,
    project: {
      projectId: project.projectId,
      name: project.name,
      schoolYear: project.schoolYear,
      bundleName: bundle ? bundle.name : '',
      bundle: bundle ? {
        bundleId: bundle.bundleId,
        name: bundle.name,
        custom: !!(bundle.custom === true || (typeof bundle.custom === 'string' && bundle.custom.toLowerCase() === 'true') || (bundle.name && bundle.name.toLowerCase().includes('custom'))),
        label1: bundle.label1, label2: bundle.label2, label3: bundle.label3, label4: bundle.label4, label5: bundle.label5,
        color1: bundle.color1, color2: bundle.color2, color3: bundle.color3, color4: bundle.color4, color5: bundle.color5,
      } : null,
      memberClasses: projectClasses,
      scopedClasses,
      availableClasses,                                   // all the caller's classes for this project
      activeClass: className ? String(className).trim() : null,
      requirements: parseProjectRequirements_(project),
    },
    students,
    groups,
    asOf: nowIso_(),
    timing: timing,   // the cold-read cost; a cache hit replays it unchanged
  };
  timing.totalMs = Date.now() - t0;
  console.log('[OPS] dashboard timing ' + projectId + ' ' + JSON.stringify(timing));
  if (banner) resp.recentUnarchive = banner;
  // >100KB values (a huge admin 'all' scope) silently fail to cache — caught
  // here so the request still returns; the parallel path is fast regardless.
  try { cache.put(cacheKey, JSON.stringify(resp), DASH_CACHE_TTL_SEC); } catch (e) { /* skip cache */ }
  return resp;
}

/**
 * Distinct students enrolled in any of `scopedClasses`, shaped like the old flat
 * roster row ({ID,First,Last,Email,Class}) so the dashboard aggregator is
 * unchanged. Multi-class aware: a student in two scoped classes appears ONCE
 * (deduped by email); `Class` shows the first in-scope class (stable sort) for
 * display. Sample students drop out when the demo toggle is off — single
 * chokepoint for the dashboard student list.
 */
function dashboardEnrolled_(scopedClasses) {
  const inScope = excludeSampleIfDisabled_(studentsInClasses_(scopedClasses));
  return inScope.map((s) => ({
    ID: s.ID, First: s.First, Last: s.Last, Email: s.Email,
    Class: dashboardClassFor_(s.classes, scopedClasses),
  }));
}

/** Pure: the class to show for a student: first in-scope class, else first class. */
function dashboardClassFor_(classes, scopedClasses) {
  const sorted = (classes || []).slice().sort();
  return sorted.find((c) => (scopedClasses || []).indexOf(c) >= 0) || sorted[0] || '';
}

/**
 * The dashboard's student list: everyone enrolled in scope, plus the members
 * of in-scope groups who are only in OTHER classes (a cross-period group
 * shown on the P1 tab still lists its P9 member). Those extra rows carry
 * otherClass: true so the client can label them and leave them out of the
 * class's student count. `groupsInScope` comes from listGroupsForProject_.
 */
function dashboardRoster_(project, scopedClasses, groupsInScope) {
  const enrolled = dashboardEnrolled_(scopedClasses);
  const have = {};
  enrolled.forEach((r) => { have[String(r.Email).toLowerCase()] = true; });
  (groupsInScope || []).forEach((g) => {
    (g.memberEmails || []).forEach((e) => {
      const em = String(e).toLowerCase();
      if (have[em]) return;
      const r = getStudentRosterEntry_(em);
      if (!r) return;
      have[em] = true;
      enrolled.push({
        ID: r.ID, First: r.First, Last: r.Last, Email: r.Email,
        Class: dashboardClassFor_((g.memberClassMap && g.memberClassMap[em]) || r.classes, []),
        otherClass: true,
      });
    });
  });
  return enrolled;
}

/** Pure: does a group (with memberClasses) belong on a dashboard scoped to these classes? */
function groupInDashboardScope_(group, scopedClasses) {
  return ((group && group.memberClasses) || [group && group.className])
    .some((c) => (scopedClasses || []).indexOf(c) >= 0);
}

/**
 * Build the {students, groups} aggregates by reading every Sheet in scope
 * CONCURRENTLY (manifest-resolved ids → batch fetch). This is the production
 * path. `computeDashboardSerial_` below is the byte-for-byte equivalent using
 * sequential SpreadsheetApp opens — kept as the parity baseline
 * (devTestDashboardParityParallelVsSerial) and an emergency fallback.
 */
function computeDashboardParallel_(project, scopedClasses, bundle) {
  const requirements = parseProjectRequirements_(project);

  // Groups in scope (any member in a scoped class) — opens each group Sheet
  // once (O(groups)) for membership + tab gids.
  const groupsInProject = listGroupsForProject_(project)
    .filter((g) => groupInDashboardScope_(g, scopedClasses));
  const enrolled = dashboardRoster_(project, scopedClasses, groupsInProject);
  const emailToGroupSheet = {};   // emailLower → group sheetId
  const groupSheetToId = {};      // group sheetId → groupId
  const descById = {};            // sheetId → { id, sourcesGid, highlightsGid } for the CSV reader
  groupsInProject.forEach((g) => {
    groupSheetToId[g.sheetId] = g.groupId;
    descById[g.sheetId] = { id: g.sheetId, sourcesGid: g.sourcesGid, highlightsGid: g.highlightsGid };
    (g.memberEmails || []).forEach((e) => { emailToGroupSheet[String(e).toLowerCase()] = g.sheetId; });
  });

  // Resolve every enrolled student to a sheetId: group member → group Sheet;
  // else manifest solo entry (id + tab gids); else ONE shared Drive walk of the
  // project (+ best-effort manifest backfill so the next load skips it). A
  // manifest entry missing its gids is treated as incomplete and re-resolved.
  // Students with no Sheet yet always miss the manifest, so the walk must be
  // shared — a walk per student made an unstarted class take minutes.
  const manifest = loadProjectManifest_(project.projectId);
  let projectSheets = null;   // emailLower → fileId, built on the first miss
  const studentSheetId = {};   // email → sheetId|null
  const studentIsGroup = {};   // email → bool
  enrolled.forEach((r) => {
    const emailLower = String(r.Email).toLowerCase();
    if (emailToGroupSheet[emailLower]) {
      studentSheetId[r.Email] = emailToGroupSheet[emailLower];
      studentIsGroup[r.Email] = true;
      return;
    }
    studentIsGroup[r.Email] = false;
    const entry = manifest[emailLower];
    if (manifestEntryComplete_(entry)) {
      studentSheetId[r.Email] = entry.id;
      descById[entry.id] = { id: entry.id, sourcesGid: entry.sgid, highlightsGid: entry.hgid };
      return;
    }
    // Miss / incomplete entry → look it up in the shared walk, backfill the manifest.
    if (!projectSheets) projectSheets = mapSoloSheetsInProject_(project);
    let ss = null;
    if (projectSheets[emailLower]) {
      try { ss = SpreadsheetApp.openById(projectSheets[emailLower]); } catch (e) { ss = null; }
    }
    if (ss) {
      const id = ss.getId();
      recordSoloSheetForSs_(project.projectId, r.Email, ss);
      studentSheetId[r.Email] = id;
      descById[id] = { id, sourcesGid: tabGid_(ss, TABS.SOURCES), highlightsGid: tabGid_(ss, TABS.HIGHLIGHTS) };
    } else {
      studentSheetId[r.Email] = null;   // student never provisioned a Sheet
    }
  });

  // One parallel CSV-export read across every distinct Sheet (solo + group).
  const descriptors = Object.keys(descById).map((id) => descById[id]);
  const batch = batchReadStudentData_(descriptors);
  if (batch.errors.length) {
    console.warn('[OPS] dashboard batch read: ' + batch.errors.length +
      ' request(s) failed: ' + JSON.stringify(batch.errors.slice(0, 5)));
  }
  const readFor = (sheetId) => (sheetId && batch.data[sheetId]) || { sources: [], highlights: [] };
  const readRequested = descriptors.length;   // unique sheets attempted
  // Count sheets with ANY failed tab as failed, so a wholesale outage (every
  // sheet erroring) is detected for the serial fallback.
  const failedSheetIds = {};
  batch.errors.forEach((e) => { if (e.id) failedSheetIds[e.id] = true; });
  const readErrors = Object.keys(failedSheetIds).length;

  const students = enrolled.map((r) => {
    const fetched = readFor(studentSheetId[r.Email]);
    const isGroup = studentIsGroup[r.Email];
    const personalSources    = isGroup ? fetched.sources.filter((s)    => String(s.createdByEmail).toLowerCase()    === String(r.Email).toLowerCase()) : fetched.sources;
    const personalHighlights = isGroup ? fetched.highlights.filter((h) => String(h.createdByEmail).toLowerCase() === String(r.Email).toLowerCase()) : fetched.highlights;
    const agg = aggregateStudent_(personalSources, personalHighlights, bundle, requirements);
    return {
      email: r.Email,
      name:  composeStudentName_(r),
      class: String(r.Class || ''),
      otherClass: !!r.otherClass,
      groupId: isGroup ? (groupSheetToId[studentSheetId[r.Email]] || null) : null,
      categoryMix:    agg.categoryMix,
      sourceCount:    agg.sourceCount,
      highlightCount: agg.highlightCount,
      completion:     agg.completion,
      sourcesProgress: agg.sourcesProgress,
      highlightsProgress: agg.highlightsProgress,
      primarySecondary: agg.primarySecondary,
      evidenceDepth:   agg.evidenceDepth,
      gaps:           agg.gaps,
      lastActivity:   agg.lastActivity,
    };
  });

  const groups = groupsInProject.map((g) => {
    const fetched = readFor(g.sheetId);
    const agg = aggregateStudent_(fetched.sources, fetched.highlights, bundle, requirements);
    return {
      groupId: g.groupId,
      name: g.name,
      className: g.className,
      memberClasses: g.memberClasses,
      memberEmails: g.memberEmails,
      memberCount: g.memberCount,
      categoryMix:    agg.categoryMix,
      sourceCount:    agg.sourceCount,
      highlightCount: agg.highlightCount,
      completion:     agg.completion,
      sourcesProgress: agg.sourcesProgress,
      highlightsProgress: agg.highlightsProgress,
      primarySecondary: agg.primarySecondary,
      evidenceDepth:   agg.evidenceDepth,
      gaps:           agg.gaps,
      lastActivity:   agg.lastActivity,
    };
  });

  // readRequested/readErrors let the caller detect a wholesale failure and fall
  // back to the serial path. (The parity test reads only students/groups.)
  return { students, groups, readRequested, readErrors };
}

/**
 * Sequential-read equivalent of computeDashboardParallel_ — the original
 * implementation, preserved verbatim in behavior. Not on the hot path; it
 * exists so devTestDashboardParityParallelVsSerial can assert the parallel
 * path produces identical aggregates, and as a hand-pull fallback.
 */
function computeDashboardSerial_(project, scopedClasses, bundle) {
  const requirements = parseProjectRequirements_(project);
  const groupsInScope = listGroupsForProject_(project)
    .filter((g) => groupInDashboardScope_(g, scopedClasses));
  const enrolled = dashboardRoster_(project, scopedClasses, groupsInScope);

  const sheetCache = {};  // sheetId → { sources, highlights }
  function readForActor_(email) {
    const ss = getStudentSheetIfExists_(email, project);
    if (!ss) return { sources: [], highlights: [], sheetId: null, isGroup: false };
    const sheetId = ss.getId();
    if (!sheetCache[sheetId]) {
      sheetCache[sheetId] = {
        sources:    readAllAsObjects_(getTab_(ss, TABS.SOURCES),    HEADERS.SOURCES),
        highlights: readAllAsObjects_(getTab_(ss, TABS.HIGHLIGHTS), HEADERS.HIGHLIGHTS),
      };
    }
    const meta = readGroupMeta_(ss);
    const isGroup = !!(meta && String(meta.groupId || '').trim());
    return { sources: sheetCache[sheetId].sources, highlights: sheetCache[sheetId].highlights, sheetId, isGroup, meta };
  }

  const students = enrolled.map((r) => {
    const fetched = readForActor_(r.Email);
    const personalSources    = fetched.isGroup ? fetched.sources.filter((s)    => String(s.createdByEmail).toLowerCase()    === String(r.Email).toLowerCase()) : fetched.sources;
    const personalHighlights = fetched.isGroup ? fetched.highlights.filter((h) => String(h.createdByEmail).toLowerCase() === String(r.Email).toLowerCase()) : fetched.highlights;
    const agg = aggregateStudent_(personalSources, personalHighlights, bundle, requirements);
    return {
      email: r.Email,
      name:  composeStudentName_(r),
      class: String(r.Class || ''),
      otherClass: !!r.otherClass,
      groupId: fetched.isGroup ? fetched.meta.groupId : null,
      categoryMix:    agg.categoryMix,
      sourceCount:    agg.sourceCount,
      highlightCount: agg.highlightCount,
      completion:     agg.completion,
      sourcesProgress: agg.sourcesProgress,
      highlightsProgress: agg.highlightsProgress,
      primarySecondary: agg.primarySecondary,
      evidenceDepth:   agg.evidenceDepth,
      gaps:           agg.gaps,
      lastActivity:   agg.lastActivity,
    };
  });

  const groups = groupsInScope
    .map((g) => {
      const ss = SpreadsheetApp.openById(g.sheetId);
      const sheetId = ss.getId();
      if (!sheetCache[sheetId]) {
        sheetCache[sheetId] = {
          sources:    readAllAsObjects_(getTab_(ss, TABS.SOURCES),    HEADERS.SOURCES),
          highlights: readAllAsObjects_(getTab_(ss, TABS.HIGHLIGHTS), HEADERS.HIGHLIGHTS),
        };
      }
      const agg = aggregateStudent_(sheetCache[sheetId].sources, sheetCache[sheetId].highlights, bundle, requirements);
      return {
        groupId: g.groupId,
        name: g.name,
        className: g.className,
        memberClasses: g.memberClasses,
        memberEmails: g.memberEmails,
        memberCount: g.memberCount,
        categoryMix:    agg.categoryMix,
        sourceCount:    agg.sourceCount,
        highlightCount: agg.highlightCount,
        completion:     agg.completion,
        sourcesProgress: agg.sourcesProgress,
        highlightsProgress: agg.highlightsProgress,
        primarySecondary: agg.primarySecondary,
        evidenceDepth:   agg.evidenceDepth,
        gaps:           agg.gaps,
        lastActivity:   agg.lastActivity,
      };
    });

  return { students, groups };
}

/**
 * Surface for `google.script.run` to enumerate bundles when populating the
 * Create Project wizard. Staff-gated like the rest of the console.
 *
 * NOTE: name deliberately has NO trailing underscore. GAS treats functions
 * whose names end with `_` as private and refuses to expose them via
 * google.script.run — the client call site would silently get `undefined`.
 */
function listBundlesForConsole() {
  assertStaff_(getActorEmail_());
  return { ok: true, bundles: listBundles_(), palette: PRESET_PALETTE };
}

/**
 * Create a reusable category bundle from the Console wizard's "Create new set"
 * sub-form. Staff-gated. Thin wrapper over createBundle_, which enforces exactly
 * 5 non-empty labels + 5 colors drawn from PRESET_PALETTE + a valid style.
 * Returns { ok, bundle }.
 */
function consoleCreateBundle(args) {
  const actorEmail = getActorEmail_();
  assertStaff_(actorEmail);
  if (!args) throw new Error('args required');
  const name = String(args.name || '').trim();
  if (!name || name.length > 60) throw new Error('Set name must be 1–60 characters');
  const labels = Array.isArray(args.labels) ? args.labels.map((l) => String(l == null ? '' : l).trim()) : [];
  const colors = Array.isArray(args.colors) ? args.colors.map((c) => String(c == null ? '' : c).trim()) : [];
  const style = String(args.style || 'mla').trim() || 'mla';
  const bundle = createBundle_({ name, style, labels, colors, createdBy: actorEmail });
  return { ok: true, bundle };
}

/**
 * Update the memberClasses of an existing project. Lets a teacher add
 * students to a project by adding their class to the project's list.
 *
 * Authorization (server-side, defense in depth — UI also gates):
 *  - Staff-only (assertStaff_).
 *  - Teachers: can ONLY add classes they teach AND can ONLY remove classes
 *    they teach. Classes in the project that the teacher doesn't teach are
 *    out of their reach (the other teacher's responsibility).
 *  - Admins: no class restrictions.
 *
 * Accepts the FULL new memberClasses array — server diffs old vs. new to
 * enforce add/remove scoping.
 */
function consoleUpdateProjectClasses(projectId, memberClasses) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  if (!Array.isArray(memberClasses)) throw new Error('memberClasses must be an array');

  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);

  const newClasses = memberClasses.map((c) => String(c).trim()).filter(Boolean);
  if (newClasses.length === 0) throw new Error('At least one class required');
  const oldClasses = projectClassList_(project);

  if (!isAdmin_(staff)) {
    const taught = listClassesTaughtBy_(actorEmail);
    const added = newClasses.filter((c) => oldClasses.indexOf(c) < 0);
    const addedOutside = added.filter((c) => taught.indexOf(c) < 0);
    if (addedOutside.length > 0) {
      throw new Error('You cannot add classes you do not teach: ' + addedOutside.join(', '));
    }
    const removed = oldClasses.filter((c) => newClasses.indexOf(c) < 0);
    const removedOutside = removed.filter((c) => taught.indexOf(c) < 0);
    if (removedOutside.length > 0) {
      throw new Error('You cannot remove classes you do not teach: ' + removedOutside.join(', '));
    }
  }

  const ss = SpreadsheetApp.openById(CONFIG.PROJECTS_SHEET_ID);
  const tab = getTab_(ss, TABS.PROJECTS);
  const rowIdx = findRowByKey_(tab, HEADERS.PROJECTS, 'projectId', projectId);
  if (rowIdx < 0) throw new Error('Unknown projectId ' + projectId);
  const col = HEADERS.PROJECTS.indexOf('memberClasses') + 1;
  tab.getRange(rowIdx, col).setValue(newClasses.join(','));
  invalidateProjectsCache_();

  return { ok: true, projectId, memberClasses: newClasses };
}

/**
 * All distinct Class values from the Roster. Used by the admin Edit-classes
 * modal to populate the full set of options. Teachers' modals scope to their
 * teacherClasses ∪ project's current classes (filtered client-side from the
 * already-known context).
 */
function consoleListAllClasses() {
  assertStaff_(getActorEmail_());
  ensureClassSchema_();
  return { ok: true, classes: listClasses_().map((c) => c.Class).filter(Boolean).sort() };
}

/**
 * Per-student detail for the drill-down. Includes the full aggregate set
 * (with activity-by-day), plus the student's sources with precomputed
 * formattedCitation and highlights[] embedded per source.
 *
 * Class-scope check: teachers can only fetch detail for students in
 * classes they teach. Admins can fetch any student in the project.
 */
function consoleGetStudentDetail(projectId, studentEmail) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId)    throw new Error('projectId required');
  if (!studentEmail) throw new Error('studentEmail required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  const bundle = getBundle_(project.bundleId);

  // Class-scope check (multi-class aware): the student must be enrolled in at
  // least one of the project's classes, and a non-admin teacher must teach at
  // least one of those shared classes.
  const rosterEntry = getStudentRosterEntry_(studentEmail);
  if (!rosterEntry) throw new Error('Student not on roster: ' + studentEmail);
  const projectClasses = projectClassList_(project);
  const sharedClasses = getStudentClasses_(studentEmail).filter((c) => projectClasses.indexOf(c) >= 0);
  if (sharedClasses.length === 0) {
    throw new Error('Student not enrolled in any class of this project');
  }
  // The class shown in the drill-down header = the one this student shares with
  // the project (multi-class aware), not their first class globally.
  const studentClass = sharedClasses[0] || '';
  if (!isAdmin_(staff)) {
    const teacherClasses = listClassesTaughtBy_(actorEmail);
    // Also allowed: a teammate in a cross-period group the teacher can see
    // (an admin-made group spanning two teachers' sections).
    const em = String(studentEmail).toLowerCase();
    if (!sharedClasses.some((c) => teacherClasses.indexOf(c) >= 0) &&
        !listGroupsForProject_(project).some((g) =>
          (g.memberEmails || []).some((m) => String(m).toLowerCase() === em) &&
          teacherCanSeeGroup_(teacherClasses, g))) {
      throw new Error('Not authorized for student ' + studentEmail);
    }
  }

  const studentData = readStudentDataForActor_(studentEmail, projectId);   // one Sheet open
  // Sheets turns a date-looking cell (a highlight of just "June 6, 1944", a
  // scraped date) into a Date on read, and google.script.run hands the client
  // null for any payload holding a Date: the drill-down then said "Could not
  // load student." while the dashboard (CSV export, all strings) was fine.
  const sources = studentData.sources.map(flattenRowDatesForTransfer_);
  const highlights = studentData.highlights.map(flattenRowDatesForTransfer_);

  // Enrich each source: parsed citationFields, formattedCitation, completion flags,
  // and embedded highlights array filtered to that source.
  const enriched = sources.map((s) => {
    const parsed = parseCitationFields_(s);
    // Same field precedence as the bibliography (a cleared field stays
    // cleared) and the same pasted-citation override — via the shared builder.
    const formatted = formatCitation(buildCitationFields_(s), bundle ? bundle.style : 'mla');
    return {
      sourceId: s.sourceId,
      scrapedTitle: s.scrapedTitle,
      rawUrl: s.rawUrl || '',
      citationFieldsParsed: parsed,
      primarySecondary: s.primarySecondary || 'unset',
      annotation: s.annotation || '',
      formattedCitation: formatted,
      completionFlags: {
        citation:       isSourceCited_(s),
        classification: s.primarySecondary && s.primarySecondary !== 'unset',
        annotation:     !!(s.annotation && String(s.annotation).trim().length > 0),
      },
      highlights: highlights
        .filter((h) => h.sourceId === s.sourceId)
        .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '')),
      createdAt: s.createdAt,
    };
  });

  // Sort sources by createdAt desc (newest first) for the viewer.
  enriched.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  const aggregates = aggregateStudentDetail_(sources, highlights, bundle, project.createdAt, parseProjectRequirements_(project));

  return {
    ok: true,
    student: {
      email: studentEmail,
      name: composeStudentName_(rosterEntry),
      class: studentClass,
    },
    aggregates,
    sources: enriched,
    asOf: nowIso_(),
  };
}

// ============================================================
// Groups (Phase 4 sub-project D)
// ============================================================

/**
 * List active groups in a project, scoped to the caller's classes.
 * Teachers see groups in classes they teach; admins see all.
 *
 * Used by:
 *   - The dashboard to build the "Move to ▾" dropdown.
 *   - Manage Groups mode to map (studentEmail) → membership.
 */
function consoleListGroupsForProject(projectId) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  resetGroupSheetCache_();

  let groups = listGroupsForProject_(project);
  if (!isAdmin_(staff)) {
    const taught = listClassesTaughtBy_(actorEmail);
    groups = groups.filter((g) => teacherCanSeeGroup_(taught, g));
  }
  return { ok: true, groups };
}

/**
 * Create a group containing the listed members. `mode` (GROUP_JOIN_MODES)
 * decides what happens to their existing solo work:
 *   'combine' (default) — sources + highlights are copied into the group Sheet
 *                         and the solo Sheets trashed.
 *   'fresh'             — the group starts empty; each solo Sheet is set aside
 *                         in Archived-students/ and comes back if they leave.
 *
 * Order:
 *   1. Validate inputs + preconditions (validateGroupCreate_).
 *   2. Mint groupId; create group Sheet + tabs + Meta + Members.
 *   3. Find every member's solo Sheet (any class folder, either name format)
 *      and, for combine, copy its rows in. Any failure here trashes the new
 *      group Sheet and leaves every solo Sheet untouched.
 *   4. Only then trash (combine) or set aside (fresh) the solo Sheets.
 *   5. Audit one row per member.
 *
 * Returns { ok, groupId, groupSheetId, name, className, mode,
 *           sourcesCopied, highlightsCopied, setAsideCount, errors }.
 */
function consoleGroupCreate(projectId, name, memberEmails, mode) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  resetGroupSheetCache_();

  const v = validateGroupCreate_(project, name, memberEmails);
  const joinMode = normalizeGroupJoinMode_(mode);

  // Teacher scope: a teacher must teach a class of EVERY member (members may
  // come from different periods). Admins may group anyone in the project.
  const taught = isAdmin_(staff) ? null : listClassesTaughtBy_(actorEmail);
  if (taught && !teacherCanGroupMembers_(taught, v.memberClassLists)) {
    throw new Error('You can only group students in sections you teach');
  }
  const homeClass = chooseGroupHomeClass_(v.memberClassLists, taught);

  return withGroupLock_(() => {
    // Stage: mint groupId + create the group Sheet in its home class folder.
    const groupId = uuid_();
    const projectFolder = DriveApp.getFolderById(project.rootFolderId);
    const classFolder = findChildFolder_(projectFolder, homeClass) ||
                        projectFolder.createFolder(homeClass);
    const created = createGroupSheet_(project, classFolder, v.trimmedName, groupId, v.rosters);

    // Phase A — find each member's solo Sheet and (combine) copy its rows in.
    // ATOMIC: if anything fails, trash the new group Sheet and throw with every
    // solo Sheet still live and untouched. Otherwise a failed member would have
    // writes routed to a group Sheet that never received their existing work.
    // The lookup must be name-format-agnostic and class-agnostic: solo Sheets
    // are named "<project> — Research — <email>", so an exact-email filename
    // match finds nothing and silently skipped every member's work.
    let sourcesCopied = 0, highlightsCopied = 0, setAsideCount = 0;
    const found = [];   // [{ email, file, ss }]
    try {
      v.lowered.forEach((email) => {
        const soloFile = findSoloSheetFileInProject_(email, project);
        if (!soloFile) return;   // never highlighted — nothing to bring in or set aside
        const soloSs = SpreadsheetApp.openById(soloFile.getId());
        if (joinMode === GROUP_JOIN_MODES.COMBINE) {
          const copied = copyMemberRowsIntoGroup_(created.spreadsheet, soloSs);
          sourcesCopied    += copied.sourcesCopied;
          highlightsCopied += copied.highlightsCopied;
        }
        found.push({ email, file: soloFile, ss: soloSs });
      });
    } catch (e) {
      // Roll back the group Sheet so future writes don't route here.
      try { DriveApp.getFileById(created.spreadsheet.getId()).setTrashed(true); }
      catch (cleanupErr) { /* best-effort; surface original error below */ }
      resetGroupSheetCache_();
      throw new Error('Failed to create group and migrate members: ' + (e && e.message || e));
    }

    // Phase B — the group now holds everything it should. Trash / set aside
    // the solo Sheets. A failure here is not data loss (the rows are already
    // in the group, and the copy is idempotent), so report it, don't roll back.
    const finalizeErrors = [];
    found.forEach((m) => {
      try {
        if (finalizeJoinedSoloSheet_(project, m.file, m.ss, groupId, m.email, joinMode)) setAsideCount++;
      } catch (e) {
        finalizeErrors.push({ email: m.email, error: 'solo sheet: ' + String(e && e.message || e) });
      }
    });

    // Audit. Non-fatal — the migration succeeded; a missing audit row is a
    // recoverable nuisance, not data loss.
    const auditErrors = [];
    v.lowered.forEach((email) => {
      try {
        appendAuditEvent_({
          projectId,
          action: AUDIT_ACTIONS.GROUP_MERGE,
          actor:  actorEmail,
          detail: 'groupId=' + groupId + ';memberEmail=' + email + ';mode=' + joinMode,
        });
      } catch (e) {
        auditErrors.push({ email, error: 'audit: ' + String(e && e.message || e) });
      }
    });

    // Bust the cache — subsequent reads must see the new routing.
    resetGroupSheetCache_();

    return {
      ok: true,
      groupId,
      groupSheetId: created.spreadsheet.getId(),
      name: v.trimmedName,
      className: homeClass,
      memberClasses: unionMemberClasses_(v.memberClassLists.reduce((m, l, i) => { m[i] = l; return m; }, {}), homeClass),
      mode: joinMode,
      sourcesCopied,
      highlightsCopied,
      setAsideCount,
      errors: finalizeErrors.concat(auditErrors),
    };
  });
}

/**
 * Move a student from one group to another (same project, same class). The
 * student's work follows them: it is pulled out of `from` (reconstructed,
 * orphan-safe) and copied into `to`. If `from` drops to ≤1 member it
 * auto-disbands. Use consoleAddToGroup to add an ungrouped student.
 *
 * Returns { ok, fromGroupId, toGroupId, email, errors }.
 */
function consoleGroupMoveStudent(projectId, email, fromGroupId, toGroupId) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  if (!email)     throw new Error('email required');
  if (!fromGroupId) throw new Error('fromGroupId required');
  if (!toGroupId)   throw new Error('toGroupId required');
  if (fromGroupId === toGroupId) throw new Error('Source and target groups are the same');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  resetGroupSheetCache_();

  const fromGroup = findGroupFileByGroupId_(project, fromGroupId);
  const toGroup   = findGroupFileByGroupId_(project, toGroupId);
  if (!fromGroup) throw new Error('From group not found: ' + fromGroupId);
  if (!toGroup)   throw new Error('To group not found: '   + toGroupId);
  fromGroup.groupId = fromGroupId;
  toGroup.groupId   = toGroupId;

  const target = String(email).toLowerCase();

  // Teacher scope: must see the source group and teach a class of every
  // member of the target group as it will be (groups may span periods).
  assertTeacherSeesGroup_(staff, actorEmail, project, fromGroup);
  assertTeacherCanGroup_(staff, actorEmail, project,
    currentMembers_(toGroup.spreadsheet).map((m) => String(m.email).toLowerCase()).concat([target]));

  if (!currentMembers_(fromGroup.spreadsheet).find((m) => String(m.email).toLowerCase() === target)) {
    throw new Error(email + ' is not a current member of the source group');
  }
  if (currentMembers_(toGroup.spreadsheet).find((m) => String(m.email).toLowerCase() === target)) {
    throw new Error(email + ' is already in the target group');
  }
  if (currentMembers_(toGroup.spreadsheet).length >= 4) {
    throw new Error('Target group already has 4 members');
  }

  const roster = getStudentRosterEntry_(email);
  if (!roster) throw new Error('Not on roster: ' + email);

  return withGroupLock_(() => {
    // Pull the student (and their work) out of `from`, then add them (and
    // that work) to `to`. Removing may auto-disband `from` if it drops to
    // ≤1 member.
    removeMemberFromGroupCore_(project, fromGroup, target, actorEmail);
    addMemberToGroupCore_(project, toGroup, roster, actorEmail);
    appendAuditEvent_({
      projectId,
      action: AUDIT_ACTIONS.GROUP_MOVE,
      actor:  actorEmail,
      detail: 'from=' + fromGroupId + ';to=' + toGroupId + ';email=' + target,
    });
    resetGroupSheetCache_();
    return { ok: true, fromGroupId, toGroupId, email: target, errors: [] };
  });
}

/**
 * Disband a group: every current member's solo Sheet is reconstructed from
 * the group's rows (their createdByEmail rows + referential closure), so
 * their group-period work follows them out. The group Sheet is then moved
 * into Archived-students/ for posterity.
 *
 * Returns { ok, groupId, restoredCount, errors }.
 */
function consoleGroupDisband(projectId, groupId) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  if (!groupId)   throw new Error('groupId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  resetGroupSheetCache_();

  const group = findGroupFileByGroupId_(project, groupId);
  if (!group) throw new Error('Group not found: ' + groupId);
  group.groupId = groupId;

  assertTeacherSeesGroup_(staff, actorEmail, project, group);

  return withGroupLock_(() => {
    const result = disbandGroupCore_(project, group, actorEmail);
    resetGroupSheetCache_();
    return { ok: true, groupId, restoredCount: result.restoredCount, errors: [] };
  });
}

/**
 * Un-merge a single student: reconstruct their solo Sheet from the group
 * (their createdByEmail rows + referential closure) and strip their rows
 * from the group, orphan-safe. If the group would drop to ≤1 member it
 * auto-disbands (a one-person group is just a solo student).
 *
 * Returns { ok, groupId, email, autoDisbanded, errors }.
 */
function consoleGroupRemoveStudent(projectId, groupId, email) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  if (!groupId)   throw new Error('groupId required');
  if (!email)     throw new Error('email required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  resetGroupSheetCache_();

  const group = findGroupFileByGroupId_(project, groupId);
  if (!group) throw new Error('Group not found: ' + groupId);
  group.groupId = groupId;

  const target = String(email).toLowerCase();
  // Teacher scope: must teach the student being removed.
  assertTeacherCanGroup_(staff, actorEmail, project, [target]);

  if (!currentMembers_(group.spreadsheet).find((m) => String(m.email).toLowerCase() === target)) {
    throw new Error(email + ' is not a current member of this group');
  }

  return withGroupLock_(() => {
    const result = removeMemberFromGroupCore_(project, group, target, actorEmail);
    resetGroupSheetCache_();
    return { ok: true, groupId, email: target, autoDisbanded: !!result.autoDisbanded, errors: [] };
  });
}

/**
 * Add an ungrouped, same-class student to an existing active group: their
 * solo work is copied in and the solo Sheet trashed. Use
 * consoleGroupMoveStudent to relocate an already-grouped student.
 *
 * Returns { ok, groupId, email, copiedSources, copiedHighlights, errors }.
 */
function consoleAddToGroup(projectId, groupId, email) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  if (!groupId)   throw new Error('groupId required');
  if (!email)     throw new Error('email required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  resetGroupSheetCache_();

  const group = findGroupFileByGroupId_(project, groupId);
  if (!group) throw new Error('Group not found: ' + groupId);
  group.groupId = groupId;

  const roster = getStudentRosterEntry_(email);
  if (!roster) throw new Error('Not on roster: ' + email);
  const target = String(email).toLowerCase();
  if (!projectClassesForStudent_(target, project).length) {
    throw new Error(email + ' is not in a class enrolled in this project');
  }
  // Teacher scope: must teach a class of every member of the group as it
  // will be, the new student included (groups may span periods).
  assertTeacherCanGroup_(staff, actorEmail, project,
    currentMembers_(group.spreadsheet).map((m) => String(m.email).toLowerCase()).concat([target]));
  if (findGroupSheetForStudent_(target, project)) {
    throw new Error(email + ' is already in a group — move them instead');
  }
  if (currentMembers_(group.spreadsheet).length >= 4) {
    throw new Error('Group already has 4 members');
  }

  return withGroupLock_(() => {
    const result = addMemberToGroupCore_(project, group, roster, actorEmail);
    resetGroupSheetCache_();
    return {
      ok: true, groupId, email: target,
      copiedSources: result.copiedSources, copiedHighlights: result.copiedHighlights,
      errors: [],
    };
  });
}

/**
 * Walk a project and report group/solo drift. Admin-only; no client UI —
 * exposed for manual recovery via the GAS editor.
 *
 * Authoritative membership lives in each group's Members tab, so drift is
 * detected by cross-referencing current members against live solo Sheets —
 * NOT via solo `Meta.groupId` (no longer stamped; merge trashes solos and
 * un-merge reconstructs them with an empty groupId).
 *
 * Returns { ok, issues: [{kind, ...}] }:
 *   - kind 'group_member_solo_sheet_present':
 *       a current group member also has a live solo Sheet at class root
 *       (merge/add should have trashed it) — usually a half-applied add/move.
 *   - kind 'orphan_meta_groupId':
 *       a solo Sheet's Meta.groupId points to a non-existent group (legacy).
 */
function consoleGroupCheckIntegrity(projectId) {
  const actorEmail = getActorEmail_();
  assertAdmin_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);

  const issues = [];
  const groups = listGroupsForProject_(project);
  const groupIds = {};
  const memberToGroup = {};  // lowercased email → groupId (current members of active groups)
  groups.forEach((g) => {
    groupIds[g.groupId] = g;
    (g.memberEmails || []).forEach((m) => { memberToGroup[String(m).toLowerCase()] = g.groupId; });
  });

  // Walk every class folder.
  const projectFolder = DriveApp.getFolderById(project.rootFolderId);
  const classFolders = projectFolder.getFolders();
  while (classFolders.hasNext()) {
    const cf = classFolders.next();
    if (cf.getName() === NAMES.ARCHIVED_FOLDER) continue;

    const files = cf.getFiles();
    while (files.hasNext()) {
      const f = files.next();
      if (f.isTrashed()) continue;  // a trashed solo is gone — not drift
      const name = f.getName();
      if (name.indexOf(NAMES.GROUP_SHEET_PREFIX) === 0) continue;  // group Sheets handled separately
      const soloEmail = soloSheetEmailFromName_(name);   // bare-email OR "<project> — Research — <email>"
      if (!soloEmail) continue;

      // A current group member should have NO live solo Sheet at class root.
      const gid = memberToGroup[soloEmail];
      if (gid) {
        issues.push({
          kind: 'group_member_solo_sheet_present',
          email: soloEmail,
          className: cf.getName(),
          groupId: gid,
        });
      }

      // Legacy back-pointer drift: a solo whose Meta.groupId names a dead group.
      try {
        const meta = readGroupMeta_(SpreadsheetApp.openById(f.getId()));
        const metaGid = meta && String(meta.groupId || '').trim();
        if (metaGid && !groupIds[metaGid]) {
          issues.push({
            kind: 'orphan_meta_groupId',
            email: soloEmail,
            className: cf.getName(),
            groupIdPointer: metaGid,
          });
        }
      } catch (e) { /* not a Sheet, skip */ }
    }
  }

  return { ok: true, issues };
}

/**
 * Group-aggregate drill-down. Same response shape as
 * consoleGetStudentDetail but the inputs are the group's FULL
 * unfiltered Sources + Highlights, and the response carries member
 * attribution on each highlight so the teacher can see who wrote what.
 */
function consoleGetGroupDashboard(projectId, groupId) {
  const actorEmail = getActorEmail_();
  const staff = assertStaff_(actorEmail);
  if (!projectId) throw new Error('projectId required');
  if (!groupId)   throw new Error('groupId required');
  const project = getProject_(projectId);
  if (!project) throw new Error('Unknown project ' + projectId);
  const bundle = getBundle_(project.bundleId);
  resetGroupSheetCache_();

  const located = findGroupFileByGroupId_(project, groupId);
  if (!located) throw new Error('Group not found: ' + groupId);

  assertTeacherSeesGroup_(staff, actorEmail, project, located);

  const ss = located.spreadsheet;
  // Dates flattened for google.script.run, as in consoleGetStudentDetail.
  const sources    = readAllAsObjects_(getTab_(ss, TABS.SOURCES),    HEADERS.SOURCES)
    .map(flattenRowDatesForTransfer_);
  const highlights = readAllAsObjects_(getTab_(ss, TABS.HIGHLIGHTS), HEADERS.HIGHLIGHTS)
    .map(flattenRowDatesForTransfer_);
  const members    = currentMembers_(ss);
  const meta       = readGroupMeta_(ss);

  // Reuse the student-detail enrichment so the viewer renders identically.
  const enriched = sources.map((s) => {
    const parsed = parseCitationFields_(s);
    // Same field precedence as the bibliography (a cleared field stays
    // cleared) and the same pasted-citation override — via the shared builder.
    const formatted = formatCitation(buildCitationFields_(s), bundle ? bundle.style : 'mla');
    return {
      sourceId: s.sourceId,
      scrapedTitle: s.scrapedTitle,
      rawUrl: s.rawUrl || '',
      citationFieldsParsed: parsed,
      primarySecondary: s.primarySecondary || 'unset',
      annotation: s.annotation || '',
      formattedCitation: formatted,
      completionFlags: {
        citation:       isSourceCited_(s),
        classification: s.primarySecondary && s.primarySecondary !== 'unset',
        annotation:     !!(s.annotation && String(s.annotation).trim().length > 0),
      },
      // attributedAuthor: created on the source, useful for the viewer header.
      createdByEmail: s.createdByEmail || '',
      highlights: highlights
        .filter((h) => h.sourceId === s.sourceId)
        .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))
        .map((h) => ({
          highlightId: h.highlightId,
          primaryCategory: h.primaryCategory,
          secondaryCategory: h.secondaryCategory,
          highlightedText: h.highlightedText,
          note: h.note || '',
          createdByEmail: h.createdByEmail || '',
          createdAt: h.createdAt,
        })),
      createdAt: s.createdAt,
    };
  });
  enriched.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  const aggregates = aggregateStudentDetail_(sources, highlights, bundle, project.createdAt, parseProjectRequirements_(project));

  return {
    ok: true,
    group: {
      groupId,
      name: meta ? meta.studentName : '',
      className: located.classFolder.getName(),
      memberEmails: members.map((m) => m.email),
      memberCount: members.length,
    },
    aggregates,
    sources: enriched,
    asOf: nowIso_(),
  };
}
