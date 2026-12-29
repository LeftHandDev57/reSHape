// The pane's profile picker and sketch report read the same solved points from sketch.inspect.
import { checkRules } from '../../../layer/dist/index.js';
import { soupSolve } from './host-guards.mjs';
import { RULE_OK } from './sketch-check.mjs';

/** solidcraft's solved sketch -> our geom rows, through the mapper's name table (copy of run-phase2 truckGeoms). */
export function solvedGeoms(snap, names, geoms) {
  const P = new Map(snap.sketch.points.map((p) => [p.id, p.pos]));
  const C = new Map(snap.sketch.curves.map((c) => [c.id, c]));
  return geoms.map((g) => {
    const n = names.find((x) => x.geom === g.id);
    if (g.k === 'point') return { ...g, p: P.get(n.points.a) };
    if (g.k === 'line') return { ...g, a: P.get(n.points.a), b: P.get(n.points.b) };
    const c = P.get(n.points.c);
    if (g.k === 'circle') { const cu = C.get(n.curve); return { ...g, c, r: cu?.r ?? cu?.radius ?? null }; }
    const a = P.get(n.points.a), b = P.get(n.points.b);
    return { ...g, c, a, b, r: Math.hypot(a[0] - c[0], a[1] - c[1]) };
  });
}

// Infer contact only for a mirror through the centre. An offset d can give a
// perfectly valid slip of sqrt(4*d*(R-d)), even for d below the point tolerance.
// Require a centre-on-axis rule or fixed geometry. A dimensioned offset can
// round to zero in the solved points. The slip itself always uses solved points.
function mirrorsRound(rule, round, onObject, fixed) {
  if (rule.cEnd !== undefined) return rule.c === round.id && rule.cEnd === 'c';
  if (onObject.has(`${round.id}.c@${rule.c}`)) return true;
  const centre = fixed.get(`${round.id}.c`);
  if (!centre) return false;
  const [x, y] = centre;
  if (rule.c === -2) return y === 0;
  if (rule.c === -3) return x === 0;
  const a = fixed.get(`${rule.c}.a`), b = fixed.get(`${rule.c}.b`);
  if (!a || !b) return false;
  const [ax, ay] = a, [bx, by] = b;
  return (ax !== bx || ay !== by) && (bx - ax) * (y - ay) === (by - ay) * (x - ax);
}

// A tangent by itself says nothing about either end. Look for the two ties in the
// sketch-contact probe, in either order. Compare the requested dimensions, since
// even a slightly longer distance intentionally puts the end past the contact.
export function missedContact(geoms, rules, start = geoms) {
  const live = rules.filter((r) => r.active !== false && r.driving !== false);
  const tangents = live.filter((r) => r.k === 'tangent' && r.aEnd === undefined && r.bEnd === undefined);
  if (!tangents.length) return null;
  const byId = new Map(geoms.map((g) => [g.id, g]));
  const drawn = new Map(start.map((g) => [g.id, g]));
  const radii = new Map(), onObject = new Set(), fixed = new Map();
  const pointKey = (id, end, curve) => `${id}.${end ?? (byId.get(id)?.k === 'circle' ? 'c' : 'a')}@${curve}`;
  for (const r of live) {
    if (r.k === 'radius') radii.set(r.a, r.value);
    if (r.k === 'diameter') radii.set(r.a, r.value / 2);
    if (r.k === 'pointOnObject') onObject.add(pointKey(r.a, r.aEnd, r.b));
    if (r.k === 'lock') {
      const g = drawn.get(r.a);
      const end = r.aEnd ?? (g?.k === 'line' ? 'a' : 'c');
      fixed.set(`${r.a}.${end}`, g?.[end]);
    }
  }
  const pins = live.filter((r) => r.k === 'distance' || r.k === 'symmetric');
  let worst = null;
  for (const t of tangents) {
    const a = byId.get(t.a), b = byId.get(t.b);
    const [line, round] = a?.k === 'line' ? [a, b] : [b, a];
    if (line?.k !== 'line' || !(round?.k === 'circle' || round?.k === 'arc')) continue;
    const dx = line.b[0] - line.a[0], dy = line.b[1] - line.a[1];
    const length = Math.hypot(dx, dy);
    if (!(length > 0)) continue;
    for (const r of pins) {
      if (r.a !== line.id && r.b !== line.id) continue;
      const [end, other, otherEnd] = r.a === line.id
        ? [r.aEnd ?? 'a', r.b, r.bEnd] : [r.bEnd ?? 'a', r.a, r.aEnd];
      if (r.k === 'distance') {
        if (other !== round.id || otherEnd !== 'c' || r.value !== radii.get(round.id)) continue;
      } else if (!onObject.has(pointKey(other, otherEnd, round.id)) || !mirrorsRound(r, round, onObject, fixed)) continue;

      // Distance along the solved line to the perpendicular foot of the centre.
      // A slip of s mm on a tangent changes the end's distance to the centre by
      // just sqrt(R² + s²) - R, about s²/(2R). The line itself can still be tangent.
      const p = line[end];
      const gapMm = Math.abs((round.c[0] - p[0]) * (dx / length) + (round.c[1] - p[1]) * (dy / length));
      if (Number.isFinite(gapMm) && gapMm > (worst?.gapMm ?? RULE_OK)) {
        worst = { line: line.id, end, curve: round.id, kind: round.k, pin: r.k, gapMm };
      }
    }
  }
  return worst;
}

export function sketchReport(snap, meta, label) {
  const rp = snap.report ?? snap; // the spike's patched bridge reported under .report; upstream's bridge reports dof/status/failing on the sketch itself
  const own = soupSolve(meta); // the independent count of free ways (no kernel)
  let rule = '-'; let worstRes = null; let contact = null;
  if (snap.sketch?.points) {
    try {
      const out = solvedGeoms(snap, meta.names, meta.geoms);
      const rs = checkRules(out, meta.rules, meta.geoms).filter((x) => x.residual !== null);
      const worst = rs.reduce((m, x) => (x.residual > m.residual ? x : m), { residual: 0 });
      worstRes = rs.length ? worst.residual : null;
      rule = rs.length ? `worst residual ${worst.residual.toExponential(2)} (${worst.kind ?? 'none'}${worst.unit ? ' ' + worst.unit : ''}) over ${rs.length} rules` : 'no checkable rules';
      if (label === 'accepted' && rp.status === 'solved') {
        contact = missedContact(out, meta.rules, meta.geoms);
        if (contact) rule += `, tangent point missed by ${contact.gapMm.toExponential(2)} mm`;
      }
    } catch (e) { rule = 'checker error: ' + e.message; }
  }
  return {
    id: meta.sketchId, label, status: rp.status, dof: rp.dof, failing: rp.failing, redundant: rp.redundant, folded: rp.folded,
    resid: rp.max_residual, worstRes, contact, profiles: snap.profiles ?? snap.profile_list?.length, rule, notes: meta.notes ?? [],
    ownDof: own && !own.unsupported ? own.dof : null, ownNote: own?.unsupported ?? null,
  };
}
