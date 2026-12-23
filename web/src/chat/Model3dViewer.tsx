// R157: the real 3D view of a model made in the chat: three.js with GLTFLoader + OrbitControls (drag to turn, wheel or
// pinch to zoom, touch works). This file is loaded only when "Turn it around" is pressed (its own chunk), and closing
// it frees everything: the animation loop, the controls, every geometry, material and texture, and the WebGL context.
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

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

export default function Model3dViewer({ url, title, onClose }: { url: string; title: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [why, setWhy] = useState('');

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let gone = false;
    let frame = 0;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    } catch (e) {
      setWhy((e as Error).message || 'WebGL is not available');
      setState('error');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x0d1117);
    renderer.domElement.style.touchAction = 'none';
    renderer.domElement.style.display = 'block';
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 0.001, 1e6);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x30363d, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(1, 2, 3);
    scene.add(sun);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    const size = () => {
      const w = el.clientWidth || 320;
      const h = el.clientHeight || 320;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(el);
    let model: THREE.Object3D | undefined;
    new GLTFLoader().load(
      url,
      (gltf) => {
        if (gone) {
          freeObject(gltf.scene);
          return;
        }
        model = gltf.scene;
        scene.add(model);
        // Frame it: the camera looks at the middle, from far enough to see all of it.
        const bb = new THREE.Box3().setFromObject(model);
        const mid = bb.getCenter(new THREE.Vector3());
        const r = Math.max(bb.getSize(new THREE.Vector3()).length() / 2, 1e-3);
        const dist = r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
        camera.position.copy(mid).add(new THREE.Vector3(0.9, 0.6, 1).normalize().multiplyScalar(dist * 1.1));
        camera.near = dist / 100;
        camera.far = dist * 100;
        camera.updateProjectionMatrix();
        controls.target.copy(mid);
        controls.minDistance = r * 0.2;
        controls.maxDistance = dist * 8;
        controls.update();
        setState('ready');
      },
      undefined,
      (e) => {
        if (gone) return;
        setWhy(e instanceof Error ? e.message : 'the model could not be loaded');
        setState('error');
      },
    );
    const loop = () => {
      frame = requestAnimationFrame(loop);
      controls.update();
      renderer.render(scene, camera);
    };
    loop();
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
      ro.disconnect();
      controls.dispose();
      if (model) freeObject(model);
      freeObject(scene);
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [url]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);

  return (
    <div className="space-y-1" data-testid="model3d-viewer">
      <div className="relative h-[min(70vh,26rem)] w-full overflow-hidden rounded-md border border-[#30363d] bg-[#0d1117]" ref={box} role="img" aria-label={`3D view of ${title}: drag to turn, scroll or pinch to zoom`}>
        {state !== 'ready' && (
          <div className="absolute inset-0 flex items-center justify-center p-3 text-center text-sm text-slate-400">{state === 'loading' ? 'Loading the 3D view…' : `The 3D view could not open (${why}). The picture above still shows the model.`}</div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        <span>Drag to turn · scroll or pinch to zoom · right-drag or two fingers to move</span>
        <button className="rounded-md border border-[#30363d] px-2 py-1 text-xs text-slate-300 hover:bg-[#21262d]" onClick={onClose}>
          Close 3D view
        </button>
      </div>
    </div>
  );
}
