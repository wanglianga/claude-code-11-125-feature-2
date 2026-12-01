import { describe, expect, it } from 'vitest';
import { EPS, Mesh, Vec3, dot, facePoints, len, newellNormal, norm } from '../src/mesh/types';
import { buildEdgeMap, edgeKey, validateMesh } from '../src/mesh/validate';
import { CutPlane, cutMesh, earCutWeak, makePlaneFrame } from '../src/mesh/cut';
import { makeBox, makeHollowTube, makeTwoShells } from '../src/mesh/templates';
import { exportOBJ, importOBJ } from '../src/mesh/obj';

/** 切面上的顶点 id（n·p-d ≈ 0）。 */
function planeVertices(m: Mesh, n: Vec3, d: number): number[] {
  const out: number[] = [];
  for (const [vid, v] of m.vertices) if (Math.abs(dot(v.p, n) - d) <= EPS) out.push(vid);
  return out;
}

/** 由「封口面与非封口面共用的边」追踪截面闭环数量。 */
function sectionLoops(m: Mesh, capIds: number[]): { loops: number[][]; edges: [number, number][] } {
  const capSet = new Set(capIds);
  const edges = buildEdgeMap(m);
  const adj = new Map<number, number[]>();
  const sectionEdges: [number, number][] = [];
  for (const e of edges.values()) {
    const caps = e.uses.filter((u) => capSet.has(u.faceId)).length;
    if (caps === 1 && e.uses.length === 2) {
      sectionEdges.push([e.a, e.b]);
      const aa = adj.get(e.a) ?? []; aa.push(e.b); adj.set(e.a, aa);
      const bb = adj.get(e.b) ?? []; bb.push(e.a); adj.set(e.b, bb);
    }
  }
  const seen = new Set<number>();
  const loops: number[][] = [];
  for (const [start] of adj) {
    if (seen.has(start)) continue;
    const loop = [start];
    seen.add(start);
    let prev = -1, cur = start;
    for (;;) {
      const nxt = (adj.get(cur) ?? []).find((v) => v !== prev);
      if (nxt === undefined || nxt === start) break;
      loop.push(nxt); seen.add(nxt);
      prev = cur; cur = nxt;
    }
    loops.push(loop);
  }
  return { loops, edges: sectionEdges };
}

/** 2D 射线法（与内核同口径，测试内独立实现，避免白盒）。 */
function inside2(p: [number, number], poly: [number, number][]): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

function project(m: Mesh, frame: NonNullable<ReturnType<typeof makePlaneFrame>>, vid: number): [number, number] {
  const p = m.vertices.get(vid)!.p;
  const q: Vec3 = [p[0] - frame.origin[0], p[1] - frame.origin[1], p[2] - frame.origin[2]];
  return [dot(q, frame.e1), dot(q, frame.e2)];
}

function signedArea(poly: [number, number][]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

const OBLIQUE: CutPlane = { n: norm([0.15, 1, 0.1]), d: 0 };

describe('空心方管斜切：通孔保留、交线顶点共用、边恰两面且朝向一致', () => {
  it('模板本身是 16 顶点 16 面的闭合可定向流形（无边界边）', () => {
    const m = makeHollowTube();
    expect(m.vertices.size).toBe(16);
    expect(m.faces.size).toBe(16);
    expect(validateMesh(m)).toEqual([]);
    const stats = buildEdgeMap(m);
    for (const e of stats.values()) expect(e.uses.length).toBe(2);
  });

  it('轴对齐剖切：截面 8 个交点、外环+孔环两闭环，封口 8 片且中心孔仍空', () => {
    const m = makeHollowTube();
    const plane: CutPlane = { n: [0, 1, 0], d: 0.2 };
    const r = cutMesh(m, plane);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
    // 闭合流形：封口后没有任何边界边，每条边恰邻两面
    const em = buildEdgeMap(r.mesh);
    for (const e of em.values()) {
      expect(e.uses.length).toBe(2);
      expect(e.uses[0].from === e.uses[1].from).toBe(false); // 方向相反
    }
    const capIds = r.newSelection.faces;
    const { loops, edges } = sectionLoops(r.mesh, capIds);
    expect(loops.length).toBe(2); // 外环 + 孔环
    expect(edges.length).toBe(8);
    // 8 条原竖边各产生 1 个交点，共 8 个切面顶点（邻面共享，无重复近似点）
    const pv = planeVertices(r.mesh, plane.n, plane.d);
    expect(pv.length).toBe(8);
    // V=8、单区域带 1 孔：平面三角片数 T = V + 2h - 2 = 8
    expect(capIds.length).toBe(8);
    // 孔仍空：所有封口三角片质心都落在孔环之外
    const frame = makePlaneFrame(plane)!;
    const loop2 = loops.map((lp) => lp.map((vid) => project(r.mesh, frame, vid)));
    const hole = loop2.reduce((a, b) => (Math.abs(signedArea(a)) < Math.abs(signedArea(b)) ? a : b)); // 面积较小者为孔环
    for (const fid of capIds) {
      const pts = facePoints(r.mesh, r.mesh.faces.get(fid)!).map((p) => {
        const q: Vec3 = [p[0] - frame.origin[0], p[1] - frame.origin[1], p[2] - frame.origin[2]];
        return [dot(q, frame.e1), dot(q, frame.e2)] as [number, number];
      });
      const cent: [number, number] = [pts.reduce((s, p) => s + p[0], 0) / 3, pts.reduce((s, p) => s + p[1], 0) / 3];
      expect(inside2(cent, hole)).toBe(false);
    }
    // 封口法线指向删除侧（-n）
    for (const fid of capIds) {
      const nn = norm(newellNormal(facePoints(r.mesh, r.mesh.faces.get(fid)!)));
      expect(dot(nn, plane.n)).toBeLessThan(0);
    }
    // 保留侧：所有留下的顶点满足 n·p >= d
    for (const v of r.mesh.vertices.values()) expect(dot(v.p, plane.n)).toBeGreaterThanOrEqual(plane.d - EPS);
  });

  it('斜切：交线顶点在切面环与两侧面环间共享同一身份，且不同交点间距 > EPS', () => {
    const m = makeHollowTube();
    const r = cutMesh(m, OBLIQUE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
    const capSet = new Set(r.newSelection.faces);
    const pv = planeVertices(r.mesh, OBLIQUE.n, OBLIQUE.d);
    // 每个切面顶点同时被「一个封口面」和「至少一个非封口面」引用 → 身份共享
    const faceOfV = new Map<number, number[]>();
    for (const f of r.mesh.faces.values()) for (const vid of f.loop) {
      const arr = faceOfV.get(vid) ?? []; arr.push(f.id); faceOfV.set(vid, arr);
    }
    for (const vid of pv) {
      const fs = faceOfV.get(vid)!;
      expect(fs.some((f) => capSet.has(f))).toBe(true);
      expect(fs.some((f) => !capSet.has(f))).toBe(true);
    }
    // 不同交点不得近似重合（无邻面各造一个点）
    for (let i = 0; i < pv.length; i++) for (let j = i + 1; j < pv.length; j++) {
      const a = r.mesh.vertices.get(pv[i])!.p, b = r.mesh.vertices.get(pv[j])!.p;
      expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toBeGreaterThan(EPS);
    }
    const { loops } = sectionLoops(r.mesh, r.newSelection.faces);
    expect(loops.length).toBe(2); // 斜切仍是外环 + 孔环
  });

  it('斜切结果导出 OBJ 再导入：顶点/面/边邻接一致，孔仍然贯通', () => {
    const m = makeHollowTube();
    const r = cutMesh(m, OBLIQUE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const back = importOBJ(exportOBJ(r.mesh, 'cut-tube'));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.mesh.vertices.size).toBe(r.mesh.vertices.size);
    expect(back.mesh.faces.size).toBe(r.mesh.faces.size);
    expect(validateMesh(back.mesh)).toEqual([]);
    const stat = (mm: Mesh) => {
      const es = buildEdgeMap(mm); let b = 0;
      for (const e of es.values()) if (e.uses.length === 1) b++;
      return { e: es.size, b };
    };
    expect(stat(back.mesh)).toEqual(stat(r.mesh));
    expect(stat(back.mesh).b).toBe(0); // 仍闭合，通孔未被封死
  });
});

describe('两个不相连闭合壳斜切：多个外环、各自封口', () => {
  it('双壳斜切得到 2 个外环与 2 片封口区域，两壳顶点互不混用', () => {
    const m = makeTwoShells();
    expect(validateMesh(m)).toEqual([]);
    const r = cutMesh(m, OBLIQUE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
    const capIds = r.newSelection.faces;
    const { loops } = sectionLoops(r.mesh, capIds);
    expect(loops.length).toBe(2); // 两个外环，没有孔环
    // 每壳 4 交点共 8 个；两区域三角片 = 8 - 2*2 = 4
    expect(planeVertices(r.mesh, OBLIQUE.n, OBLIQUE.d).length).toBe(8);
    expect(capIds.length).toBe(4);
    // 两个闭环的顶点集合互不相交（壳之间不共享身份）
    const s0 = new Set(loops[0]), s1 = new Set(loops[1]);
    for (const v of s0) expect(s1.has(v)).toBe(false);
    // 仍为闭合流形
    for (const e of buildEdgeMap(r.mesh).values()) expect(e.uses.length).toBe(2);
  });

  it('只切到一个壳：另一壳整体保留，被切壳有 1 外环 1 封口区域', () => {
    const m = makeTwoShells();
    // 两盒中心 x=±0.9（size .8, gap 1 → off=.9），平面 x=0 同时切两者；
    // 偏移到 x=0.5 只切右盒（右盒跨度 [0.5,1.3]，左盒 [-1.3,-0.5]）
    const plane: CutPlane = { n: [1, 0, 0], d: 0.5 + 1e-4 };
    const r = cutMesh(m, plane);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { loops } = sectionLoops(r.mesh, r.newSelection.faces);
    expect(loops.length).toBe(1);
  });
});

describe('退化相交一律拒绝并指出对象，原网格保持不变', () => {
  it('切面经过已有顶点：拒绝并定位顶点，不偷偷平移', () => {
    const m = makeBox();
    const v = m.vertices.get(1)!; // (-0.5,-0.5,-0.5)
    const plane: CutPlane = { n: [1, 0, 0], d: v.p[0] };
    const beforeV = m.vertices.size, beforeF = m.faces.size;
    const r = cutMesh(m, plane);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const hit = r.issues.find((i) => i.code === 'CUT_DEGENERATE' && i.vertexId === 1);
    expect(hit).toBeDefined();
    expect(hit!.message).toContain('顶点 1');
    expect(m.vertices.size).toBe(beforeV);
    expect(m.faces.size).toBe(beforeF);
  });

  it('切面沿一条原边：拒绝并定位边', () => {
    const m = makeBox();
    // 方盒边 x=±0.5,z=±0.5 沿 y；取 x=-0.5 且 z=-0.5 的棱 → 平面 z=-0.5 贴合该棱
    const plane: CutPlane = { n: [0, 0, 1], d: -0.5 };
    const r = cutMesh(m, plane);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const edgeIssue = r.issues.find((i) => i.code === 'CUT_DEGENERATE' && i.edge !== undefined);
    expect(edgeIssue).toBeDefined();
    expect(edgeIssue!.message).toContain('原边');
  });

  it('切面与整面共面：拒绝并定位面', () => {
    const m = makeBox();
    const plane: CutPlane = { n: [0, 1, 0], d: 0.5 }; // 顶面 y=+0.5
    const r = cutMesh(m, plane);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const faceIssue = r.issues.find((i) => i.code === 'CUT_DEGENERATE' && i.faceId !== undefined);
    expect(faceIssue).toBeDefined();
    expect(faceIssue!.message).toContain('共面');
    expect(m.faces.size).toBe(6); // 原网格保留
  });

  it('平面完全在删除侧 / 零法向 / 非有限数：拒绝', () => {
    const m = makeBox();
    expect(cutMesh(m, { n: [0, 1, 0], d: 5 }).ok).toBe(false);
    expect(cutMesh(m, { n: [0, 0, 0], d: 0 }).ok).toBe(false);
    expect(cutMesh(m, { n: [1, 0, 0], d: NaN }).ok).toBe(false);
  });

  it('平面不切割（全在保留侧）：整体保留且几何不增不减', () => {
    const m = makeBox();
    const r = cutMesh(m, { n: [0, 1, 0], d: -5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mesh.vertices.size).toBe(m.vertices.size);
    expect(r.mesh.faces.size).toBe(m.faces.size);
    expect(r.newSelection.faces).toEqual([]); // 没有封口面
  });
});

describe('剖切的事务性与三角化过程核对', () => {
  it('纯函数：剖切不修改入参网格', () => {
    const m = makeHollowTube();
    const snap = [...m.vertices.values()].map((v) => [...v.p]);
    const r = cutMesh(m, OBLIQUE);
    expect(r.ok).toBe(true);
    [...m.vertices.values()].forEach((v, i) => expect(v.p).toEqual(snap[i] as Vec3));
  });

  it('封口三角片不重叠且恰好铺满实体截面：面积守恒、每条截面边只被 1 个三角片引用', () => {
    const m = makeHollowTube();
    const r = cutMesh(m, OBLIQUE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const capSet = new Set(r.newSelection.faces);
    // 截面边（封口面 ∩ 非封口面）各自只被 1 个封口三角片使用
    const capEdgeUses = new Map<string, number>();
    for (const f of r.mesh.faces.values()) {
      if (!capSet.has(f.id)) continue;
      for (let i = 0; i < f.loop.length; i++) {
        const k = edgeKey(f.loop[i], f.loop[(i + 1) % f.loop.length]);
        capEdgeUses.set(k, (capEdgeUses.get(k) ?? 0) + 1);
      }
    }
    const { edges } = sectionLoops(r.mesh, r.newSelection.faces);
    for (const [a, b] of edges) expect(capEdgeUses.get(edgeKey(a, b))).toBe(1);
    // 三角片内部边恰被 2 个封口片共用（无重叠、无裂缝）
    for (const [k, cnt] of capEdgeUses) {
      const isSection = edges.some(([a, b]) => edgeKey(a, b) === k);
      expect(cnt).toBe(isSection ? 1 : 2);
    }
  });

  it('可连续剖切：切后模型再次斜切仍合法，孔在剩余段内继续贯通', () => {
    let m = makeHollowTube();
    const r1 = cutMesh(m, { n: [0, 1, 0], d: -0.3 });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    m = r1.mesh;
    const r2 = cutMesh(m, { n: norm([0, 1, 0.2]), d: 0.2 });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(validateMesh(r2.mesh)).toEqual([]);
    const { loops } = sectionLoops(r2.mesh, r2.newSelection.faces);
    expect(loops.length).toBe(2);
  });

  it('三角化过程对比：孔桥耳切只铺实体区，朴素单环耳切会把中心孔填死', () => {
    const m = makeHollowTube();
    const plane: CutPlane = { n: [0, 1, 0], d: 0.2 };
    const r = cutMesh(m, plane);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const frame = makePlaneFrame(plane)!;
    const { loops } = sectionLoops(r.mesh, r.newSelection.faces);
    // 投影到切面二维坐标，外环取面积较大者
    const pts2: [number, number][] = [];
    const idx = new Map<number, number>();
    const localLoops = loops.map((lp) => lp.map((vid) => {
      let i = idx.get(vid);
      if (i === undefined) { i = pts2.length; idx.set(vid, i); pts2.push(project(r.mesh, frame, vid)); }
      return i;
    }));
    const areas = localLoops.map((lp) => Math.abs(signedArea(lp.map((i) => pts2[i]))));
    const outer = localLoops[areas[0] >= areas[1] ? 0 : 1];
    const outerArea = Math.max(...areas);
    const holeArea = Math.min(...areas);

    // 朴素做法：无视孔环，只对单外环耳切（等价于视口对单面环的显示三角化）
    const naive = earCutWeak(pts2, outer);
    const naiveArea = naive.reduce((s, t) => s + Math.abs(signedArea([pts2[t.a], pts2[t.b], pts2[t.c]])), 0);

    // 内核做法：孔桥耳切后的封口三角片（3D 面积，正交基下与 2D 面积相等）
    const kernelArea = r.newSelection.faces.reduce((s, fid) => s + len(newellNormal(facePoints(r.mesh, r.mesh.faces.get(fid)!))) / 2, 0);

    expect(naiveArea).toBeCloseTo(outerArea, 9);              // 朴素：连孔一起铺满
    expect(kernelArea).toBeCloseTo(outerArea - holeArea, 9); // 内核：孔留空
    expect(naiveArea - kernelArea).toBeCloseTo(holeArea, 9); // 差值正好是被保留的通孔
  });
});
