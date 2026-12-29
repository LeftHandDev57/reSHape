import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mapSketch } from '../../layer/dist/sketch-map.js';
import { checkRules } from '../../layer/dist/rule-check.js';
import { createUpstreamBridge } from '../src/upstream-bridge.mjs';
import { soupSolve } from '../pane/src/host-guards.mjs';
import { sketchCheck, RULE_OK } from '../pane/src/sketch-check.mjs';
import { translateSketchOnly } from '../pane/src/sketch-only.mjs';
import { missedContact, sketchReport } from '../pane/src/sketch-report.mjs';

const { probes } = JSON.parse(readFileSync(new URL(
  '../../../docs/spikes/solidcraft-referee/solidcore-0.40.0-rc.2/evidence/sketch-contact.json', import.meta.url)));

function fixture(kind, x = 0, y = 5) {
  const round = kind === 'arc' ? { k: 'arc', id: 1, c: [0, 0], r: 5, a: [4, 3], b: [-4, 3], sense: 'ccw' }
    : { k: 'circle', id: 1, c: [0, 0], r: 5 };
  const geoms = [round, { k: 'line', id: 2, a: [x, y], b: [12, y] }];
  const rules = [{ k: 'lock', a: 1, aEnd: 'c' }, { k: 'radius', a: 1, value: 5 }];
  if (kind === 'symmetric') {
    geoms.push({ k: 'point', id: 3, p: [-x, y] }, { k: 'line', id: 4, a: [0, -9], b: [0, 9] });
    rules.push({ k: 'lock', a: 4, aEnd: 'a' }, { k: 'lock', a: 4, aEnd: 'b' },
      { k: 'pointOnObject', a: 3, b: 1 }, { k: 'symmetric', a: 2, aEnd: 'a', b: 3, c: 4 });
  } else rules.push({ k: 'distance', a: 2, aEnd: 'a', b: 1, bEnd: 'c', value: 5 });
  rules.push({ k: 'tangent', a: 2, b: 1 });
  return { id: 'sk1', geoms, rules };
}

// The evidence records two distances, not raw points. Reconstruct an equivalent
// horizontal line with its foot at (0, y) and the chosen end at (contactErrMm, y).
// Feed those solved points through the real bridge and mapper, distinct from the
// drawn rows. Only the sketch is accepted here (the probe's open arc cannot pull).
async function inspect(kind, sample) {
  const sk = { ...fixture(kind), kind: 'sketch', plane: 'xy', offset: 0 };
  const soups = {};
  const runSC = async () => ({ ok: true });
  const tr = await translateSketchOnly({ features: [sk] }, { mapSketch, runSC, soups });
  assert.equal(tr.features[0].status, 'noop');
  const name = tr.commands[0].params.name;
  const meta = soups[name];
  const { geoms } = fixture(kind, sample.contactErrMm, 5 + sample.perpMinusR);
  const points = meta.names.flatMap(({ geom, points }) => Object.entries(points).map(([end, id]) => {
    const g = geoms[geom - 1];
    return { id, at: g.k === 'point' ? g.p : g[end] };
  }));
  const bridge = createUpstreamBridge({
    inspect: async () => ({ sketches: [{ name, status: sample.status, dof: sample.dof }] }),
    execute: async () => ({ profiles: [], points, curves: [{ id: 'g1', radius: 5 }], failing: sample.failing }),
  });
  const [snap] = (await bridge.inspect()).sketches;
  return { snap, meta, row: sketchReport(snap, soups[snap.name], 'accepted'), own: soupSolve(sk) };
}

for (const [kind, key] of [['circle', 'A distance-pinned contact'], ['symmetric', 'B Symmetric-tied contact'], ['arc', 'D distance-pinned contact, ARC']]) {
  test(`${kind}: all eight probe offsets reach Sketch check despite tiny rule residuals`, async () => {
    assert.equal(probes[key].length, 8);
    for (const sample of probes[key]) {
      const { row, own } = await inspect(kind, sample);
      assert.equal(row.status, 'solved');
      assert.equal(row.dof, sample.dof);
      assert.deepEqual(row.failing, []);
      assert.ok(sample.solverMaxResidual <= 1e-9 && row.worstRes < 2e-9);
      assert.ok(Math.abs(row.contact.gapMm - sample.contactErrMm) < 1e-15);
      const check = sketchCheck({ id: row.id, accepted: [row], own });
      assert.equal(check.state, own.dof === row.dof ? 'free' : 'unconfirmed');
      assert.match(check.text, /start of line 2/);
      assert.ok(check.text.includes(`${Number(sample.contactErrMm.toPrecision(3))} mm`));
      assert.match(check.text, kind === 'arc' ? /arc 1/ : /circle 1/);
      assert.match(check.text, kind === 'symmetric' ? /symmetry/ : /distance/);
    }
  });
}

test('the local independent solver reproduces the blind spot from the distance and symmetry probe starts', () => {
  const circle = fixture('circle');
  circle.geoms[1].b = [12, 5.5];
  const symmetric = fixture('symmetric', -3.10805, 3.916635); // probe B at 0.9 radians
  symmetric.geoms[1].b = [4.89195, 9.916635];
  for (const sk of [circle, symmetric]) {
    const own = soupSolve(sk);
    assert.equal(own.converged, true);
    assert.ok(checkRules(own.solved, sk.rules, sk.geoms).every((r) => r.residual < 1e-9));
    assert.ok(missedContact(own.solved, sk.rules, sk.geoms).gapMm > RULE_OK);
  }
});

test('exact starts are judged on the solved end, and refusal and redundancy diagnoses keep priority', async () => {
  const sym = await inspect('symmetric', probes['B0 exact-tangent start']);
  assert.equal(sym.row.contact, null);
  assert.equal(sketchCheck({ id: 'sk1', accepted: [sym.row], own: { dof: sym.row.dof } }).state, 'free');
  const { snap, meta, row } = await inspect('arc', probes['D0 exact-tangent start, ARC']);
  assert.ok(row.contact.gapMm > RULE_OK);
  assert.equal(sketchReport(snap, meta, 'at refusal (sketch.dimension)').contact, null);
  const run = { id: 'sk1', accepted: [row] };
  assert.equal(sketchCheck({ ...run, refused: { kind: 'repeat', rule: meta.rules[2] } }).state, 'repeat');
  assert.equal(sketchCheck({ ...run, feature: { status: 'refused' } }).state, 'not-built');
});

test('the check reads every accepted copy and never changes the reported degrees of freedom', async () => {
  const { snap, meta } = await inspect('circle', probes['A distance-pinned contact'][0]);
  const bad = sketchReport(snap, meta, 'accepted');
  const exact = structuredClone(snap);
  exact.sketch.points.find((p) => p.id === 'g2.start').pos = [0, 5];
  exact.sketch.points.find((p) => p.id === 'g2.end').pos = [12, 5];
  const good = sketchReport(exact, meta, 'accepted');
  const run = { id: 'sk1', own: { dof: snap.dof } };
  assert.equal(sketchCheck({ ...run, accepted: [good] }).state, 'free');
  const check = sketchCheck({ ...run, accepted: [good, bad] });
  assert.equal(check.state, 'free');
  assert.match(check.text, /0\.000126 mm.*in 2 ways.*Add rules or dimensions/);
  const zero = sketchCheck({ ...run, own: { dof: 0 }, accepted: [{ ...bad, dof: 0 }] });
  assert.equal(zero.state, 'unconfirmed');
  assert.match(zero.text, /0\.000126 mm.*zero free movements/);
  assert.deepEqual([good.dof, bad.dof], [2, 2]);
  assert.equal(good.ownDof, bad.ownDof);
});

test('a tiny intentional mirror offset permits a much larger tangent slip with every rule satisfied', () => {
  const d = 5e-10;
  const x = Math.sqrt(4 * d * (5 - d));
  const sk = fixture('symmetric', x);
  sk.geoms[2].p = [x, 2 * d - 5];
  sk.geoms[3] = { k: 'line', id: 4, a: [-9, d], b: [9, d], construction: true };
  assert.equal(mapSketch(sk).ok, true);
  assert.ok(checkRules(sk.geoms, sk.rules, sk.geoms).every((r) => r.residual < 1e-14));
  assert.equal(missedContact(sk.geoms, sk.rules), null);
  const solved = structuredClone(sk.geoms);
  solved[3].a[1] = solved[3].b[1] = 0;
  assert.equal(missedContact(solved, sk.rules, sk.geoms), null, 'solver rounding must not create a contact tie');
  assert.ok(missedContact(sk.geoms, sk.rules, solved).gapMm > RULE_OK, 'solver drift must not remove a fixed tie');

  // The mirror can also be dimensioned from a reference point instead of locked.
  // Its solved coordinates alone cannot distinguish this from a central mirror.
  const ref = { k: 'point', id: 5, p: [0, -1] };
  sk.geoms.push(ref);
  solved.push(ref);
  sk.rules.splice(2, 2, { k: 'lock', a: 5, aEnd: 'a' }, { k: 'horizontal', a: 4 },
    { k: 'distanceY', a: 5, aEnd: 'a', b: 4, bEnd: 'a', value: 1 + d });
  assert.equal(mapSketch(sk).ok, true);
  assert.equal(missedContact(solved, sk.rules, sk.geoms), null);
});

test('a centre-on-axis constraint establishes the mirror tie even without locks', () => {
  const sk = fixture('symmetric', 0.0001);
  sk.rules = sk.rules.filter((r) => r.k !== 'lock');
  assert.equal(missedContact(sk.geoms, sk.rules), null);
  sk.rules.push({ k: 'pointOnObject', a: 1, aEnd: 'c', b: 4 });
  assert.equal(mapSketch(sk).ok, true);
  assert.equal(missedContact(sk.geoms, sk.rules).pin, 'symmetric');
});

test('absolute mm threshold, a reversed distance and tangent, and a rotated line pinned at its second end', () => {
  const { rules } = fixture('circle');
  rules[1] = { k: 'diameter', a: 1, value: 10 };
  rules[2] = { k: 'distance', a: 1, aEnd: 'c', b: 2, bEnd: 'b', value: 5 };
  rules[3] = { k: 'tangent', a: 1, b: 2 };
  for (const scale of [0.01, 1, 10000]) {
    rules[1].value = 10 * scale;
    rules[2].value = 5 * scale;
    const at = (d) => [100 + (3 * scale + 0.8 * d), -20 + (4 * scale - 0.6 * d)];
    const geoms = [{ k: 'circle', id: 1, c: [100, -20], r: 5 * scale },
      { k: 'line', id: 2, a: at(12 * scale), b: at(-0.00008) }];
    const hit = missedContact(geoms, rules);
    assert.equal(hit.end, 'b');
    assert.ok(Math.abs(hit.gapMm - 0.00008) < 1e-10);
    geoms[1].b = at(0);
    assert.equal(missedContact(geoms, rules), null);
  }
  for (const gap of [0, RULE_OK / 2, RULE_OK, RULE_OK * 1.01]) {
    const sk = fixture('circle', gap);
    assert.equal(!!missedContact(sk.geoms, sk.rules), gap > RULE_OK);
  }
});

test('no inferred endpoint contact from proximity, free tangency, a different distance or a reference rule', () => {
  const { geoms, rules } = fixture('circle', 0.0001);
  for (const patch of [{ active: false }, { driving: false }]) {
    for (const i of [1, 2, 3]) {
      const changed = structuredClone(rules);
      Object.assign(changed[i], patch);
      assert.equal(missedContact(geoms, changed), null);
    }
  }
  assert.equal(missedContact(geoms, rules.slice(0, -1)), null);
  assert.equal(missedContact(geoms, rules.slice(-1)), null);
  rules[2].value = Math.hypot(5, 0.0001); // intentional offset, radial difference much less than RULE_OK
  assert.equal(missedContact(geoms, rules), null);
});

test('symmetry must tie the same point to the same round across a mirror through its centre', () => {
  const { geoms, rules } = fixture('symmetric', 0.0001);
  rules[5] = { k: 'symmetric', a: 3, b: 2, bEnd: 'a', c: -3 };
  assert.equal(missedContact(geoms, rules).pin, 'symmetric');
  for (const patch of [{ b: 4 }, { a: 4 }, { driving: false }, { active: false }]) {
    const changed = structuredClone(rules);
    Object.assign(changed[4], patch);
    assert.equal(missedContact(geoms, changed), null);
  }
  rules[5].c = 4;
  geoms[3].a[0] = geoms[3].b[0] = 0.00005;
  assert.equal(missedContact(geoms, rules), null);
});
