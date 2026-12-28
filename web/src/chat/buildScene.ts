// R292: draws one moment of a build (step k, u of the way through it): a new part grows in and lights up, a moved part
// travels, a cutter turns red before it is gone, parts that melt fade into the new skin. Every moment can be drawn on its
// own, so the live view, the slider and the video use the same picture.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { bothBoxes, boxOf, scenesOf, type Box, type M34, type Scene, type Shape, type Shown, type Step } from './buildSteps';

const bytes = (b64: string) => {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
};

export function geometryOf(s: Shape): THREE.BufferGeometry {
  const q = new Uint16Array(bytes(s.p));
  const pos = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) pos[i] = s.lo[i % 3] + ((s.hi[i % 3] - s.lo[i % 3]) * q[i]) / 65535;
  const raw = bytes(s.i);
  const ix = s.big ? new Uint32Array(raw) : new Uint16Array(raw);
  const n = q.length / 3;
  for (let i = 0; i < ix.length; i++) if (ix[i] >= n) throw new Error('a shape is broken');
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(ix, 1));
  const flat = toCreasedNormals(g, 0.75);
  g.dispose();
  const col = new Float32Array(ix.length * 3);
  let at = 0;
  for (const [r, gr, b, count] of s.c) for (let k = 0; k < count * 3 && at < ix.length; k++, at++) col.set([r, gr, b], at * 3);
  flat.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return flat;
}

const m4 = (m: M34) => new THREE.Matrix4().set(m[0][0], m[0][1], m[0][2], m[0][3], m[1][0], m[1][1], m[1][2], m[1][3], m[2][0], m[2][1], m[2][2], m[2][3], 0, 0, 0, 1);
/** Halfway between two places: a turn turns, anything else slides. */
function between(a: M34, b: M34, u: number, mid: THREE.Vector3): THREE.Matrix4 {
  if (a === b || u >= 1) return m4(b);
  const A = m4(a);
  const B = m4(b);
  if (A.determinant() > 0 && B.determinant() > 0) {
    // Around the part's own middle, or a turned part would swing through the room.
    const ca = mid.clone().applyMatrix4(A);
    const cb = mid.clone().applyMatrix4(B);
    const [qa, qb, sa, sb, x] = [new THREE.Quaternion(), new THREE.Quaternion(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    A.decompose(x, qa, sa);
    B.decompose(x, qb, sb);
    const M = new THREE.Matrix4().compose(new THREE.Vector3(), qa.slerp(qb, u), sa.lerp(sb, u));
    const c = ca.lerp(cb, u).sub(mid.clone().applyMatrix4(M));
    return M.setPosition(c);
  }
  const out = new THREE.Matrix4();
  for (let i = 0; i < 16; i++) out.elements[i] = A.elements[i] + (B.elements[i] - A.elements[i]) * u;
  return out;
}

const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2);
const GLOW = new THREE.Color(0x4f8cff);
const CUT = new THREE.Color(0xff3b30);

export class BuildScene {
  readonly renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(32, 1, 0.1, 1e6);
  private controls?: OrbitControls;
  private meshes = new Map<Shape, THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>>();
  private broken = new Set<Shape>();
  private grid?: THREE.GridHelper;
  private steps: readonly Step[] = [];
  private scenes: Scene[] = [];
  private boxes: (Box | undefined)[] = [];
  /** The user turned the model: the camera is theirs until they let it follow again. */
  free = false;
  onFree?: () => void;

  constructor(canvas: HTMLCanvasElement, opts: { touch?: boolean; ratio?: number } = {}) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(opts.ratio ?? Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x10151d);
    this.camera.up.set(0, 0, 1);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4250, 1.7));
    const sun = new THREE.DirectionalLight(0xffffff, 2.3);
    sun.position.set(-1, -2, 3);
    this.scene.add(sun);
    if (opts.touch) {
      this.controls = new OrbitControls(this.camera, canvas);
      this.controls.enablePan = false;
      canvas.style.touchAction = 'none';
      this.controls.addEventListener('start', () => {
        this.free = true;
        this.onFree?.();
      });
    }
  }

  size(w: number, h: number) {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
  }

  /** The steps so far. whole: all of them are known, so the camera can keep room for the finished model. */
  load(steps: readonly Step[], whole: boolean) {
    this.scenes = scenesOf(steps, this.steps.length && this.steps.every((s, i) => s === steps[i]) ? this.scenes : []);
    this.steps = steps;
    const end = whole ? boxOf(this.scenes.at(-1)) : undefined;
    let last: Box | undefined;
    this.boxes = this.scenes.map((s) => (last = bothBoxes(boxOf(s), end) ?? last));
  }

  private mesh(s: Shape) {
    const has = this.meshes.get(s);
    if (has || this.broken.has(s)) return has;
    try {
      const m = new THREE.Mesh(geometryOf(s), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.03, side: THREE.DoubleSide }));
      m.matrixAutoUpdate = false;
      this.meshes.set(s, m);
      this.scene.add(m);
      return m;
    } catch {
      this.broken.add(s); // one broken shape never stops the film
      return undefined;
    }
  }

  private put(s: Shown, m: THREE.Matrix4, look: { opacity?: number; glow?: number; cut?: number; grow?: number } = {}) {
    const mesh = this.mesh(s.shape);
    if (!mesh) return;
    const g = look.grow ?? 1;
    if (g < 1) {
      const c = new THREE.Vector3(...([0, 1, 2].map((i) => (s.shape.lo[i] + s.shape.hi[i]) / 2) as [number, number, number]));
      m = m.clone().multiply(new THREE.Matrix4().makeTranslation(c)).multiply(new THREE.Matrix4().makeScale(g, g, g)).multiply(new THREE.Matrix4().makeTranslation(c.negate()));
    }
    mesh.matrix.copy(m);
    mesh.matrixWorldNeedsUpdate = true;
    const o = look.opacity ?? 1;
    const mat = mesh.material;
    if (mat.transparent !== o < 1) {
      mat.transparent = o < 1;
      mat.needsUpdate = true;
    }
    mat.opacity = o;
    mat.depthWrite = o > 0.6;
    mat.emissive.copy(look.cut ? CUT : GLOW).multiplyScalar(look.cut ? look.cut * 0.7 : (look.glow ?? 0) * 0.45);
    mesh.visible = o > 0.01;
  }

  /** Draws step k at u. angle: where the camera stands around the model (degrees, 0 = the front). */
  draw(k: number, u: number, angle: number, calm = false) {
    for (const m of this.meshes.values()) m.visible = false;
    if (calm) u = 1;
    k = Math.min(k, this.scenes.length - 1);
    const s = this.steps[k];
    if (s) {
      const now = this.scenes[k];
      const was: Scene = k ? this.scenes[k - 1] : new Map();
      const e = ease(Math.min(1, u / 0.85));
      const cutting = s.op === 'cut' || s.op === 'hole' || s.op === 'mouth' || s.op === 'hollow';
      const melting = !cutting && !!s.gone?.length;
      const light = s.last ? 0 : Math.sin(Math.PI * Math.min(1, u));
      for (const p of now.values()) {
        const old = was.get(p.id);
        if (!old) this.put(p, m4(p.m), melting ? { opacity: e, glow: light } : { opacity: Math.min(1, e * 1.6), grow: 0.55 + 0.45 * e, glow: 1 - e });
        else if (old.shape !== p.shape) {
          const first = u < (cutting ? 0.6 : 0.4);
          this.put(first ? old : p, m4((first ? old : p).m), { glow: light });
        } else if (old.m !== p.m) {
          const mid = new THREE.Vector3(...([0, 1, 2].map((i) => (p.shape.lo[i] + p.shape.hi[i]) / 2) as [number, number, number]));
          this.put(p, between(old.m, p.m, e, mid), { glow: light });
        } else this.put(p, m4(p.m));
      }
      for (const g of s.gone ?? []) {
        const old = was.get(g.id);
        if (!old || u >= 1) continue;
        if (cutting) this.put(old, m4(old.m), { opacity: u < 0.6 ? 0.75 : Math.max(0, 0.75 * (1 - (u - 0.6) / 0.3)), cut: 1 });
        else this.put(old, m4(old.m), { opacity: 1 - Math.min(1, e * 1.3) });
      }
    }
    if (!this.free) this.look(k, u, angle);
    else this.controls?.update();
    this.renderer.render(this.scene, this.camera);
  }

  private look(k: number, u: number, angle: number) {
    const b = this.boxes[k];
    if (!b) return;
    const a = this.boxes[k - 1] ?? b;
    const e = ease(Math.min(1, u));
    const lo = b.lo.map((x, i) => a.lo[i] + (x - a.lo[i]) * e);
    const hi = b.hi.map((x, i) => a.hi[i] + (x - a.hi[i]) * e);
    const mid = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2);
    const r = Math.max(0.5, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2);
    const half = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const d = (r * 0.94) / Math.sin(Math.min(half, Math.atan(Math.tan(half) * this.camera.aspect)));
    const w = THREE.MathUtils.degToRad(angle);
    const up = THREE.MathUtils.degToRad(20);
    this.camera.position.set(mid.x + Math.sin(w) * Math.cos(up) * d, mid.y - Math.cos(w) * Math.cos(up) * d, mid.z + Math.sin(up) * d);
    this.camera.near = d / 100;
    this.camera.far = d * 20;
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(mid);
    this.controls?.target.copy(mid);
    const floor = this.boxes.at(-1)!.lo[2];
    const wide = 10 ** Math.ceil(Math.log10(r * 2));
    if (!this.grid || this.grid.userData.wide !== wide) {
      if (this.grid) (this.scene.remove(this.grid), this.grid.dispose());
      this.grid = new THREE.GridHelper(wide * 4, 40, 0x33415a, 0x202a3a);
      this.grid.rotation.x = Math.PI / 2;
      this.grid.userData.wide = wide;
      this.scene.add(this.grid);
    }
    this.grid.position.set(0, 0, floor - r * 0.004);
  }

  dispose() {
    for (const m of this.meshes.values()) (m.geometry.dispose(), m.material.dispose());
    this.meshes.clear();
    this.grid?.dispose();
    this.controls?.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
