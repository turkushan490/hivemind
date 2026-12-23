// R157: the real 3D view of a model made in the chat (three.js, drag to turn, wheel or pinch to zoom, touch works).
// R159: it opens STL, GLB, OBJ and 3MF (three's own loaders, all in THIS lazy chunk), shows the model in its own
// coordinates (Z-up, mm, front = -Y: the axes and the scale are checked against the card's box), has Front / Side / Top /
// Reset, switches between versions, and has small paint tools: Turn, Brush, Fill, Erase in Red ("Wrong / remove") or
// Green ("Add / fill / make higher"), a brush size, Undo (and Ctrl+Z while the view has focus) and Clear. Paint goes on a
// finer copy of the mesh (the files are never changed); "Use these marks" turns it into regions computed in code
// (meshGeom.ts) plus one picture of the current view for the message. Closing frees everything (the WebGL context too).
import type { MarkRegion, Model3dMarks } from '@hivemind/shared';
import { brushSpot, fillMesh, fineAdjacency, fitAxes, floodFill, MARK_MEANING, MARKS_MAX_REGIONS, paintRegions, subdivide, type FillMesh, type FineAdjacency, type FineMesh } from '@hivemind/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { fileUrl } from '../components/AnswerView';
import { cardBoxMm, hasPaint, paintOf, UNDO_MAX, VIEW_3D_MAX_BYTES, view3dFormat, type View3dFormat, type View3dTarget } from './model3dView';

/** The paint mesh: about 1/80 of the largest size, at most this many triangles. */
const FINE_DIVISIONS = 80;
const FINE_MAX = 150_000;
/** Models with more triangles are shown, but not painted. */
const PAINT_MAX_TRIS = 2_000_000;
const PAINT_RGB: Record<number, [number, number, number]> = { 1: [0.94, 0.22, 0.22], 2: [0.15, 0.78, 0.38] };
const SNAPSHOT_MAX = 1024;

export type Tool = 'turn' | 'brush' | 'fill' | 'erase';
type Ink = 1 | 2;

function freeObject(root: THREE.Object3D) {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
      m.dispose();
    }
  });
}

class TooBig extends Error {}
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MB`;
const tooBigText = (n: number) => `this file is ${mb(n)}: too big to open in the browser (at most ${mb(VIEW_3D_MAX_BYTES)}). Download it instead`;

async function loadFile(url: string, format: View3dFormat, signal: AbortSignal): Promise<THREE.Object3D> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`the file could not be fetched (HTTP ${res.status})`);
  const n = Number(res.headers.get('content-length') || 0);
  if (n > VIEW_3D_MAX_BYTES) throw new TooBig(String(n));
  const buf = await res.arrayBuffer();
  if (buf.byteLength > VIEW_3D_MAX_BYTES) throw new TooBig(String(buf.byteLength));
  if (format === 'glb' || format === 'gltf') return (await new GLTFLoader().parseAsync(buf, '')).scene;
  if (format === 'stl') return new THREE.Mesh(new STLLoader().parse(buf), new THREE.MeshStandardMaterial({ color: 0xa8b3c2, roughness: 0.6 }));
  if (format === 'obj') return new OBJLoader().parse(new TextDecoder().decode(buf));
  return new ThreeMFLoader().parse(buf);
}

/** Every triangle of the model in model coordinates, with its part and colour. */
interface Solid {
  pos: Float32Array;
  nrm: Float32Array;
  idx: Uint32Array;
  /** Per triangle: index into partNames, and its colour. */
  part: Uint16Array;
  partNames: string[];
  rgb: Float32Array;
  /** The triangles as 9 numbers each (rays for "inside"). */
  tris: Float32Array;
}

/** A useful part name: the mesh's or its nearest named parent's (not three's or a loader's own names). */
function partName(o: THREE.Object3D | null, stop: THREE.Object3D): string {
  for (let x = o; x && x !== stop; x = x.parent) {
    const n = (x.name || '').trim();
    if (n && !/^(?:scene|root|mesh|node|object|group|auxscene)?[\s_.-]*\d*$/i.test(n)) return n.replace(/[_.]\d+$/, '').slice(0, 60);
  }
  return '';
}

function collect(root: THREE.Object3D): Solid {
  const pos: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  const part: number[] = [];
  const rgb: number[] = [];
  const names: string[] = [];
  const nameIx = (n: string) => {
    const i = names.indexOf(n);
    if (i >= 0) return i;
    names.push(n);
    return names.length - 1;
  };
  const v = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  const im = new THREE.Matrix4();
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry?.attributes?.position) return;
    const g = mesh.geometry;
    if (!g.attributes.normal) g.computeVertexNormals();
    const P = g.attributes.position;
    const N = g.attributes.normal;
    const index = g.index;
    const triCount = Math.floor((index ? index.count : P.count) / 3);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const colorOf = (tri: number): number[] => {
      let m = mats[0];
      if (Array.isArray(mesh.material) && g.groups.length) {
        const grp = g.groups.find((x) => tri * 3 >= x.start && tri * 3 < x.start + x.count);
        m = mats[grp?.materialIndex ?? 0] ?? mats[0];
      }
      const c = (m as THREE.MeshStandardMaterial | undefined)?.color;
      return c ? [c.r, c.g, c.b] : [0.66, 0.7, 0.76];
    };
    const pName = nameIx(partName(mesh, root));
    const inst = (mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh) : undefined;
    for (let c = 0; c < (inst ? inst.count : 1); c++) {
      const m4 = mesh.matrixWorld.clone();
      if (inst) {
        inst.getMatrixAt(c, im);
        m4.multiply(im);
      }
      nm.getNormalMatrix(m4);
      const base = pos.length / 3;
      for (let i = 0; i < P.count; i++) {
        v.fromBufferAttribute(P, i).applyMatrix4(m4);
        pos.push(v.x, v.y, v.z);
        v.fromBufferAttribute(N, i).applyMatrix3(nm).normalize();
        nrm.push(v.x, v.y, v.z);
      }
      for (let t = 0; t < triCount; t++) {
        for (let k = 0; k < 3; k++) idx.push(base + (index ? index.getX(t * 3 + k) : t * 3 + k));
        part.push(pName);
        rgb.push(...colorOf(t));
      }
    }
  });
  const P32 = Float32Array.from(pos);
  const I32 = Uint32Array.from(idx);
  const tris = new Float32Array(I32.length * 3);
  for (let i = 0; i < I32.length; i++) tris.set(P32.subarray(I32[i] * 3, I32[i] * 3 + 3), i * 3);
  return { pos: P32, nrm: Float32Array.from(nrm), idx: I32, part: Uint16Array.from(part), partNames: names, rgb: Float32Array.from(rgb), tris };
}

/** An STL has no part names: the card's parts (boxes in mm) name the triangles inside them (the smallest box wins). */
function namePartsFromCard(s: Solid, target: View3dTarget) {
  if (s.partNames.some((n) => n)) return;
  const parts = (target.card?.parts ?? []).filter((p) => Array.isArray(p.min) && Array.isArray(p.max));
  if (!parts.length) return;
  const vol = (p: (typeof parts)[number]) => (p.max![0] - p.min![0]) * (p.max![1] - p.min![1]) * (p.max![2] - p.min![2]);
  const byVol = [...parts].sort((a, b) => vol(a) - vol(b));
  s.partNames = ['', ...byVol.map((p) => p.name)];
  const pad = 0.5;
  for (let t = 0; t < s.part.length; t++) {
    const c = [0, 1, 2].map((k) => (s.tris[t * 9 + k] + s.tris[t * 9 + 3 + k] + s.tris[t * 9 + 6 + k]) / 3);
    s.part[t] = byVol.findIndex((p) => c.every((x, k) => x >= p.min![k] - pad && x <= p.max![k] + pad)) + 1;
  }
}

interface ViewerApi {
  tool(t: Tool): void;
  color(c: Ink): void;
  size(frac: number): void;
  undo(): void;
  clear(): void;
  view(v: 'front' | 'side' | 'top' | 'reset'): void;
  marks(): { regions: MarkRegion[]; dropped: number; snapshot: string } | undefined;
}

export default function Model3dViewer({
  target,
  versions,
  onClose,
  onMarks,
}: {
  target: View3dTarget;
  /** "v1 | v2 | v3": the versions of this model the view can switch to. */
  versions?: { version: number; open: () => void }[];
  onClose: () => void;
  onMarks: (m: Model3dMarks, snapshot: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const api = useRef<ViewerApi | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [why, setWhy] = useState('');
  const [tool, setTool] = useState<Tool>('turn');
  const [ink, setInk] = useState<Ink>(1);
  const [size, setSize] = useState(0.04);
  const [painted, setPainted] = useState(0);
  const [canPaint, setCanPaint] = useState(true);
  const [preparing, setPreparing] = useState(false);
  const [note, setNote] = useState('');
  const format = view3dFormat(target.path) ?? 'glb';
  const title = target.card ? `${target.card.name} v${target.card.version}` : target.name;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ctl = new AbortController();
    let gone = false;
    let frame = 0;
    let renderer: THREE.WebGLRenderer;
    setState('loading');
    setTool('turn');
    setPainted(0);
    setCanPaint(true);
    setNote('');
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    } catch (e) {
      setWhy((e as Error).message || 'WebGL is not available');
      setState('error');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x0d1117);
    const cv = renderer.domElement;
    cv.style.touchAction = 'none';
    cv.style.display = 'block';
    el.appendChild(cv);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1e7);
    // The model's own coordinates: Z is up.
    camera.up.set(0, 0, 1);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x30363d, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(1, -2, 3);
    scene.add(sun);
    const controls = new OrbitControls(camera, cv);
    controls.enableDamping = true;
    const resize = () => {
      const w = el.clientWidth || 320;
      const h = el.clientHeight || 320;
      renderer.setSize(w, h, false);
      cv.style.width = '100%';
      cv.style.height = '100%';
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(el);

    // File → model coordinates in one group: everything in the scene is then Z-up, in mm.
    const world = new THREE.Group();
    world.matrixAutoUpdate = false;
    scene.add(world);
    let loaded: THREE.Object3D | undefined;
    let solid: Solid | undefined;
    let mid = new THREE.Vector3();
    let radius = 1;
    let diag = 1;
    // The paint mesh: made the first time a paint tool is picked (or at once when this file has paint already).
    let fine: FineMesh | undefined;
    let adj: FineAdjacency | undefined;
    let fills: FillMesh | undefined;
    let srcStart: Uint32Array | undefined;
    let srcList: Uint32Array | undefined;
    let paintMesh: THREE.Mesh | undefined;
    let colors: Uint8Array | undefined;
    let undo: Uint8Array[] = [];
    let mode: Tool = 'turn';
    let ink: Ink = 1;
    let brush = 0.04;

    const setView = (v: 'front' | 'side' | 'top' | 'reset') => {
      // Front looks at the -Y side (as Sculta's front view), Side at +X, Top down the Z axis.
      const dir = v === 'front' ? new THREE.Vector3(0, -1, 0) : v === 'side' ? new THREE.Vector3(1, 0, 0) : v === 'top' ? new THREE.Vector3(0, -0.001, 1) : new THREE.Vector3(0.9, -1, 0.65);
      const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
      camera.position.copy(mid).add(dir.normalize().multiplyScalar(dist * 1.1));
      controls.target.copy(mid);
      controls.update();
    };

    const recolor = (from = 0, to = fine ? fine.count - 1 : -1) => {
      if (!fine || !paintMesh || !colors || !solid || to < from) return;
      const attr = paintMesh.geometry.getAttribute('color') as THREE.BufferAttribute;
      const a = attr.array as Float32Array;
      for (let f = from; f <= to; f++) {
        const c = colors[f];
        const s = fine.src[f];
        const rgb = c ? PAINT_RGB[c] : [solid.rgb[s * 3], solid.rgb[s * 3 + 1], solid.rgb[s * 3 + 2]];
        for (let k = 0; k < 3; k++) a.set(rgb, f * 9 + k * 3);
      }
      attr.clearUpdateRanges();
      attr.addUpdateRange(from * 9, (to - from + 1) * 9);
      attr.needsUpdate = true;
    };
    const countPainted = () => setPainted(colors ? colors.reduce((n, c) => n + (c ? 1 : 0), 0) : 0);

    const ensurePaint = (): boolean => {
      if (paintMesh) return true;
      if (!solid || !loaded) return false;
      const t0 = solid.idx.length / 3;
      if (t0 > PAINT_MAX_TRIS) return false;
      const s = new THREE.Box3().setFromObject(world).getSize(new THREE.Vector3());
      fine = subdivide(solid.pos, solid.idx, { target: Math.max(s.x, s.y, s.z) / FINE_DIVISIONS, maxTris: FINE_MAX, nrm: solid.nrm });
      adj = fineAdjacency(fine);
      fills = fillMesh(solid.pos, solid.idx);
      // Original triangle → its small triangles (the fill works on the original faces).
      srcStart = new Uint32Array(t0 + 1);
      for (let f = 0; f < fine.count; f++) srcStart[fine.src[f] + 1]++;
      for (let i = 0; i < t0; i++) srcStart[i + 1] += srcStart[i];
      srcList = new Uint32Array(fine.count);
      const at = srcStart.slice(0, t0);
      for (let f = 0; f < fine.count; f++) srcList[at[fine.src[f]]++] = f;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(fine.pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(fine.nrm, 3));
      g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(fine.count * 9), 3));
      g.computeBoundingSphere();
      g.computeBoundingBox();
      paintMesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.65, metalness: 0.05 }));
      scene.add(paintMesh);
      loaded.visible = false;
      const p = paintOf(target.path, fine.count);
      colors = p.colors;
      undo = p.undo;
      recolor();
      countPainted();
      return true;
    };

    // ---- Painting ----
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const hitAt = (x: number, y: number) => {
      if (!paintMesh) return undefined;
      const r = cv.getBoundingClientRect();
      ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObject(paintMesh, false)[0];
      return hit && typeof hit.faceIndex === 'number' ? { f: hit.faceIndex, p: hit.point } : undefined;
    };
    const remember = () => {
      if (!colors) return;
      undo.push(colors.slice());
      if (undo.length > UNDO_MAX) undo.shift();
    };
    const dab = (x: number, y: number) => {
      const h = hitAt(x, y);
      if (!h || !fine || !adj || !colors) return;
      // The first surface under the pointer, grown over the surface, only what faces the eye: never the back side.
      const spot = brushSpot(fine, adj, h.f, [h.p.x, h.p.y, h.p.z], Math.max(brush * diag, 1e-6), [camera.position.x, camera.position.y, camera.position.z]);
      const value = mode === 'erase' ? 0 : ink;
      let lo = Infinity;
      let hi = -Infinity;
      for (const f of spot)
        if (colors[f] !== value) {
          colors[f] = value;
          lo = Math.min(lo, f);
          hi = Math.max(hi, f);
        }
      if (hi >= lo) recolor(lo, hi);
    };
    const fillAt = (x: number, y: number) => {
      const h = hitAt(x, y);
      if (!h || !fine || !fills || !colors || !srcStart || !srcList) return;
      remember();
      for (const s of floodFill(fills, fine.src[h.f], 30)) for (let k = srcStart[s]; k < srcStart[s + 1]; k++) colors[srcList[k]] = ink;
      recolor();
      countPainted();
    };

    const touches = new Set<number>();
    let stroke: { id: number; at: number; x: number; y: number; moved: boolean } | undefined;
    let pending: { x: number; y: number } | undefined;
    /** The stroke since the last dab, without gaps: a fast drag gives only a few pointer events. */
    let dabbed: { x: number; y: number } | undefined;
    const paintTo = (to: { x: number; y: number }) => {
      const from = dabbed ?? to;
      const steps = Math.min(40, Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 6)));
      for (let i = 1; i <= steps; i++) dab(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
      dabbed = to;
    };
    const down = (e: PointerEvent) => {
      if (e.pointerType === 'touch') touches.add(e.pointerId);
      if (mode === 'turn' || (!paintMesh && !ensurePaint())) return;
      // Two fingers turn and zoom: a stroke the first finger just began is taken back.
      if (touches.size > 1) {
        if (stroke && Date.now() - stroke.at < 300 && mode !== 'fill' && undo.length && colors) {
          colors.set(undo.pop()!);
          recolor();
        }
        stroke = undefined;
        pending = undefined;
        return;
      }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      stroke = { id: e.pointerId, at: Date.now(), x: e.clientX, y: e.clientY, moved: false };
      if (mode === 'brush' || mode === 'erase') {
        remember();
        dabbed = undefined;
        paintTo({ x: e.clientX, y: e.clientY });
      }
    };
    const move = (e: PointerEvent) => {
      if (!stroke || e.pointerId !== stroke.id || touches.size > 1) return;
      if (Math.hypot(e.clientX - stroke.x, e.clientY - stroke.y) > 6) stroke.moved = true;
      if (mode === 'brush' || mode === 'erase') pending = { x: e.clientX, y: e.clientY };
    };
    const up = (e: PointerEvent) => {
      touches.delete(e.pointerId);
      if (!stroke || e.pointerId !== stroke.id) return;
      if (pending) paintTo(pending);
      pending = undefined;
      if (mode === 'fill' && !stroke.moved) fillAt(e.clientX, e.clientY);
      stroke = undefined;
      countPainted();
    };
    const cancel = (e: PointerEvent) => {
      touches.delete(e.pointerId);
      if (stroke?.id === e.pointerId) stroke = undefined;
    };
    const noMenu = (e: Event) => e.preventDefault();
    cv.addEventListener('pointerdown', down);
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', cancel);
    cv.addEventListener('contextmenu', noMenu);

    const applyMode = () => {
      const turn = mode === 'turn';
      // Paint: left drag / one finger paints; right drag / two fingers turn and zoom; the wheel always zooms.
      controls.mouseButtons = { LEFT: turn ? THREE.MOUSE.ROTATE : null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: turn ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE };
      controls.touches = { ONE: turn ? THREE.TOUCH.ROTATE : null, TWO: THREE.TOUCH.DOLLY_ROTATE };
      cv.style.cursor = turn ? 'grab' : 'crosshair';
    };
    applyMode();

    api.current = {
      tool(t) {
        // At once, so the first drag never turns the model while the paint layer is still being made.
        mode = t;
        applyMode();
        if (t !== 'turn' && !paintMesh) {
          setPreparing(true);
          // Let "Preparing…" show before the work.
          setTimeout(() => {
            if (gone) return;
            const ok = ensurePaint();
            setPreparing(false);
            if (!ok) {
              setCanPaint(false);
              setTool('turn');
            }
          }, 30);
        }
      },
      color(c) {
        ink = c;
      },
      size(f) {
        brush = f;
      },
      undo() {
        if (!colors || !undo.length) return;
        colors.set(undo.pop()!);
        recolor();
        countPainted();
      },
      clear() {
        if (!colors) return;
        remember();
        colors.fill(0);
        recolor();
        countPainted();
      },
      view: setView,
      marks() {
        if (!fine || !adj || !colors || !solid) return undefined;
        const s = solid;
        const all = paintRegions(fine, adj, colors, { partOf: (src) => s.partNames[s.part[src]] || undefined, solid: s.tris, maxRegions: 1000, points: 60 });
        const regions: MarkRegion[] = all.slice(0, MARKS_MAX_REGIONS).map((r) => ({ ...r, color: r.color === 1 ? 'red' : 'green' }));
        // One picture of the painted model as the user sees it now (at most 1024 px on the long side).
        controls.update();
        renderer.render(scene, camera);
        const k = Math.min(1, SNAPSHOT_MAX / Math.max(cv.width, cv.height, 1));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(cv.width * k));
        c.height = Math.max(1, Math.round(cv.height * k));
        c.getContext('2d')?.drawImage(cv, 0, 0, c.width, c.height);
        return { regions, dropped: Math.max(0, all.length - MARKS_MAX_REGIONS), snapshot: c.toDataURL('image/png') };
      },
    };

    if (target.bytes && target.bytes > VIEW_3D_MAX_BYTES) {
      setWhy(tooBigText(target.bytes));
      setState('error');
    } else
      loadFile(fileUrl(target.path, false), format, ctl.signal)
        .then((obj) => {
          if (gone) return freeObject(obj);
          obj.updateMatrixWorld(true);
          const fb = new THREE.Box3().setFromObject(obj);
          if (fb.isEmpty()) throw new Error('it has no triangles');
          // Which axis is up and the unit: checked against the card's box (Sculta: Z-up, mm), else the format's own.
          const af = fitAxes({ min: fb.min.toArray(), max: fb.max.toArray() }, format, cardBoxMm(target.card));
          const k = af.scale;
          world.matrix.copy(af.up === 'y' ? new THREE.Matrix4().set(k, 0, 0, 0, 0, 0, -k, 0, 0, k, 0, 0, 0, 0, 0, 1) : new THREE.Matrix4().makeScale(k, k, k));
          world.add(obj);
          world.updateMatrixWorld(true);
          loaded = obj;
          solid = collect(world);
          namePartsFromCard(solid, target);
          if (!solid.idx.length) throw new Error('it has no triangles');
          if (solid.idx.length / 3 > PAINT_MAX_TRIS) {
            setCanPaint(false);
            setNote(`${Math.round(solid.idx.length / 3).toLocaleString()} triangles: too many to paint here. You can still turn it around.`);
          }
          const bb = new THREE.Box3().setFromObject(world);
          mid = bb.getCenter(new THREE.Vector3());
          diag = bb.getSize(new THREE.Vector3()).length() || 1;
          radius = Math.max(diag / 2, 1e-3);
          const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
          camera.near = dist / 200;
          camera.far = dist * 200;
          camera.updateProjectionMatrix();
          controls.minDistance = radius * 0.05;
          controls.maxDistance = dist * 8;
          setView('reset');
          // Paint from before (the view was closed and opened again): shown at once.
          if (hasPaint(target.path)) ensurePaint();
          setState('ready');
        })
        .catch((e: unknown) => {
          if (gone || (e as Error)?.name === 'AbortError') return;
          setWhy(e instanceof TooBig ? tooBigText(Number(e.message)) : `this ${format.toUpperCase()} file could not be read (${(e as Error)?.message || 'unknown error'}): it may be broken. You can still download it`);
          setState('error');
        });

    let last = 0;
    const loop = (t: number) => {
      frame = requestAnimationFrame(loop);
      // At most one brush dab per frame (a fast drag does not pile up work).
      if (pending && t - last > 12) {
        paintTo(pending);
        pending = undefined;
        last = t;
      }
      controls.update();
      renderer.render(scene, camera);
    };
    frame = requestAnimationFrame(loop);
    return () => {
      gone = true;
      ctl.abort();
      api.current = null;
      cancelAnimationFrame(frame);
      ro.disconnect();
      cv.removeEventListener('pointerdown', down);
      cv.removeEventListener('pointermove', move);
      cv.removeEventListener('pointerup', up);
      cv.removeEventListener('pointercancel', cancel);
      cv.removeEventListener('contextmenu', noMenu);
      controls.dispose();
      freeObject(scene);
      renderer.dispose();
      renderer.forceContextLoss();
      cv.remove();
    };
    // The paint lives in the store (per file), so a re-render never starts this again; only another file does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.path]);

  // The chosen tool, colour and size go to the scene.
  useEffect(() => api.current?.tool(tool), [tool, state]);
  useEffect(() => api.current?.color(ink), [ink, state]);
  useEffect(() => api.current?.size(size), [size, state]);
  useEffect(() => {
    if (state === 'ready') wrap.current?.focus({ preventScroll: true });
  }, [state]);

  const useMarks = useCallback(() => {
    const m = api.current?.marks();
    if (!m || !m.regions.length) {
      setNote('Paint something first: red where it is wrong, green where something should be added or higher.');
      return;
    }
    const c = target.card;
    onMarks({ path: target.path, label: title, ...(c && { model: c.name, version: c.version }), regions: m.regions }, m.snapshot);
    if (m.dropped) setNote(`Only the ${MARKS_MAX_REGIONS} largest marks go with the message (${m.dropped} small ones were left out).`);
  }, [onMarks, target, title]);

  const btn = 'min-h-11 min-w-11 rounded-md border px-2.5 text-sm';
  const off = 'border-[#30363d] text-slate-300 hover:bg-[#21262d]';
  const on = 'border-indigo-400 bg-indigo-500/25 text-indigo-50';
  const tools: { id: Tool; label: string; icon: string; hint: string }[] = [
    { id: 'turn', label: 'Turn', icon: '⟳', hint: 'Turn: drag to turn, wheel or pinch to zoom' },
    { id: 'brush', label: 'Brush', icon: '🖌', hint: 'Brush: paint a spot' },
    { id: 'fill', label: 'Fill', icon: '🪣', hint: 'Fill: colour the whole surface you tap (one side, or a round wall), never round a sharp edge' },
    { id: 'erase', label: 'Erase', icon: '⌫', hint: 'Erase: take paint away' },
  ];
  const painting = tool !== 'turn';
  return (
    <div
      ref={wrap}
      tabIndex={0}
      className="flex h-full min-h-0 flex-col gap-2 outline-none"
      data-testid="model3d-viewer"
      aria-label={`3D view of ${title}`}
      onKeyDown={(e) => {
        // Ctrl+Z only while the 3D view has focus (the message box keeps its own undo).
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          api.current?.undo();
        } else if (e.key === 'Escape') onClose();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">🧊 {title}</span>
        {versions && versions.length > 1 && (
          <span className="flex flex-wrap items-center gap-1" role="group" aria-label="Versions">
            {versions.map((v) => {
              const here = v.version === target.card?.version;
              return (
                <button key={v.version} type="button" className={`${btn} ${here ? on : off}`} aria-pressed={here} aria-label={`Show version ${v.version}`} onClick={v.open}>
                  v{v.version}
                </button>
              );
            })}
          </span>
        )}
        <button type="button" className={`${btn} ${off}`} onClick={onClose} aria-label="Close the 3D view">
          ✕ Close
        </button>
      </div>
      <div
        className="relative min-h-[14rem] flex-1 overflow-hidden rounded-md border border-[#30363d] bg-[#0d1117]"
        ref={box}
        role="img"
        aria-label={`3D model ${title}. ${painting ? 'One finger or left drag paints; two fingers or right drag turn and zoom; the wheel zooms.' : 'Drag to turn, scroll or pinch to zoom.'}`}
      >
        {state !== 'ready' && <div className="absolute inset-0 flex items-center justify-center p-3 text-center text-sm text-slate-400">{state === 'loading' ? 'Loading the 3D view…' : `The 3D view could not open: ${why}.`}</div>}
        {preparing && <div className="absolute inset-x-0 top-2 text-center text-xs text-slate-300">Preparing the model for paint…</div>}
      </div>
      {state === 'ready' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="3D view tools">
            {tools.map((t) => (
              <button key={t.id} type="button" disabled={t.id !== 'turn' && !canPaint} className={`${btn} ${tool === t.id ? on : off} disabled:opacity-40`} aria-pressed={tool === t.id} aria-label={t.hint} title={t.hint} onClick={() => setTool(t.id)}>
                {t.icon} {t.label}
              </button>
            ))}
            <span className="mx-1 h-6 w-px bg-[#30363d]" aria-hidden />
            {([1, 2] as const).map((c) => {
              const name = c === 1 ? 'red' : 'green';
              return (
                <button
                  key={c}
                  type="button"
                  disabled={!canPaint}
                  className={`${btn} ${ink === c ? (c === 1 ? 'border-red-400 bg-red-500/25 text-red-50' : 'border-emerald-400 bg-emerald-500/25 text-emerald-50') : off} disabled:opacity-40`}
                  aria-pressed={ink === c}
                  aria-label={`${c === 1 ? 'Red' : 'Green'}: ${MARK_MEANING[name]}`}
                  onClick={() => {
                    setInk(c);
                    if (tool === 'turn' || tool === 'erase') setTool('brush');
                  }}
                >
                  <span className={`mr-1 inline-block h-3 w-3 rounded-full ${c === 1 ? 'bg-red-500' : 'bg-emerald-500'}`} aria-hidden />
                  {c === 1 ? 'Red' : 'Green'}: {MARK_MEANING[name]}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <label className="flex min-h-11 items-center gap-2 text-xs text-slate-400">
              Brush size
              <input type="range" min={0.01} max={0.15} step={0.005} value={size} onChange={(e) => setSize(Number(e.target.value))} aria-label="Brush size" className="w-28" />
            </label>
            <button type="button" className={`${btn} ${off}`} aria-label="Undo the last paint (Ctrl+Z)" title="Undo (Ctrl+Z)" onClick={() => api.current?.undo()}>
              ↶ Undo
            </button>
            <button type="button" className={`${btn} ${off} disabled:opacity-40`} aria-label="Clear all paint" onClick={() => api.current?.clear()} disabled={!painted}>
              Clear
            </button>
            <span className="mx-1 h-6 w-px bg-[#30363d]" aria-hidden />
            {(['front', 'side', 'top', 'reset'] as const).map((v) => {
              const label = v === 'reset' ? 'Reset' : `${v[0].toUpperCase()}${v.slice(1)}`;
              return (
                <button key={v} type="button" className={`${btn} ${off}`} aria-label={v === 'reset' ? 'Reset the view' : `${label} view`} onClick={() => api.current?.view(v)}>
                  {label}
                </button>
              );
            })}
            <button type="button" className={`${btn} ml-auto border-indigo-500/60 bg-indigo-600/30 font-medium text-indigo-50 hover:bg-indigo-600/50 disabled:opacity-40`} disabled={!painted} onClick={useMarks}>
              ✓ Use these marks
            </button>
          </div>
          <p className="text-[11px] text-slate-500">
            {painting ? 'One finger or left drag paints · two fingers or right drag turn and zoom · the wheel zooms.' : 'Drag to turn · scroll or pinch to zoom · right-drag or two fingers to move.'} Red = wrong / remove, green = add / fill / make higher. The files
            are never changed.
          </p>
          {note && <p className="text-xs text-amber-300/90">{note}</p>}
        </div>
      )}
      {state === 'error' && note && <p className="text-xs text-amber-300/90">{note}</p>}
    </div>
  );
}
