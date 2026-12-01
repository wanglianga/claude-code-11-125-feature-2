/**
 * WebGL 视口（three.js）：旋转/缩放/平移视角，点选顶点或面。
 * 每次 mesh/selection 变化时从内核数据重建显示对象；
 * 邻接边线从面环重建，边界边（只接一个面）以青色高亮。
 */
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Mesh, Vec3, cross, dot, norm, scale, sub } from '../mesh/types';
import { Selection } from '../mesh/history';
import { buildEdgeMap } from '../mesh/validate';
import type { CutPlane } from '../mesh/cut';

export type PickMode = 'vertex' | 'face';

interface ViewportProps {
  mesh: Mesh;
  selection: Selection;
  mode: PickMode;
  fitSignal: number;
  onPick: (kind: PickMode, id: number, additive: boolean) => void;
  onClearSelection: () => void;
  /** 未提交的剖切预览：与正式模型同时显示但绝不替换它，取消/确认后即销毁。 */
  previewMesh?: Mesh | null;
  /** 预览对应的剖切平面，用于绘制平面 gizmo 与保留侧法向箭头。 */
  previewPlane?: CutPlane | null;
}

const COL_FACE = new THREE.Color('#7d88a3');
const COL_FACE_SEL = new THREE.Color('#f59e0b');
const COL_EDGE = new THREE.Color('#2b3245');
const COL_EDGE_BOUNDARY = new THREE.Color('#22d3ee');
const COL_VTX = new THREE.Color('#e8ecf5');
const COL_VTX_SEL = new THREE.Color('#ffb020');
const COL_PREVIEW = new THREE.Color('#46d39a');
const COL_PLANE = new THREE.Color('#f472b6');

/** 把面环投影到 2D（丢延伸最小轴）并用 earcut 三角化，返回三角形顶点索引。 */
function triangulate(loop: THREE.Vector3[]): number[] {
  const ext = [0, 1, 2].map((k) => {
    let mn = Infinity, mx = -Infinity;
    for (const p of loop) {
      const c = k === 0 ? p.x : k === 1 ? p.y : p.z;
      mn = Math.min(mn, c);
      mx = Math.max(mx, c);
    }
    return mx - mn;
  });
  const drop = ext[0] <= ext[1] && ext[0] <= ext[2] ? 0 : ext[1] <= ext[2] ? 1 : 2;
  const pts2 = loop.map((p) => new THREE.Vector2(drop === 0 ? p.y : p.x, drop === 2 ? p.y : p.z));
  return THREE.ShapeUtils.triangulateShape(pts2, []).flat();
}

export function Viewport({ mesh, selection, mode, fitSignal, onPick, onClearSelection, previewMesh = null, previewPlane = null }: ViewportProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const faceGroupRef = useRef<THREE.Group | null>(null);
  const previewGroupRef = useRef<THREE.Group | null>(null);
  const pointsRef = useRef<THREE.Points | null>(null);
  const vidListRef = useRef<number[]>([]);
  const raycasterRef = useRef(new THREE.Raycaster());
  const meshRef = useRef(mesh);
  meshRef.current = mesh;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onClearRef = useRef(onClearSelection);
  onClearRef.current = onClearSelection;

  // 初始化场景（一次）
  useEffect(() => {
    const mount = mountRef.current!;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#161a24');
    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
    camera.position.set(2.2, 1.6, 2.2);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(3, 5, 4);
    scene.add(dir);
    const dir2 = new THREE.DirectionalLight(0x8899ff, 0.5);
    dir2.position.set(-3, -2, -4);
    scene.add(dir2);
    const grid = new THREE.GridHelper(4, 16, 0x39415a, 0x262c3d);
    grid.position.y = -0.75;
    scene.add(grid);
    scene.add(new THREE.AxesHelper(0.6));

    const faceGroup = new THREE.Group();
    scene.add(faceGroup);

    const previewGroup = new THREE.Group();
    previewGroup.name = 'preview';
    scene.add(previewGroup);

    sceneRef.current = scene;
    cameraRef.current = camera;
    controlsRef.current = controls;
    faceGroupRef.current = faceGroup;
    previewGroupRef.current = previewGroup;

    // 自适应尺寸
    const resize = () => {
      const w = mount.clientWidth, h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    resize();

    // 渲染循环
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    // 点选（区分拖拽与点击）
    let downPos: [number, number] | null = null;
    const onDown = (e: PointerEvent) => { downPos = [e.clientX, e.clientY]; };
    const onUp = (e: PointerEvent) => {
      if (!downPos) return;
      const moved = Math.hypot(e.clientX - downPos[0], e.clientY - downPos[1]);
      downPos = null;
      if (moved > 5) return; // 视为旋转拖拽
      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const ray = raycasterRef.current;
      ray.setFromCamera(ndc, camera);
      ray.params.Points = { threshold: 0.045 };
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (modeRef.current === 'vertex') {
        const pts = pointsRef.current;
        if (pts) {
          const hits = ray.intersectObject(pts);
          if (hits.length > 0 && hits[0].index !== undefined) {
            const vid = vidListRef.current[hits[0].index];
            if (vid !== undefined) { onPickRef.current('vertex', vid, additive); return; }
          }
        }
        onClearRef.current();
      } else {
        const hits = ray.intersectObjects(faceGroup.children, false);
        if (hits.length > 0) {
          const fid = (hits[0].object as THREE.Mesh).userData.faceId as number;
          onPickRef.current('face', fid, additive);
          return;
        }
        onClearRef.current();
      }
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      controls.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
  }, []);

  // 视角适配
  useEffect(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const m = meshRef.current;
    const box = new THREE.Box3();
    for (const v of m.vertices.values()) box.expandByPoint(new THREE.Vector3(...v.p));
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.3);
    controls.target.copy(center);
    camera.position.copy(center).add(new THREE.Vector3(1, 0.75, 1).normalize().multiplyScalar(radius * 2.6));
    camera.near = radius / 100;
    camera.far = radius * 100;
    camera.updateProjectionMatrix();
    controls.update();
  }, [fitSignal]);

  // 网格/选择变化时重建显示对象
  useEffect(() => {
    const scene = sceneRef.current;
    const faceGroup = faceGroupRef.current;
    if (!scene || !faceGroup) return;

    // 清理旧对象
    faceGroup.clear();
    if (pointsRef.current) {
      scene.remove(pointsRef.current);
      pointsRef.current.geometry.dispose();
      (pointsRef.current.material as THREE.Material).dispose();
      pointsRef.current = null;
    }
    const oldEdges = scene.getObjectByName('edges');
    if (oldEdges) scene.remove(oldEdges);

    const selF = new Set(selection.faces);
    const selV = new Set(selection.vertices);

    // 面（每个面一个 Mesh，userData.faceId 供拾取）
    for (const f of mesh.faces.values()) {
      const pts = f.loop.map((id) => {
        const v = mesh.vertices.get(id)!;
        return new THREE.Vector3(...v.p);
      });
      const tris = triangulate(pts);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setIndex(tris);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: selF.has(f.id) ? COL_FACE_SEL : COL_FACE,
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const fm = new THREE.Mesh(geo, mat);
      fm.userData.faceId = f.id;
      faceGroup.add(fm);
    }

    // 边线：普通边深色，边界边青色
    const edgeMap = buildEdgeMap(mesh);
    const pos: number[] = [];
    const posB: number[] = [];
    for (const e of edgeMap.values()) {
      const a = mesh.vertices.get(e.a)!.p;
      const b = mesh.vertices.get(e.b)!.p;
      (e.uses.length === 1 ? posB : pos).push(...a, ...b);
    }
    const edgesGroup = new THREE.Group();
    edgesGroup.name = 'edges';
    const mkLines = (arr: number[], color: THREE.Color, lw: number) => {
      if (arr.length === 0) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      edgesGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, linewidth: lw })));
    };
    mkLines(pos, COL_EDGE, 1);
    mkLines(posB, COL_EDGE_BOUNDARY, 2);
    scene.add(edgesGroup);

    // 顶点云
    const vids = [...mesh.vertices.keys()];
    vidListRef.current = vids;
    const vpos = new Float32Array(vids.length * 3);
    const vcol = new Float32Array(vids.length * 3);
    vids.forEach((vid, i) => {
      const v = mesh.vertices.get(vid)!;
      vpos.set(v.p, i * 3);
      const c = selV.has(vid) ? COL_VTX_SEL : COL_VTX;
      vcol.set([c.r, c.g, c.b], i * 3);
    });
    const vgeo = new THREE.BufferGeometry();
    vgeo.setAttribute('position', new THREE.BufferAttribute(vpos, 3));
    vgeo.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
    const vmat = new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true });
    const points = new THREE.Points(vgeo, vmat);
    scene.add(points);
    pointsRef.current = points;
  }, [mesh, selection]);

  // 未提交预览：独立 Group，绝不改动 faceGroup 里的正式模型；
  // 取消/确认导致 previewMesh 变 null 时整体清空，不会留下半切模型。
  useEffect(() => {
    const group = previewGroupRef.current;
    if (!group) return;
    group.clear();

    if (previewMesh) {
      for (const f of previewMesh.faces.values()) {
        const pts = f.loop.map((id) => new THREE.Vector3(...previewMesh.vertices.get(id)!.p));
        const tris = triangulate(pts);
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        geo.setIndex(tris);
        geo.computeVertexNormals();
        const mat = new THREE.MeshStandardMaterial({
          color: COL_PREVIEW, transparent: true, opacity: 0.55,
          flatShading: true, side: THREE.DoubleSide, depthWrite: false,
        });
        group.add(new THREE.Mesh(geo, mat));
      }
      const em = buildEdgeMap(previewMesh);
      const pos: number[] = [];
      for (const e of em.values()) {
        const a = previewMesh.vertices.get(e.a)!.p;
        const b = previewMesh.vertices.get(e.b)!.p;
        pos.push(...a, ...b);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: COL_PREVIEW })));
    }

    if (previewPlane) {
      // 以正式模型包围盒中心在平面上的投影为中心，铺一块略大于模型的半透明方片
      const box = new THREE.Box3();
      for (const v of mesh.vertices.values()) box.expandByPoint(new THREE.Vector3(...v.p));
      const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
      const n: Vec3 = norm(previewPlane.n);
      const d = previewPlane.d;
      const ref: Vec3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      const e1 = norm(sub(ref, scale(n, dot(ref, n))));
      const e2 = norm(cross(n, e1));
      const c: Vec3 = (() => {
        const cv: Vec3 = [center.x, center.y, center.z];
        const t = d - dot(cv, n); // 中心到平面的有向距离
        return [cv[0] + n[0] * t, cv[1] + n[1] * t, cv[2] + n[2] * t];
      })();
      const size = box.isEmpty() ? 2 : Math.max(...box.getSize(new THREE.Vector3()).toArray()) * 1.6;
      const quad = new THREE.BufferGeometry();
      const corners = [
        [c[0] - e1[0] * size / 2 - e2[0] * size / 2, c[1] - e1[1] * size / 2 - e2[1] * size / 2, c[2] - e1[2] * size / 2 - e2[2] * size / 2],
        [c[0] + e1[0] * size / 2 - e2[0] * size / 2, c[1] + e1[1] * size / 2 - e2[1] * size / 2, c[2] + e1[2] * size / 2 - e2[2] * size / 2],
        [c[0] + e1[0] * size / 2 + e2[0] * size / 2, c[1] + e1[1] * size / 2 + e2[1] * size / 2, c[2] + e1[2] * size / 2 + e2[2] * size / 2],
        [c[0] - e1[0] * size / 2 + e2[0] * size / 2, c[1] - e1[1] * size / 2 + e2[1] * size / 2, c[2] - e1[2] * size / 2 + e2[2] * size / 2],
      ].flat();
      quad.setAttribute('position', new THREE.Float32BufferAttribute(corners, 3));
      quad.setIndex([0, 1, 2, 0, 2, 3]);
      group.add(new THREE.Mesh(
        quad,
        new THREE.MeshBasicMaterial({ color: COL_PLANE, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false }),
      ));
      const linePos = [corners[0], corners[1], corners[2], corners[3], corners[0], corners[1], corners[1], corners[2], corners[2], corners[3], corners[3], corners[0]];
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
      group.add(new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: COL_PLANE })));
      // 保留侧法向箭头（+n）
      const arrow = new THREE.ArrowHelper(
        new THREE.Vector3(...n),
        new THREE.Vector3(...c),
        size * 0.45,
        COL_PLANE.getHex(), size * 0.08, size * 0.05,
      );
      group.add(arrow);
    }
  }, [previewMesh, previewPlane, mesh]);

  return <div ref={mountRef} className="viewport" data-mode={mode} />;
}
