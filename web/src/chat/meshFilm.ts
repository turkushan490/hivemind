// R295: a model made from a picture has no Blender steps. Its film: the picture it was made from (2 seconds), then the
// finished model turning a full round. The card plays it and buildVideo.ts makes the .mp4 of the very same drawing.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { MeshSource } from './buildVideoStore';
import { fileUrl } from '../components/AnswerView';

export const PICTURE_S = 2;
export const FADE_S = 0.5;
const TURN_S = 8;
export const FILM_S = PICTURE_S + TURN_S;
const START = -34;

/** What shows at this second: how much of the picture is left (1..0) and where the camera stands (degrees, 0 = front). */
export function meshAt(t: number): { picture: number; angle: number } {
  const u = Math.min(1, Math.max(0, (t - PICTURE_S) / TURN_S));
  return { picture: t < PICTURE_S ? 1 : Math.max(0, 1 - (t - PICTURE_S) / FADE_S), angle: START + 360 * u * u * (3 - 2 * u) };
}
export const meshWords = (from: string | undefined, title: string, t: number) => (t < PICTURE_S + FADE_S / 2 ? `Made from ${from ?? 'this picture'}` : title);

async function get(path: string, signal: AbortSignal) {
  const res = await fetch(fileUrl(path), { signal });
  if (!res.ok) throw new Error(res.status === 404 ? 'The files of this model are not there any more' : `The model could not be fetched (HTTP ${res.status})`);
  return res;
}

export class MeshFilm {
  private gl = document.createElement('canvas');
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(32, 1, 0.1, 1e6);
  private mid = new THREE.Vector3();
  private r = 1;
  private constructor(private picture: ImageBitmap, private model: THREE.Object3D) {
    this.renderer = new THREE.WebGLRenderer({ canvas: this.gl, antialias: true });
    this.renderer.setPixelRatio(1);
    this.renderer.setClearColor(0x10151d);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4250, 1.7));
    const sun = new THREE.DirectionalLight(0xffffff, 2.3);
    sun.position.set(-1, 3, 2);
    this.scene.add(sun, model);
    const box = new THREE.Box3().setFromObject(model);
    box.getCenter(this.mid);
    this.r = Math.max(1e-6, box.getSize(new THREE.Vector3()).length() / 2);
  }

  static async load(m: MeshSource, signal: AbortSignal): Promise<MeshFilm> {
    const [picture, glb] = await Promise.all([get(m.picture, signal).then(async (r) => createImageBitmap(await r.blob())), get(m.glb, signal).then((r) => r.arrayBuffer())]);
    const { scene } = await new GLTFLoader().parseAsync(glb, '');
    signal.throwIfAborted();
    return new MeshFilm(picture, scene);
  }

  /** Draws this second on a flat picture surface. */
  draw(g: CanvasRenderingContext2D, w: number, h: number, t: number) {
    const { picture, angle } = meshAt(t);
    if (picture < 1) {
      if (this.gl.width !== w || this.gl.height !== h) this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      const half = THREE.MathUtils.degToRad(this.camera.fov / 2);
      const d = (this.r * 0.98) / Math.sin(Math.min(half, Math.atan(Math.tan(half) * this.camera.aspect)));
      const [a, up] = [THREE.MathUtils.degToRad(angle), THREE.MathUtils.degToRad(14)];
      this.camera.position.set(this.mid.x + Math.sin(a) * Math.cos(up) * d, this.mid.y + Math.sin(up) * d, this.mid.z + Math.cos(a) * Math.cos(up) * d);
      this.camera.near = d / 100;
      this.camera.far = d * 20;
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.mid);
      this.renderer.render(this.scene, this.camera);
      g.drawImage(this.gl, 0, 0, w, h);
    }
    if (picture > 0) {
      const k = Math.min(w / this.picture.width, h / this.picture.height);
      const [pw, ph] = [this.picture.width * k, this.picture.height * k];
      g.globalAlpha = picture;
      g.fillStyle = '#10151d';
      g.fillRect(0, 0, w, h);
      g.drawImage(this.picture, (w - pw) / 2, (h - ph) / 2, pw, ph);
      g.globalAlpha = 1;
    }
  }

  dispose() {
    this.picture.close();
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      for (const x of m.material ? [m.material].flat() : []) {
        for (const v of Object.values(x)) if (v instanceof THREE.Texture) v.dispose();
        x.dispose();
      }
    });
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
