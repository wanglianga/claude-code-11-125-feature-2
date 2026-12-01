import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Mesh, Vec3, len, norm, serializeMesh } from './mesh/types';
import { History, Selection, restoreSnapshot, snapshotOf } from './mesh/history';
import { OpResult, extrudeFaces, moveVertex } from './mesh/ops';
import { CutPlane, cutMesh } from './mesh/cut';
import { adjacencyStats, buildEdgeMap } from './mesh/validate';
import { exportOBJ, importOBJ } from './mesh/obj';
import { TEMPLATES } from './mesh/templates';
import { Viewport, PickMode } from './ui/Viewport';
import { ProjectRecord, deleteProject, listProjects, recordToMesh, saveProject } from './store/db';

interface LogEntry {
  id: number;
  kind: 'ok' | 'err' | 'info';
  text: string;
}

let logId = 1;

export default function App() {
  const [mesh, setMesh] = useState<Mesh>(() => TEMPLATES[2].make()); // 默认细分方盒 2×2
  const [selection, setSelection] = useState<Selection>({ vertices: [], faces: [] });
  const [mode, setMode] = useState<PickMode>('face');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [distance, setDistance] = useState('0.3');
  const [moveXYZ, setMoveXYZ] = useState({ x: '', y: '', z: '' });
  const [cutN, setCutN] = useState({ x: '0', y: '1', z: '0' });
  const [cutD, setCutD] = useState('0');
  /** 未提交预览：独立于正式 mesh 存在，只有「确认剖切」才经 commit 落到正式模型。 */
  const [preview, setPreview] = useState<{ mesh: Mesh; plane: CutPlane } | null>(null);
  /** 预览代数令牌：参数变更/取消/确认即作废，晚到的旧预览结果必须丢弃。 */
  const cutToken = useRef(0);
  const [projectName, setProjectName] = useState('未命名工程');
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [fitSignal, setFitSignal] = useState(0);
  const [histVer, setHistVer] = useState(0);
  const historyRef = useRef(new History());
  const fileRef = useRef<HTMLInputElement>(null);

  const log = useCallback((kind: LogEntry['kind'], text: string) => {
    setLogs((ls) => [...ls.slice(-199), { id: logId++, kind, text }]);
  }, []);

  // 初始校验日志（StrictMode 双挂载下只记一次）
  const initLogged = useRef(false);
  useEffect(() => {
    if (initLogged.current) return;
    initLogged.current = true;
    const stats = adjacencyStats(buildEdgeMap(mesh));
    log('info', `已载入「细分方盒 2×2」：邻接重建 ${stats.edgeCount} 条边（共享 ${stats.sharedEdgeCount}，边界 ${stats.boundaryEdgeCount}）`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stats = useMemo(() => adjacencyStats(buildEdgeMap(mesh)), [mesh]);

  /** 统一的操作提交入口：成功才替换模型并记录历史，失败保持旧模型并逐条报告。 */
  const commit = useCallback(
    (label: string, r: OpResult) => {
      if (r.ok) {
        historyRef.current.push(mesh, selection, label);
        setMesh(r.mesh);
        setSelection(r.newSelection);
        setHistVer((v) => v + 1);
        log('ok', `${label} ✓ ${r.log.detail}｜邻接重建：${r.log.edgesRebuilt} 边（共享 ${r.log.sharedEdges}，边界 ${r.log.boundaryEdges}）`);
      } else {
        if (r.log) log('info', `${label} 前置工作量：邻接重建 ${r.log.edgesRebuilt} 边`);
        for (const is of r.issues) log('err', `${label} 失败，保持旧模型：${is.message}`);
      }
    },
    [mesh, selection, log],
  );

  const loadTemplate = useCallback(
    (key: string) => {
      const t = TEMPLATES.find((t) => t.key === key)!;
      const m = t.make();
      historyRef.current.clear();
      setMesh(m);
      setSelection({ vertices: [], faces: [] });
      setFitSignal((v) => v + 1);
      setHistVer((v) => v + 1);
      const s = adjacencyStats(buildEdgeMap(m));
      log('info', `载入模板「${t.name}」：${m.vertices.size} 顶点 / ${m.faces.size} 面；邻接重建 ${s.edgeCount} 边`);
    },
    [log],
  );

  // ---------- 选择 ----------
  const onPick = useCallback(
    (kind: PickMode, id: number, additive: boolean) => {
      setSelection((sel) => {
        if (kind === 'vertex') {
          const has = sel.vertices.includes(id);
          const vertices = additive ? (has ? sel.vertices.filter((v) => v !== id) : [...sel.vertices, id]) : [id];
          return { vertices, faces: [] };
        }
        const has = sel.faces.includes(id);
        const faces = additive ? (has ? sel.faces.filter((f) => f !== id) : [...sel.faces, id]) : [id];
        return { vertices: [], faces };
      });
    },
    [],
  );
  const clearSelection = useCallback(() => setSelection({ vertices: [], faces: [] }), []);

  // ---------- 移动顶点 ----------
  const singleVertex = selection.vertices.length === 1 ? selection.vertices[0] : null;
  useEffect(() => {
    if (singleVertex !== null) {
      const v = mesh.vertices.get(singleVertex);
      if (v) setMoveXYZ({ x: String(v.p[0]), y: String(v.p[1]), z: String(v.p[2]) });
    }
  }, [singleVertex, mesh]);

  const applyMove = () => {
    if (singleVertex === null) return;
    const x = Number(moveXYZ.x), y = Number(moveXYZ.y), z = Number(moveXYZ.z);
    commit(`移动顶点 ${singleVertex}`, moveVertex(mesh, singleVertex, [x, y, z]));
  };

  // ---------- 挤出 ----------
  const applyExtrude = () => {
    const d = Number(distance);
    commit(`挤出 ${selection.faces.length} 面`, extrudeFaces(mesh, { faceIds: selection.faces, distance: d }));
  };

  // ---------- 平面剖切（未提交预览 → 确认才生成新模型） ----------
  const [cutError, setCutError] = useState('');
  const invalidatePreview = useCallback(() => {
    cutToken.current++;
    setPreview(null);
  }, []);

  // 正式模型一旦被替换（撤销/重做/导入/加载/换模板等），旧预览立即作废，杜绝半切残留
  useEffect(() => { invalidatePreview(); }, [mesh, invalidatePreview]);

  const parseCutPlane = useCallback((): CutPlane | null => {
    const n: Vec3 = [Number(cutN.x), Number(cutN.y), Number(cutN.z)];
    const d = Number(cutD);
    if (!n.every(Number.isFinite) || !Number.isFinite(d) || len(n) === 0) return null;
    return { n: norm(n), d };
  }, [cutN, cutD]);

  const previewCut = useCallback(() => {
    const plane = parseCutPlane();
    if (!plane) {
      invalidatePreview();
      setCutError('平面参数非法：法向须为非零有限向量，d 须为有限数');
      return;
    }
    const token = ++cutToken.current;
    setCutError('');
    // 异步计算以模拟「拖平面时连续重算」：只保留最新一代的结果，晚到的旧预览被令牌丢弃
    setTimeout(() => {
      const r = cutMesh(mesh, plane);
      if (cutToken.current !== token) return; // 已被更新参数/取消/确认作废
      if (!r.ok) {
        setPreview(null);
        setCutError(r.issues.map((i) => i.message).join('；'));
        return;
      }
      setPreview({ mesh: r.mesh, plane });
    }, 0);
  }, [mesh, parseCutPlane, invalidatePreview]);

  // 拖参数时的实时预览：预览一旦激活，后续 n/d 编辑防抖 250ms 自动重算（令牌丢弃晚到结果）
  const liveRef = useRef(false);
  liveRef.current = preview !== null;
  useEffect(() => {
    if (!liveRef.current) return;
    const t = setTimeout(() => previewCut(), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cutN, cutD]);

  const confirmCut = useCallback(() => {
    const plane = parseCutPlane();
    if (!plane) return;
    cutToken.current++;
    setPreview(null);
    commit('平面剖切', cutMesh(mesh, plane)); // 事务式提交：失败保持旧模型
  }, [mesh, parseCutPlane, commit]);

  const cancelCut = useCallback(() => {
    invalidatePreview();
    setCutError('');
  }, [invalidatePreview]);

  // ---------- 撤销/重做 ----------
  const undo = () => {
    const s = historyRef.current.undo(snapshotOf(mesh, selection, ''));
    if (!s) return;
    const r = restoreSnapshot(s);
    setMesh(r.mesh);
    setSelection(r.selection);
    setHistVer((v) => v + 1);
    log('info', `撤销 →「${s.label}」之前的状态（拓扑与选择已恢复）`);
  };
  const redo = () => {
    const s = historyRef.current.redo(snapshotOf(mesh, selection, ''));
    if (!s) return;
    const r = restoreSnapshot(s);
    setMesh(r.mesh);
    setSelection(r.selection);
    setHistVer((v) => v + 1);
    log('info', `重做 →「${s.label}」`);
  };

  // ---------- OBJ ----------
  const doExport = () => {
    const text = exportOBJ(mesh, projectName || 'model');
    const blob = new Blob([text], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${projectName || 'model'}.obj`;
    a.click();
    URL.revokeObjectURL(a.href);
    log('ok', `已导出 OBJ：${mesh.vertices.size} 顶点 / ${mesh.faces.size} 面（不含应用身份，重读后重新分配）`);
  };

  const doImport = async (file: File) => {
    const text = await file.text();
    const r = importOBJ(text);
    if (!r.ok) {
      for (const is of r.issues) log('err', `导入 ${file.name} 失败，保持旧模型：${is.message}`);
      return;
    }
    historyRef.current.push(mesh, selection, `导入 ${file.name}`);
    setMesh(r.mesh);
    setSelection({ vertices: [], faces: [] });
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    for (const w of r.warnings) log('info', `导入提示：${w}`);
    const s = adjacencyStats(buildEdgeMap(r.mesh));
    log('ok', `导入 ${file.name} ✓ 重新分配身份：${r.mesh.vertices.size} 顶点 / ${r.mesh.faces.size} 面；坐标与面邻接核对通过（${s.edgeCount} 边，边界 ${s.boundaryEdgeCount}）`);
  };

  // ---------- IndexedDB 工程 ----------
  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await listProjects());
    } catch (e) {
      log('err', `读取工程列表失败：${e}`);
    }
  }, [log]);
  useEffect(() => { refreshProjects(); }, [refreshProjects]);

  const doSave = async () => {
    try {
      const existing = projects.find((p) => p.name === projectName);
      const rec: ProjectRecord = {
        id: existing?.id,
        name: projectName || '未命名工程',
        updatedAt: Date.now(),
        mesh: serializeMesh(mesh),
        selection,
      };
      await saveProject(rec);
      await refreshProjects();
      log('ok', `工程「${rec.name}」已保存到 IndexedDB`);
    } catch (e) {
      log('err', `保存失败：${e}`);
    }
  };

  const doLoad = async (rec: ProjectRecord) => {
    const r = recordToMesh(rec);
    historyRef.current.push(mesh, selection, `加载工程 ${rec.name}`);
    setMesh(r.mesh);
    setSelection(r.selection);
    setProjectName(rec.name);
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    log('ok', `已加载工程「${rec.name}」：${r.mesh.vertices.size} 顶点 / ${r.mesh.faces.size} 面`);
  };

  const doDelete = async (id: number) => {
    await deleteProject(id);
    await refreshProjects();
    log('info', '已删除工程记录');
  };

  const selFaceIds = selection.faces.join(', ');
  const hist = historyRef.current;
  void histVer;

  return (
    <div className="app">
      <header>
        <h1>低面数建模工作台</h1>
        <div className="templates">
          {TEMPLATES.map((t) => (
            <button key={t.key} onClick={() => loadTemplate(t.key)}>{t.name}</button>
          ))}
        </div>
        <div className="spacer" />
        <button disabled={!hist.canUndo()} onClick={undo}>⟲ 撤销</button>
        <button disabled={!hist.canRedo()} onClick={redo}>⟳ 重做</button>
      </header>

      <main>
        <Viewport
          mesh={mesh}
          selection={selection}
          mode={mode}
          fitSignal={fitSignal}
          onPick={onPick}
          onClearSelection={clearSelection}
          previewMesh={preview?.mesh ?? null}
          previewPlane={preview?.plane ?? null}
        />

        <aside>
          <section>
            <h2>选择</h2>
            <div className="row">
              <button className={mode === 'face' ? 'active' : ''} onClick={() => setMode('face')}>面模式</button>
              <button className={mode === 'vertex' ? 'active' : ''} onClick={() => setMode('vertex')}>顶点模式</button>
              <button onClick={clearSelection}>清空选择</button>
            </div>
            <p className="hint">点击选择，Shift/Ctrl+点击加选；拖拽旋转，滚轮缩放，右键平移。</p>
            <p className="stat">
              网格：{mesh.vertices.size} 顶点 / {mesh.faces.size} 面 / {stats.edgeCount} 边
              （共享 {stats.sharedEdgeCount}，边界 {stats.boundaryEdgeCount}）
            </p>
            {selection.faces.length > 0 && <p className="stat">已选面：[{selFaceIds}]</p>}
            {selection.vertices.length > 0 && <p className="stat">已选顶点：[{selection.vertices.join(', ')}]</p>}
          </section>

          <section>
            <h2>移动顶点</h2>
            {singleVertex === null ? (
              <p className="hint">顶点模式下选择恰好 1 个顶点后可编辑坐标。</p>
            ) : (
              <>
                <div className="row xyz">
                  {(['x', 'y', 'z'] as const).map((k) => (
                    <label key={k}>
                      {k.toUpperCase()}
                      <input
                        value={moveXYZ[k]}
                        onChange={(e) => setMoveXYZ({ ...moveXYZ, [k]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
                <button onClick={applyMove}>应用新坐标（顶点 {singleVertex}）</button>
              </>
            )}
          </section>

          <section>
            <h2>挤出选区</h2>
            <div className="row">
              <label>
                法向距离
                <input value={distance} onChange={(e) => setDistance(e.target.value)} style={{ width: 90 }} />
              </label>
              <button disabled={selection.faces.length === 0} onClick={applyExtrude}>
                挤出 {selection.faces.length > 0 ? `${selection.faces.length} 面` : ''}
              </button>
            </div>
            <p className="hint">选区须连通、共面、朝向一致；只在选区外轮廓与孔洞边界补侧壁，内部共享边不生隔墙。负值向反方向挤出。</p>
          </section>

          <section>
            <h2>平面剖切（保留 n·p ≥ d 一侧）</h2>
            <div className="row xyz">
              {(['x', 'y', 'z'] as const).map((k) => (
                <label key={k}>
                  n{k.toUpperCase()}
                  <input
                    value={cutN[k]}
                    onChange={(e) => setCutN({ ...cutN, [k]: e.target.value })}
                  />
                </label>
              ))}
              <label>
                d
                <input value={cutD} onChange={(e) => setCutD(e.target.value)} style={{ flex: 1 }} />
              </label>
            </div>
            <div className="row">
              <button onClick={previewCut}>生成预览</button>
              <button className="primary" disabled={!preview} onClick={confirmCut}>确认剖切</button>
              <button disabled={!preview && !cutError} onClick={cancelCut}>取消</button>
            </div>
            {preview && <p className="stat ok-text">未提交预览（绿色）：确认才生成新模型；参数再编辑、取消、撤销或换模板都会作废。</p>}
            {cutError && <p className="hint err-text">{cutError}</p>}
            <p className="hint">
              保留法向 +n 一侧并封口，封口法线指向删除侧；切面过顶点、沿原边或与整面共面时拒绝并指出对象，不自动平移。
              可先载入「空心方管」「双闭合壳」验证通孔保留与多外环。
            </p>
          </section>

          <section>
            <h2>工程（IndexedDB）</h2>
            <div className="row">
              <input value={projectName} onChange={(e) => setProjectName(e.target.value)} style={{ flex: 1 }} />
              <button onClick={doSave}>保存</button>
            </div>
            <ul className="projects">
              {projects.map((p) => (
                <li key={p.id}>
                  <button className="link" onClick={() => doLoad(p)}>{p.name}</button>
                  <span className="hint">{new Date(p.updatedAt).toLocaleString()}</span>
                  <button className="link danger" onClick={() => doDelete(p.id!)}>删</button>
                </li>
              ))}
              {projects.length === 0 && <li className="hint">暂无已保存工程</li>}
            </ul>
          </section>

          <section>
            <h2>OBJ 导入 / 导出</h2>
            <div className="row">
              <button onClick={doExport}>导出 OBJ</button>
              <button onClick={() => fileRef.current?.click()}>导入 OBJ…</button>
              <input
                ref={fileRef}
                type="file"
                accept=".obj,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) doImport(f);
                  e.target.value = '';
                }}
              />
            </div>
            <p className="hint">OBJ 不含应用身份：重读后重新分配 id，并核对坐标与面邻接；非法面/三面共边/非平面四边面按行号报告。</p>
          </section>

          <section className="logsec">
            <h2>日志（邻接重建与校验）</h2>
            <div className="log">
              {logs.map((l) => (
                <div key={l.id} className={`logline ${l.kind}`}>{l.text}</div>
              ))}
            </div>
          </section>
        </aside>
      </main>
    </div>
  );
}
