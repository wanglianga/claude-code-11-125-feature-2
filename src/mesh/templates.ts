/**
 * 内置模板：方盒、开口托盘、细分方盒（用于「相邻共面面片反复挤出」场景）。
 * 全部直接构造为合法流形（托盘为带边界的开放流形），顶点身份稳定。
 */
import { Mesh, Vec3, addFace, addVertex, createMesh } from './types';

/** 单位方盒：8 顶点 6 四边面，中心在原点，边长 size。 */
export function makeBox(size = 1): Mesh {
  const m = createMesh();
  const h = size / 2;
  const P: Vec3[] = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
    [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ];
  const ids = P.map((p) => addVertex(m, p));
  const quads: [number, number, number, number][] = [
    [0, 3, 2, 1], // -z 朝外
    [4, 5, 6, 7], // +z
    [0, 1, 5, 4], // -y（底）
    [1, 2, 6, 5], // +x
    [2, 3, 7, 6], // +y（顶）
    [3, 0, 4, 7], // -x
  ];
  for (const q of quads) addFace(m, q.map((i) => ids[i]));
  return m;
}

/**
 * 开口托盘：无顶面的方盒（底 + 四壁），顶缘为边界边。
 * 展示「允许边界」的开放流形。
 */
export function makeTray(w = 1.6, h = 0.5, d = 1.2): Mesh {
  const m = createMesh();
  const x = w / 2, z = d / 2;
  const P: Vec3[] = [
    [-x, 0, -z], [x, 0, -z], [x, 0, z], [-x, 0, z], // 底 0..3
    [-x, h, -z], [x, h, -z], [x, h, z], [-x, h, z], // 顶缘 4..7
  ];
  const ids = P.map((p) => addVertex(m, p));
  // 底面朝下（外法向 -y）
  addFace(m, [ids[0], ids[1], ids[2], ids[3]]);
  // 四壁朝外，与底面共边方向相反
  addFace(m, [ids[0], ids[4], ids[5], ids[1]]); // -z 壁
  addFace(m, [ids[1], ids[5], ids[6], ids[2]]); // +x 壁
  addFace(m, [ids[2], ids[6], ids[7], ids[3]]); // +z 壁
  addFace(m, [ids[3], ids[7], ids[4], ids[0]]); // -x 壁
  return m;
}

/**
 * 细分方盒：每个面细分为 n×n 网格，边/角顶点在相邻面片间共享（流形）。
 * 顶面（+y）上任意 2×2 邻域都是「相邻共面面片」选区，用于挤出验证。
 */
export function makeSubdividedBox(n = 2, size = 1): Mesh {
  const m = createMesh();
  const h = size / 2;
  // 网格点缓存：按量化坐标键共享顶点，保证棱与角被两侧面片共用
  const cache = new Map<string, number>();
  const vid = (p: Vec3): number => {
    const key = p.map((c) => Math.round(c / 1e-9)).join(',');
    let id = cache.get(key);
    if (id === undefined) {
      id = addVertex(m, p);
      cache.set(key, id);
    }
    return id;
  };
  // 在某个坐标平面上铺 n×n 四边面；axis 为固定轴，sign 为朝向。
  // (u,v) 取使 êu×êv 指向轴正方向的次序，保证 sign>0 时法向朝外。
  const sheet = (axis: 0 | 1 | 2, sign: 1 | -1) => {
    const [u, v] = axis === 0 ? [1, 2] : axis === 1 ? [2, 0] : [0, 1];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const u0 = -h + (size * i) / n, u1 = -h + (size * (i + 1)) / n;
        const v0 = -h + (size * j) / n, v1 = -h + (size * (j + 1)) / n;
        const corner = (uu: number, vv: number): Vec3 => {
          const p: Vec3 = [0, 0, 0];
          p[axis] = sign * h;
          p[u] = uu;
          p[v] = vv;
          return p;
        };
        const a = vid(corner(u0, v0));
        const b = vid(corner(u1, v0));
        const c = vid(corner(u1, v1));
        const d = vid(corner(u0, v1));
        // 保证法向朝外：+ 向面逆时针，- 向面翻转
        addFace(m, sign > 0 ? [a, b, c, d] : [a, d, c, b]);
      }
    }
  };
  sheet(0, 1); sheet(0, -1);
  sheet(1, 1); sheet(1, -1);
  sheet(2, 1); sheet(2, -1);
  return m;
}

export const TEMPLATES = [
  { key: 'box', name: '方盒', make: () => makeBox(1) },
  { key: 'tray', name: '开口托盘', make: () => makeTray() },
  { key: 'sub2', name: '细分方盒 2×2', make: () => makeSubdividedBox(2) },
  { key: 'sub3', name: '细分方盒 3×3', make: () => makeSubdividedBox(3) },
  { key: 'tube', name: '空心方管', make: () => makeHollowTube() },
  { key: 'shells2', name: '双闭合壳', make: () => makeTwoShells() },
] as const;

/**
 * 空心方管：轴线沿 y 的有限长方管，外壁 + 内壁 + 两端环形端盖组成
 * 带「贯通方孔」的闭合可定向流形（亏格 1，16 顶点 16 四边面，无边界边）。
 * 斜切后截面应为外环 + 孔环两个闭环，中心通孔必须继续贯通。
 *
 * @param R 外半边长，r 内半边长（孔），h 管长（y 方向）
 */
export function makeHollowTube(R = 0.6, r = 0.3, h = 1.6): Mesh {
  const m = createMesh();
  const y0 = -h / 2, y1 = h / 2;
  // 角点顺序：0=(-,-) 1=(+,-) 2=(+,+) 3=(-,+)，括号内为 (x, z)
  const xz: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const ob: number[] = []; // 外壁下端环 A
  const ot: number[] = []; // 外壁上端环 B
  const ib: number[] = []; // 内壁下端环 C
  const it: number[] = []; // 内壁上端环 D
  for (const [sx, sz] of xz) {
    ob.push(addVertex(m, [sx * R, y0, sz * R]));
    ot.push(addVertex(m, [sx * R, y1, sz * R]));
    ib.push(addVertex(m, [sx * r, y0, sz * r]));
    it.push(addVertex(m, [sx * r, y1, sz * r]));
  }
  // 外壁四片（法向朝外）
  addFace(m, [ob[1], ot[1], ot[2], ob[2]]); // +x
  addFace(m, [ob[0], ob[3], ot[3], ot[0]]); // -x
  addFace(m, [ob[3], ob[2], ot[2], ot[3]]); // +z
  addFace(m, [ob[1], ob[0], ot[0], ot[1]]); // -z
  // 内壁四片（法向朝向孔内，即与外壁反向）
  addFace(m, [ib[1], ib[2], it[2], it[1]]); // +x 侧内壁，法向 -x
  addFace(m, [ib[0], it[0], it[3], ib[3]]); // -x 侧内壁，法向 +x
  addFace(m, [ib[2], ib[3], it[3], it[2]]); // +z 侧内壁，法向 -z
  addFace(m, [ib[0], ib[1], it[1], it[0]]); // -z 侧内壁，法向 +z
  // 下端环形端盖（法向 -y）：每侧一片外环→内环的四边形（xz 平面内逆时针）
  addFace(m, [ob[0], ob[1], ib[1], ib[0]]); // -z 侧
  addFace(m, [ob[1], ob[2], ib[2], ib[1]]); // +x 侧
  addFace(m, [ob[2], ob[3], ib[3], ib[2]]); // +z 侧
  addFace(m, [ob[3], ob[0], ib[0], ib[3]]); // -x 侧
  // 上端环形端盖（法向 +y）：与下端逐片反向（xz 平面内顺时针）
  addFace(m, [ot[0], it[0], it[1], ot[1]]); // -z 侧
  addFace(m, [ot[1], it[1], it[2], ot[2]]); // +x 侧
  addFace(m, [ot[2], it[2], it[3], ot[3]]); // +z 侧
  addFace(m, [ot[3], it[3], it[0], ot[0]]); // -x 侧
  return m;
}

/** 在指定中心放置一个独立方盒（共享同一网格的顶点 id 体系，但坐标互不接触）。 */
function addBox(m: Mesh, center: Vec3, size: number): void {
  const h = size / 2;
  const P: Vec3[] = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
    [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ].map((p) => [p[0] + center[0], p[1] + center[1], p[2] + center[2]]);
  const ids = P.map((p) => addVertex(m, p));
  const quads: [number, number, number, number][] = [
    [0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4],
    [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7],
  ];
  for (const q of quads) addFace(m, q.map((i) => ids[i]));
}

/**
 * 两个不相连的闭合壳：两个完全分离、互不接触的方盒（无共享顶点/边）。
 * 斜切同时穿过两壳时，切面应得到两个独立外环与两片封口。
 */
export function makeTwoShells(size = 0.8, gap = 1.0): Mesh {
  const m = createMesh();
  const off = size / 2 + gap / 2;
  addBox(m, [-off, 0, 0], size);
  addBox(m, [off, 0, 0], size);
  return m;
}
