/**
 * 平面剖切：输入单位法向 n 与常数 d，保留 n·p >= d 的一侧并封住切口。
 *
 * 身份与容差（沿用父任务 EPS = 1e-6，不做近似合并）：
 *  - 顶点按 n·p-d 分正/反/在平面上三态；一条原边被平面穿过时只创建一个交点
 *    （按无向边缓存），相邻面切割与封口共用同一交点 id，不会各造一个近似点；
 *  - 平面经过任何已有顶点、沿任何原边或与整面共面时，明确拒绝并指出相交对象，
 *    不偷偷平移平面，调用方保留原网格；
 *  - 原多边面的三角化只作计算表示：切出的保留部分仍以多边形面环写回，
 *    交线顶点在面环与封口三角片之间共享身份。
 *
 * 封口：在切面二维正交基中收集交线闭环，按包含层级与奇偶性确定实体区域
 * （内层孔不填），再用「孔桥 + 耳切」做带约束边的平面三角剖分——每个孔环以
 * 不穿任何环边、中点落在实体区域内的最短桥拼进父环（桥端重复形成零宽缝），
 * 耳切只覆盖实体截面且不重叠；封口面法线指向被删除的一侧（-n）。
 * 剖分后用面积守恒、约束边齐全两重校验，失败则定位未闭合环或无法合法剖分的
 * 区域，绝不用扇形三角片盖住孔洞。
 */
import {
  EPS,
  Mesh,
  Vec3,
  addFace,
  addVertex,
  cloneMesh,
  dot,
  len,
  norm,
  scale,
  sub,
} from './types';
import { Issue, buildEdgeMap, edgeKey, validateMesh } from './validate';
import { OpLog, OpResult, mkLog } from './ops';

export interface CutPlane {
  /** 单位法向（保留侧）；内部会再次归一化并校验。 */
  n: Vec3;
  d: number;
}

type P2 = [number, number];

interface PlaneFrame {
  n: Vec3;
  e1: Vec3;
  e2: Vec3;
  /** 切面内任选一点（d·n），作为二维坐标原点。 */
  origin: Vec3;
}

// ---------- 平面与二维基 ----------

export function makePlaneFrame(plane: CutPlane): PlaneFrame | null {
  const { n, d } = plane;
  if (!n.every(Number.isFinite) || !Number.isFinite(d)) return null;
  const un = norm(n);
  if (len(un) === 0) return null;
  // 选与 n 夹角最大的坐标轴构造正交基，保证 e1×e2 = n（右手系）
  const ref: Vec3 = Math.abs(un[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const e1 = norm(sub(ref, scale(un, dot(ref, un))));
  const e2 = (() => {
    const c = [
      un[1] * e1[2] - un[2] * e1[1],
      un[2] * e1[0] - un[0] * e1[2],
      un[0] * e1[1] - un[1] * e1[0],
    ] as Vec3;
    return norm(c);
  })();
  return { n: un, e1, e2, origin: scale(un, d) };
}

function project2(frame: PlaneFrame, p: Vec3): P2 {
  const q = sub(p, frame.origin);
  return [dot(q, frame.e1), dot(q, frame.e2)];
}

// ---------- 2D 几何工具 ----------

function orient2(a: P2, b: P2, c: P2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function signedArea2(loop: P2[]): number {
  let s = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

/** 射线法判定点是否在简单多边形内部（环互不接触，边界情形由容差前置保证不会发生）。 */
function pointInPolygon(p: P2, poly: P2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    const intersects = a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0];
    if (intersects) inside = !inside;
  }
  return inside;
}

function segCross2(a: P2, b: P2, c: P2, d: P2): boolean {
  const d1 = orient2(c, d, a);
  const d2 = orient2(c, d, b);
  const d3 = orient2(a, b, c);
  const d4 = orient2(a, b, d);
  return ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
    ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS));
}

// ---------- 带孔平面区域三角剖分：孔桥（不穿边）+ 耳切 ----------

interface Tri {
  a: number;
  b: number;
  c: number;
}

const triEdgeKey = (i: number, j: number): string => (i < j ? `${i}_${j}` : `${j}_${i}`);

function triEdges(t: Tri): [number, number][] {
  return [[t.a, t.b], [t.b, t.c], [t.c, t.a]];
}

function pointDist2(a: P2, b: P2): number {
  const dx = a[0] - b[0], dy = a[1] - b[1];
  return dx * dx + dy * dy;
}

function triContainsPoint(pts: P2[], t: Tri, p: P2): boolean {
  const [a, b, c] = [pts[t.a], pts[t.b], pts[t.c]];
  // 与三角顶点重合的点（桥缝处的重复出现）不算阻塞
  if (pointDist2(p, a) <= EPS * EPS || pointDist2(p, b) <= EPS * EPS || pointDist2(p, c) <= EPS * EPS) return false;
  const d1 = orient2(a, b, p);
  const d2 = orient2(b, c, p);
  const d3 = orient2(c, a, p);
  const hasNeg = d1 < -EPS || d2 < -EPS || d3 < -EPS;
  const hasPos = d1 > EPS || d2 > EPS || d3 > EPS;
  return !(hasNeg && hasPos);
}

/**
 * 弱简单多边形耳切：允许同一坐标点在序列中重复出现（孔桥的桥端）。
 * 桥端相邻处 orient2 为 0，永远不会成为耳尖，缝不产生三角形；
 * 实体部分按普通凸/凹耳规则切完，剩余退化链自动留下并被上层面积校验拦截。
 */
export function earCutWeak(pts: P2[], polyIn: number[]): Tri[] {
  const poly = [...polyIn];
  if (signedArea2(poly.map((i) => pts[i])) < 0) poly.reverse(); // 统一逆时针
  const tris: Tri[] = [];
  let guard = poly.length * poly.length + 16;
  while (poly.length > 3 && guard-- > 0) {
    let ear = -1;
    for (let k = 0; k < poly.length; k++) {
      const u = poly[(k - 1 + poly.length) % poly.length];
      const v = poly[k];
      const w = poly[(k + 1) % poly.length];
      if (orient2(pts[u], pts[v], pts[w]) <= EPS) continue; // 凹顶点或桥缝重复点
      let blocked = false;
      for (let q = 0; q < poly.length; q++) {
        const qi = poly[q];
        if (qi === u || qi === v || qi === w) continue;
        if (triContainsPoint(pts, { a: u, b: v, c: w }, pts[qi])) { blocked = true; break; }
      }
      if (!blocked) { ear = k; break; }
    }
    if (ear < 0) break; // 只剩桥缝退化链：停止，交由面积守恒校验判定成败
    const u = poly[(ear - 1 + poly.length) % poly.length];
    const v = poly[ear];
    const w = poly[(ear + 1) % poly.length];
    tris.push({ a: u, b: v, c: w });
    poly.splice(ear, 1);
  }
  if (poly.length === 3 && orient2(pts[poly[0]], pts[poly[1]], pts[poly[2]]) > EPS) {
    tris.push({ a: poly[0], b: poly[1], c: poly[2] });
  }
  return tris;
}

/** 旋转索引环，使 first 出现在首位。 */
function rotateLoop(loop: number[], first: number): number[] {
  const i = loop.indexOf(first);
  return loop.slice(i).concat(loop.slice(0, i));
}

export interface RegionInput {
  /** 该实体截面的全部环（局部点索引），rings[0] 为外环，其后为直接/间接孔环。 */
  rings: number[][];
  /** 每个环的直接父环下标（外环为 -1）。 */
  parent: number[];
  /** 每个环的深度（外环 0，孔 1、2…）。 */
  depth: number[];
}

/**
 * 单个实体截面（一外环 + 若干孔环）的孔桥耳切：
 * 深度从深到浅把每个孔环以「最短且不穿任何环边、中点落在实体区域」的桥
 * 拼进父环当前序列；桥端在序列中重复出现形成零宽缝，最后整体耳切。
 */
export function triangulateRegion(
  pts: P2[],
  region: RegionInput,
  allLoops: number[][],
  insideSolid: (p: P2) => boolean,
): Tri[] {
  const { rings, parent, depth } = region;
  const seq = rings.map((r) => [...r]); // 各环当前（可能已合并）的点出现序列

  const bridgeVisible = (a: number, b: number): boolean => {
    if (pointDist2(pts[a], pts[b]) <= EPS * EPS) return false;
    for (const lp of allLoops) {
      for (let i = 0; i < lp.length; i++) {
        const u = lp[i], v = lp[(i + 1) % lp.length];
        if (u === a || u === b || v === a || v === b) continue; // 端点接触允许
        if (segCross2(pts[a], pts[b], pts[u], pts[v])) return false;
      }
    }
    const mid: P2 = [(pts[a][0] + pts[b][0]) / 2, (pts[a][1] + pts[b][1]) / 2];
    return insideSolid(mid);
  };

  // 深度从深到浅处理孔环；桥端父点只取父环自身顶点（不取用已并入的其他孔点）
  const order = seq.map((_, i) => i).filter((i) => parent[i] >= 0).sort((i, j) => depth[j] - depth[i]);
  for (const hole of order) {
    const p = parent[hole];
    const parentRing = rings[p];
    let best: { pp: number; hh: number; d2: number } | null = null;
    for (const hh of seq[hole]) {
      for (const pp of parentRing) {
        if (!bridgeVisible(hh, pp)) continue;
        const d2 = pointDist2(pts[hh], pts[pp]);
        if (!best || d2 < best.d2) best = { pp, hh, d2 };
      }
    }
    if (!best) throw new Error(`孔环 ${hole} 找不到不穿边的合法桥接（窄通道无法连通），该区域无法合法剖分`);
    const prot = rotateLoop(seq[p], best.pp); // 父环自桥端起：[pp, …, pp 的前驱]
    const hrot = rotateLoop(seq[hole], best.hh);  // 孔环自桥端起：[hh, …, hh 的前驱]
    // 接缝多边形 [pp, 父环…, pp, hh, 孔环…, hh]：
    //   父环闭合边 (前驱→pp) 与前向桥 (pp→hh) 共享第一个重复 pp；
    //   孔环闭合边 (前驱→hh) 与反向桥 (hh→pp，序列闭合边) 共享末尾重复 hh。
    // 同坐标的重复点在耳切时经 triContainsPoint 重合豁免，不会被当成阻塞点。
    seq[p] = [...prot, best.pp, ...hrot, best.hh];
  }

  const root = seq[0];
  return earCutWeak(pts, root);
}

// ---------- 主流程 ----------

interface SplitFace {
  fid: number;
  /** 每个保留侧连通分量一个顶点环（凸面通常只有一个）。 */
  components: number[][];
}

/**
 * 执行平面剖切。纯函数：不修改入参网格，所有改动先发生在候选网格上，
 * 整网校验通过才返回；拒绝时返回带定位的 Issue 列表（顶点/边/面）。
 */
export function cutMesh(mesh: Mesh, plane: CutPlane): OpResult {
  const frame = makePlaneFrame(plane);
  if (!frame) {
    return fail([{
      code: 'CUT_DEGENERATE',
      message: `剖切平面非法：法向 (${plane.n.join(', ')}) 为零向量或参数含非有限数`,
    }]);
  }
  const { n } = frame;
  const d = plane.d;
  const sideOf = (p: Vec3): number => {
    const s = dot(p, n) - d;
    return s > EPS ? 1 : s < -EPS ? -1 : 0;
  };

  // ---- 1. 退化相交排查：过顶点 / 沿原边 / 整面共面，全部指出并保留原网格 ----
  const issues: Issue[] = [];
  const vSide = new Map<number, number>();
  for (const [vid, v] of mesh.vertices) vSide.set(vid, sideOf(v.p));
  for (const [vid, s] of vSide) {
    if (s === 0) issues.push({
      code: 'CUT_DEGENERATE', vertexId: vid,
      message: `切面经过已有顶点 ${vid}（${fmtP(mesh.vertices.get(vid)!.p)}）：拒绝剖切，请微调平面后重试（不会自动平移）`,
    });
  }
  const edges0 = buildEdgeMap(mesh);
  for (const e of edges0.values()) {
    if (vSide.get(e.a) === 0 && vSide.get(e.b) === 0) issues.push({
      code: 'CUT_DEGENERATE', edge: [e.a, e.b],
      message: `切面沿原边 (${e.a}, ${e.b}) 贴合：拒绝剖切，请微调平面后重试`,
    });
  }
  for (const f of mesh.faces.values()) {
    if (f.loop.every((vid) => vSide.get(vid) === 0)) issues.push({
      code: 'CUT_DEGENERATE', faceId: f.id,
      message: `切面与面 ${f.id} 整面共面：拒绝剖切，请微调平面后重试`,
    });
  }
  if (issues.length > 0) return fail(issues);

  const posCount = [...vSide.values()].filter((s) => s > 0).length;
  const negCount = vSide.size - posCount;
  if (negCount === 0) {
    // 整体位于保留侧：原样返回一份拷贝，不产生任何切口
    const kept = cloneMesh(mesh);
    return ok(kept, `平面未切割任何几何体（全部 ${kept.vertices.size} 顶点在保留侧），网格整体保留`);
  }
  if (posCount === 0) {
    return fail([{
      code: 'CUT_DEGENERATE',
      message: '平面与网格不相交且全部顶点位于删除侧：保留侧为空，未生成模型',
    }]);
  }

  const cand = cloneMesh(mesh);

  // ---- 2. 逐条原边计算交点：一条无向边只产生一个共享交点 ----
  const crossingVerts = new Map<string, number>(); // edgeKey -> 新顶点 id
  const intersectionOf = (a: number, b: number): number => {
    const k = edgeKey(a, b);
    const hit = crossingVerts.get(k);
    if (hit !== undefined) return hit;
    const pa = cand.vertices.get(a)!.p;
    const pb = cand.vertices.get(b)!.p;
    const t = (d - dot(pa, n)) / (dot(pb, n) - dot(pa, n));
    const p: Vec3 = [
      pa[0] + (pb[0] - pa[0]) * t,
      pa[1] + (pb[1] - pa[1]) * t,
      pa[2] + (pb[2] - pa[2]) * t,
    ];
    const id = addVertex(cand, p);
    crossingVerts.set(k, id);
    return id;
  };

  // ---- 3. 切面：沿面环收集「交点之间的正侧弧」，每段弧 + 交线弦成一个面环 ----
  const splitFaces: SplitFace[] = [];
  let removedFaces = 0;
  let fullyRemoved = 0;
  for (const f of [...mesh.faces.values()]) {
    const sides = f.loop.map((vid) => vSide.get(vid)!);
    if (sides.every((s) => s > 0)) continue; // 整面保留，不动
    if (sides.every((s) => s < 0)) { cand.faces.delete(f.id); removedFaces++; fullyRemoved++; continue; }

    // 按环序构造节点序列：原顶点与跨边交点交错
    const nodes: { vid: number; crossing: boolean }[] = [];
    const nL = f.loop.length;
    for (let i = 0; i < nL; i++) {
      const vid = f.loop[i];
      const next = f.loop[(i + 1) % nL];
      nodes.push({ vid, crossing: false });
      if (vSide.get(vid)! * vSide.get(next)! < 0) {
        nodes.push({ vid: intersectionOf(vid, next), crossing: true });
      }
    }
    // 在交点处切开，正侧弧（弧内原顶点均为正）各自成环
    const xIdx = nodes.map((nd, i) => (nd.crossing ? i : -1)).filter((i) => i >= 0);
    const comps: number[][] = [];
    for (let k = 0; k < xIdx.length; k++) {
      const start = xIdx[k];
      const end = xIdx[(k + 1) % xIdx.length];
      const arc: number[] = [];
      for (let step = start; ; step = (step + 1) % nodes.length) {
        arc.push(nodes[step].vid);
        if (step === end) break;
      }
      const originals = arc.filter((vid) => !crossingVertsContains(crossingVerts, vid));
      if (originals.every((vid) => vSide.get(vid)! > 0)) comps.push(arc);
    }
    if (comps.length === 0) {
      return fail([{ code: 'CUT_DEGENERATE', faceId: f.id, message: `面 ${f.id} 切割后保留侧没有有效面环` }]);
    }
    cand.faces.delete(f.id);
    removedFaces++;
    for (const loop of comps) addFace(cand, loop);
    splitFaces.push({ fid: f.id, components: comps });
  }

  // ---- 4. 清理只被删除面引用的反侧顶点 ----
  const referenced = new Set<number>();
  for (const f of cand.faces.values()) for (const vid of f.loop) referenced.add(vid);
  let pruned = 0;
  for (const vid of [...cand.vertices.keys()]) {
    if (!referenced.has(vid)) { cand.vertices.delete(vid); pruned++; }
  }

  // ---- 5. 切面闭环：截面边界有向边（两端都在切面上的候选边界边），
  //         按邻面身份配对遍历——交点来自一条原边，恰有两个邻面各持一条截面半边；
  //         共边上两面环向相反，故每个交点恰有 1 条出半边、1 条入半边，
  //         沿唯一出边走即自动切换到原边另一侧的邻面，不会在同一面内走另一头。
  const candEdges = buildEdgeMap(cand);
  const onPlane = (vid: number): boolean => Math.abs(dot(cand.vertices.get(vid)!.p, n) - d) <= EPS;
  interface HalfEdge { from: number; to: number; faceId: number }
  const outAt = new Map<number, HalfEdge[]>();
  const inCount = new Map<number, number>();
  const sectionHalf: HalfEdge[] = [];
  for (const e of candEdges.values()) {
    if (e.uses.length !== 1) continue;
    if (!onPlane(e.a) || !onPlane(e.b)) continue;
    const u = e.uses[0];
    const he: HalfEdge = { from: u.from, to: u.to, faceId: u.faceId };
    sectionHalf.push(he);
    const arr = outAt.get(he.from) ?? [];
    arr.push(he);
    outAt.set(he.from, arr);
    inCount.set(he.to, (inCount.get(he.to) ?? 0) + 1);
  }
  // 度数检查：闭合流形上每个交线顶点恰有 1 出 1 入；否则是悬空/接触的未闭合环
  const planeVids = new Set<number>([...outAt.keys()]);
  for (const vid of inCount.keys()) planeVids.add(vid);
  for (const vid of planeVids) {
    const outDeg = outAt.get(vid)?.length ?? 0;
    const inDeg = inCount.get(vid) ?? 0;
    if (outDeg !== 1 || inDeg !== 1) {
      return fail([{
        code: 'CUT_DEGENERATE', vertexId: vid,
        message: `封口失败：交线顶点 ${vid} 处截面半边度数为 入${inDeg}/出${outDeg}（闭合环要求各 1），存在未闭合环或多环接触，无法合法剖分，未用扇形片盖孔`,
      }]);
    }
  }
  const loops3: number[][] = [];
  const visitedHalf = new Set<string>();
  const halfKey = (he: HalfEdge): string => `${he.faceId}:${he.from}>${he.to}`;
  for (const seed of sectionHalf) {
    if (visitedHalf.has(halfKey(seed))) continue;
    const loop: number[] = [seed.from];
    let cur: HalfEdge = seed;
    visitedHalf.add(halfKey(cur));
    let guard = cand.vertices.size + 2;
    while (guard-- > 0) {
      loop.push(cur.to);
      if (cur.to === seed.from) break;
      // 唯一出半边；其面必须不同于当前面（切换到原边另一侧邻面）
      const nxt = outAt.get(cur.to)![0];
      if (nxt.faceId === cur.faceId) {
        return fail([{
          code: 'CUT_DEGENERATE', vertexId: cur.to,
          message: `封口失败：交线在顶点 ${cur.to} 处未切换到另一侧邻面（面 ${cur.faceId} 自接），环不合法`,
        }]);
      }
      if (visitedHalf.has(halfKey(nxt))) {
        return fail([{ code: 'CUT_DEGENERATE', vertexId: cur.to, message: '封口失败：交线环自相接触，不是简单闭环' }]);
      }
      visitedHalf.add(halfKey(nxt));
      cur = nxt;
    }
    if (cur.to !== seed.from || loop.length < 4) {
      return fail([{ code: 'CUT_DEGENERATE', vertexId: seed.from, message: '封口失败：交线环遍历未回到起点，环未闭合' }]);
    }
    loops3.push(loop.slice(0, -1)); // 末尾重复的起点去掉
  }
  if (loops3.length === 0) {
    return fail([{ code: 'CUT_DEGENERATE', message: '封口失败：切面上没有形成任何交线闭环，无法定位实体截面' }]);
  }

  // ---- 6. 二维投影 + 包含层级 + 奇偶实体区域 ----
  const pt2 = new Map<number, P2>();
  for (const vid of referenced) {
    if (onPlane(vid)) pt2.set(vid, project2(frame, cand.vertices.get(vid)!.p));
  }
  const loops2 = loops3.map((lp) => lp.map((vid) => pt2.get(vid)!));

  // 深度 = 包含该环任一点的其他环数量；偶数深度为外环
  const depthOf = (li: number): number => {
    const p = loops2[li][0];
    let depth = 0;
    loops2.forEach((poly, j) => { if (j !== li && pointInPolygon(p, poly)) depth++; });
    return depth;
  };
  const depths = loops2.map((_, i) => depthOf(i));

  // 定向：外环逆时针（对应 3D 法向 +n），孔环顺时针；记录是否翻转以同步 3D 环序
  const reversed = loops2.map(() => false);
  let solidArea = 0;
  loops2.forEach((poly, i) => {
    const outer = depths[i] % 2 === 0;
    const area = signedArea2(poly);
    if ((outer && area < 0) || (!outer && area > 0)) {
      poly.reverse();
      reversed[i] = true;
    }
    const a2 = signedArea2(poly);
    solidArea += outer ? a2 : a2; // 外环为正、孔环为负
  });
  const insideSolid = (p: P2): boolean => {
    let hits = 0;
    for (const poly of loops2) if (pointInPolygon(p, poly)) hits++;
    return hits % 2 === 1;
  };

  // ---- 7. 孔桥 + 耳切：按外环节点把环分成独立实体截面区域，逐区域剖分 ----
  const pointVids: number[] = [];
  const pts: P2[] = [];
  const idxOf = new Map<number, number>();
  for (const lp of loops3) for (const vid of lp) {
    if (!idxOf.has(vid)) {
      idxOf.set(vid, pts.length);
      pts.push(pt2.get(vid)!);
      pointVids.push(vid);
    }
  }
  // 定向后的局部索引环（与 loops2 同向）
  const localLoops = loops3.map((lp, i) => {
    const ring = lp.map((vid) => idxOf.get(vid)!);
    return reversed[i] ? ring.reverse() : ring;
  });
  // 约束边集合（无向，朝向不影响唯一性校验）
  const constraints: [number, number][] = [];
  localLoops.forEach((lp) => {
    for (let i = 0; i < lp.length; i++) constraints.push([lp[i], lp[(i + 1) % lp.length]]);
  });

  // 直接父环：面积最小的包含环
  const loopArea = loops2.map((poly) => Math.abs(signedArea2(poly)));
  const parent = loops2.map((_, i) => {
    let p = -1;
    for (let j = 0; j < loops2.length; j++) {
      if (j === i || !pointInPolygon(loops2[i][0], loops2[j])) continue;
      if (p < 0 || loopArea[j] < loopArea[p]) p = j;
    }
    return p;
  });
  // 每个外环（深度偶数）为一个实体截面区域：成员 = 该外环本身 + 其直接子孔环；
  // 孔环内部（深度再深一层、偶数深度）的岛是另一个外环，自成新区域。
  const regions: RegionInput[] = [];
  for (let r = 0; r < localLoops.length; r++) {
    if (depths[r] % 2 !== 0) continue;
    const members = [r, ...parent.map((p, i) => (p === r ? i : -1)).filter((i) => i >= 0)];
    members.sort((x, y) => depths[x] - depths[y]);
    const remap = new Map<number, number>();
    members.forEach((m, k) => remap.set(m, k));
    regions.push({
      rings: members.map((m) => localLoops[m]),
      parent: members.map((m) => (parent[m] < 0 ? -1 : remap.get(parent[m])!)),
      depth: members.map((m) => depths[m] - depths[r]),
    });
  }

  let tris: Tri[] = [];
  try {
    for (const region of regions) tris.push(...triangulateRegion(pts, region, localLoops, insideSolid));
  } catch (e) {
    return fail([{ code: 'CUT_DEGENERATE', message: `封口失败：${(e as Error).message}` }]);
  }
  const capTris = tris;
  // 面积守恒校验：三角片覆盖面积必须等于实体截面面积（容差相对 1e-9）
  const triArea = capTris.reduce((s, t) => s + Math.abs(signedArea2([pts[t.a], pts[t.b], pts[t.c]])), 0);
  const relErr = solidArea > 0 ? Math.abs(triArea - solidArea) / solidArea : Math.abs(triArea - solidArea);
  if (relErr > 1e-9) {
    return fail([{
      code: 'CUT_DEGENERATE',
      message: `封口失败：剖分只覆盖 ${triArea.toExponential(3)} / 实体截面 ${solidArea.toExponential(3)}，存在无法合法剖分的区域（未用扇形片盖孔）`,
    }]);
  }
  // 约束边齐全：每条交线环边必须恰好被一个封口三角形引用（截面边界边）
  const capEdgeCount = new Map<string, number>();
  for (const t of capTris) for (const [u, v] of triEdges(t)) {
    const k = triEdgeKey(u, v);
    capEdgeCount.set(k, (capEdgeCount.get(k) ?? 0) + 1);
  }
  for (const [u, v] of constraints) {
    if ((capEdgeCount.get(triEdgeKey(u, v)) ?? 0) !== 1) {
      return fail([{
        code: 'CUT_DEGENERATE',
        message: `封口失败：约束交线边 (${pointVids[u]}, ${pointVids[v]}) 未被封口片唯一覆盖，截面不闭合`,
      }]);
    }
  }

  // ---- 8. 写回封口面：法线指向被删除侧（-n），交线顶点与切面环共享身份 ----
  const capFaceIds: number[] = [];
  for (const t of capTris) {
    const loop2 = [t.a, t.b, t.c];
    const area2 = signedArea2(loop2.map((i) => pts[i]));
    if (Math.abs(area2) <= EPS * EPS) {
      return fail([{ code: 'CUT_DEGENERATE', message: '封口失败：出现零面积三角片' }]);
    }
    let loop3 = loop2.map((i) => pointVids[i]);
    if (area2 > 0) loop3.reverse(); // 2D 逆时针 => 法向 +n，翻成 -n 指向删除侧
    capFaceIds.push(addFace(cand, loop3));
  }

  const vIssues = validateMesh(cand);
  if (vIssues.length > 0) return fail(vIssues);

  const outerCount = depths.filter((x) => x % 2 === 0).length;
  const holeCount = loops3.length - outerCount;
  const detail = `平面 n=(${n.map((x) => +x.toFixed(4)).join(',')}) d=${+d.toFixed(6)} 剖切：` +
    `整面删除 ${fullyRemoved} 个、切割多边面 ${splitFaces.length} 个（共 ${splitFaces.reduce((s, f) => s + f.components.length, 0)} 个保留面环，合计移除原面 ${removedFaces} 个）；` +
    `原边交点 ${crossingVerts.size} 个（邻面共享身份），清理反侧顶点 ${pruned} 个；` +
    `切面闭环 ${loops3.length} 条（外环 ${outerCount} / 孔环 ${holeCount}）→ 封口三角片 ${capFaceIds.length} 面，法线指向删除侧 -n`;
  return ok(cand, detail, { capFaceIds, crossingEdgeCount: crossingVerts.size, loopCount: loops3.length });
}

// ---------- 辅助 ----------

function crossingVertsContains(map: Map<string, number>, vid: number): boolean {
  for (const id of map.values()) if (id === vid) return true;
  return false;
}

function fmtP(p: Vec3): string {
  return `(${p.map((x) => +x.toFixed(6)).join(', ')})`;
}

export interface CutStats {
  capFaceIds: number[];
  crossingEdgeCount: number;
  loopCount: number;
}

function ok(mesh: Mesh, detail: string, stats?: CutStats): OpResult {
  const log: OpLog = mkLog(mesh, detail);
  return { ok: true, mesh, log, newSelection: { vertices: [], faces: stats?.capFaceIds ?? [] } };
}

function fail(issues: Issue[]): OpResult {
  return { ok: false, issues };
}
