import type { Dataset, DatasetItem, ModelInfo, ProviderInfo, TrainOverview } from '@hivemind/shared';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Select } from '../components/Select';
import { toast } from '../notify';
import type { LabFocus } from './LabPage';

/**
 * R185: Lab → Pictures. A guided picture LoRA around imageLora.ts: pictures (from this computer or a Files folder) →
 * a 512 px square crop you can see (from the top for portraits, so the face stays in) → captions by a local model,
 * editable, with the trigger word → a ComfyUI checkpoint → time estimate → train. The crop is done here in the
 * browser, so ComfyUI's own centre crop changes nothing. Hidden files are never copied into a LoRA.
 */

const PX = 512;
type Anchor = 'top' | 'center' | 'bottom';
interface Pic {
  key: string;
  name: string;
  url: string;
  w: number;
  h: number;
  anchor: Anchor;
}

const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const dur = (s: number) => (s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
const isPic = (p: string) => /\.(png|jpe?g|webp)$/i.test(p);

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-500/25 text-xs font-semibold text-indigo-100">{n}</span>
        <span className="font-semibold">{title}</span>
      </div>
      <div className="space-y-2 pl-8 text-xs">{children}</div>
    </section>
  );
}

const loadImage = (url: string) =>
  new Promise<HTMLImageElement>((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('Not a picture this browser can read'));
    img.src = url;
  });

/** The square the LoRA trains on: shorter side = 512, cut from the top, middle or bottom of the longer side. */
async function crop(p: Pic): Promise<Blob> {
  const img = await loadImage(p.url);
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const free = (n: number) => (p.anchor === 'top' ? 0 : p.anchor === 'bottom' ? n - side : (n - side) / 2);
  const c = document.createElement('canvas');
  c.width = PX;
  c.height = PX;
  c.getContext('2d')!.drawImage(img, free(img.naturalWidth), free(img.naturalHeight), side, side, 0, 0, PX, PX);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not crop'))), 'image/jpeg', 0.92));
}

/** How the crop looks: the same square, shown with CSS. */
const objectPosition = (a: Anchor) => (a === 'top' ? 'center top' : a === 'bottom' ? 'center bottom' : 'center');

export function PicturesPanel({ active, providers, focus }: { active: boolean; providers: ProviderInfo[]; focus?: LabFocus }) {
  const [info, setInfo] = useState<TrainOverview | null>(null);
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [datasetId, setDatasetId] = useState('');
  const [name, setName] = useState('');
  const [what, setWhat] = useState<'person' | 'style'>('person');
  const [permission, setPermission] = useState(false);
  const [trigger, setTrigger] = useState('');
  const [pics, setPics] = useState<Pic[]>([]);
  const [folder, setFolder] = useState('');
  const [items, setItems] = useState<DatasetItem[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [seer, setSeer] = useState('');
  const [checkpoint, setCheckpoint] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const stop = useRef(false);
  const file = useRef<HTMLInputElement>(null);

  const loadDatasets = () =>
    api<Dataset[]>('/api/datasets', { quiet: true })
      .then((l) => setDatasets(l.filter((d) => d.kind === 'image')))
      .catch(() => {});
  useEffect(() => {
    if (!active) return;
    loadDatasets();
    api<TrainOverview>('/api/lab/train', { quiet: true }).then(setInfo).catch(() => {});
    api<{ models: ModelInfo[] }>('/api/models', { quiet: true })
      .then((r) => setModels(r.models))
      .catch(() => {});
  }, [active]);
  useEffect(() => {
    if (focus) setDatasetId(focus.datasetId);
  }, [focus?.n]);
  const dataset = datasets.find((d) => d.id === datasetId);
  const loadItems = (id: string) => api<DatasetItem[]>(`/api/datasets/${id}/items?limit=200`, { quiet: true }).then(setItems).catch(() => {});
  useEffect(() => {
    setItems([]);
    if (dataset) {
      loadItems(dataset.id);
      setName((n) => n || slug(dataset.name.replace(/^Pictures: /, '')));
    }
  }, [dataset?.id]);

  const comfyIds = new Set(providers.filter((p) => p.kind === 'comfyui').map((p) => p.id));
  const ollamaIds = new Set(providers.filter((p) => p.kind === 'ollama' && p.enabled).map((p) => p.id));
  const checkpoints = models.filter((m) => m.kind === 'image' && comfyIds.has(m.providerId));
  const seers = models.filter((m) => !m.kind && ollamaIds.has(m.providerId));
  const seerKey = seer || (() => {
    const s = seers.find((x) => /gemma[34]|qwen3\.5|qwen.*vl|llava|minicpm-v|vision/i.test(x.model)) ?? seers[0];
    return s ? `${s.providerId}|${s.model}` : '';
  })();
  const ck = checkpoints.find((c) => `${c.providerId}|${c.model}` === checkpoint) ?? checkpoints.find((c) => /xl/i.test(c.model)) ?? checkpoints[0];
  const loraName = name ? (name.includes(':') ? name : `${slug(name)}:${today()}`) : '';
  const word = trigger.trim() || (name ? slug(name).replace(/[-_.]/g, '') : '');
  const ready = items.filter((it) => it.files?.length && it.review !== 'rejected' && it.review !== 'pending');
  const uncaptioned = ready.filter((it) => !it.output.trim()).length;
  const steps = Math.max(300, Math.min(3000, ready.length * 100));

  /** Pictures picked on this computer: shown with their crop before anything is uploaded. */
  const pick = async (files: FileList) => {
    const added: Pic[] = [];
    for (const f of [...files].filter((x) => /^image\/(png|jpeg|webp)$/.test(x.type)).slice(0, 60)) {
      const url = URL.createObjectURL(f);
      try {
        const img = await loadImage(url);
        added.push({ key: `${f.name}-${f.size}-${Math.random()}`, name: f.name, url, w: img.naturalWidth, h: img.naturalHeight, anchor: img.naturalHeight > img.naturalWidth ? 'top' : 'center' });
      } catch {
        URL.revokeObjectURL(url);
      }
    }
    setPics((p) => [...p, ...added]);
  };
  /** Pictures already in Files (your own, never hidden ones): shown with their crop, then copied as 512 px squares. */
  const fromFiles = async () => {
    const dir = folder.trim().replace(/^\/+|\/+$/g, '');
    if (!dir) return toast('Type the folder in Files that holds the pictures', 'info');
    try {
      const list = await api<{ path: string; hidden?: boolean }[]>('/api/files');
      const inDir = list.filter((f) => f.path.startsWith(`${dir}/`) && isPic(f.path));
      const shown = inDir.filter((f) => !f.hidden);
      if (inDir.length > shown.length) toast('Hidden pictures are left out: a LoRA is never made from hidden files', 'info');
      if (!shown.length) return toast(`No pictures (.png, .jpg, .webp) in ${dir}`, 'info');
      const added: Pic[] = [];
      for (const f of shown.slice(0, 60)) {
        const url = `/api/files/raw?inline=1&path=${encodeURIComponent(f.path)}`;
        try {
          const img = await loadImage(url);
          added.push({ key: f.path, name: f.path.split('/').pop() ?? f.path, url, w: img.naturalWidth, h: img.naturalHeight, anchor: img.naturalHeight > img.naturalWidth ? 'top' : 'center' });
        } catch {}
      }
      setPics((p) => [...p, ...added.filter((a) => !p.some((x) => x.key === a.key))]);
    } catch {}
  };

  /** Crops every picked picture to 512 px, puts it in Files (lora/<name>/) and adds that folder to the dataset. */
  const upload = async () => {
    if (!pics.length) return;
    if (!name.trim()) return toast('Give it a name first (step 1)', 'info');
    if (what === 'person' && !permission) return toast('Tick that you have permission from this person', 'info');
    setBusy('Cropping and uploading…');
    try {
      let ds = dataset;
      if (!ds) {
        const dsName = `Pictures: ${slug(name)}`;
        ds = datasets.find((d) => d.name === dsName) ?? (await api<Dataset>('/api/datasets', { body: { name: dsName, kind: 'image', description: `Picture LoRA ${slug(name)} (Lab → Pictures)` } }));
        setDatasetId(ds.id);
      }
      const dir = `lora/${slug(name)}`;
      let n = 0;
      for (const p of pics) {
        setBusy(`Cropping and uploading ${++n} of ${pics.length}…`);
        const blob = await crop(p);
        const res = await fetch(`/api/files?name=${encodeURIComponent(`${dir}/${slug(p.name.replace(/\.\w+$/, '')) || 'picture'}.jpg`)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: blob,
        });
        if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Upload failed (HTTP ${res.status})`);
      }
      const r = await api<{ added: number }>(`/api/datasets/${ds.id}/pictures`, { body: { folder: dir } });
      toast(`${r.added} pictures in "${ds.name}"`, 'ok');
      pics.forEach((p) => p.url.startsWith('blob:') && URL.revokeObjectURL(p.url));
      setPics([]);
      await loadDatasets();
      loadItems(ds.id);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const caption = async () => {
    const [providerId, model] = seerKey.split('|');
    if (!dataset || !model) return toast('Pick a model that can see pictures', 'info');
    stop.current = false;
    setBusy('Captioning…');
    try {
      for (let total = 0; !stop.current; ) {
        const r = await api<{ captioned: number; left: number }>(`/api/datasets/${dataset.id}/caption`, { body: { providerId, model } });
        total += r.captioned;
        setBusy(`Captioning: ${total} done, ${r.left} to go`);
        loadItems(dataset.id);
        if (!r.left || !r.captioned) break;
      }
    } catch {
    } finally {
      setBusy(null);
    }
  };
  const saveCaption = async (it: DatasetItem, output: string) => {
    if (output === it.output) return;
    await api(`/api/datasets/items/${it.id}`, { method: 'PATCH', body: { output } }).catch(() => {});
    if (dataset) loadItems(dataset.id);
  };
  const removeItem = async (it: DatasetItem) => {
    await api(`/api/datasets/items/${it.id}`, { method: 'DELETE' }).catch(() => {});
    if (!dataset) return;
    loadItems(dataset.id);
    loadDatasets();
  };

  const train = async () => {
    if (!dataset || !ck) return;
    setBusy('Starting…');
    try {
      await api('/api/lab/train', { body: { base: ck.model, name: loraName, providerId: ck.providerId, datasetId: dataset.id, trigger: word } });
      toast(`Training the LoRA ${loraName} in ComfyUI: it starts when ComfyUI's queue is empty. Follow it in Build an AI → Models made here.`, 'ok');
    } catch {
    } finally {
      setBusy(null);
    }
  };

  const blocked = !dataset
    ? 'Add pictures first (step 2)'
    : ready.length < 5
      ? `Only ${ready.length} pictures: add at least 5 (10 to 30 is best)`
      : what === 'person' && !permission
        ? 'Tick the permission box (step 1)'
        : !info?.images.ready
          ? "ComfyUI's folder is not mounted in HiveMind"
          : !ck
            ? 'Add ComfyUI under Settings → Providers'
            : undefined;
  const sorted = useMemo(() => [...items].filter((it) => it.files?.length).reverse(), [items]);

  return (
    <div className="card space-y-5">
      <div>
        <h3 className="font-semibold">Pictures: teach a face, a thing or a style</h3>
        <p className="text-xs text-slate-400">
          You give 10 to 30 pictures; your ComfyUI learns them into a LoRA, a small add-on for a picture model. Afterwards you get that face or style by writing its trigger word in a picture prompt.
          Your picture models stay as they are.
        </p>
      </div>

      <Step n={1} title="What it learns">
        <div className="flex flex-wrap gap-3">
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={what === 'person'} onChange={() => setWhat('person')} /> A person (a face)
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={what === 'style'} onChange={() => setWhat('style')} /> A style or a thing
          </label>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="text-slate-400">Name</span>
            <input className="input py-1 text-xs" placeholder={what === 'person' ? 'e.g. anna' : 'e.g. watercolor'} value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
          </label>
          <label className="space-y-1">
            <span className="text-slate-400">Trigger word</span>
            <input className="input py-1 text-xs" placeholder={word || 'e.g. annaxyz'} value={trigger} onChange={(e) => setTrigger(e.target.value.replace(/\s+/g, ''))} />
          </label>
        </div>
        <p className="text-slate-500">
          The trigger word is put in front of every caption while it learns. Later you write it in a prompt (&quot;{word || 'annaxyz'} on a beach&quot;) to get this {what === 'person' ? 'face' : 'style'}. A
          made-up word works best, so it doesn&apos;t mix with words the model already knows.
        </p>
        {what === 'person' && (
          <label className="flex items-start gap-2 rounded-md border border-amber-800/60 bg-amber-950/20 p-2 text-amber-100">
            <input type="checkbox" className="mt-0.5" checked={permission} onChange={(e) => setPermission(e.target.checked)} />
            This is me, or I have the permission of this person to make pictures of them.
          </label>
        )}
      </Step>

      <Step n={2} title="The pictures, cut to 512 px squares">
        <div className="flex flex-wrap items-center gap-2">
          <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={(e) => (e.target.files && pick(e.target.files), (e.target.value = ''))} />
          <button className="btn-ghost px-3 py-1 text-xs" onClick={() => file.current?.click()}>
            ⬆ From this computer
          </button>
          <span className="text-slate-500">or</span>
          <input className="input w-44 py-1 text-xs" placeholder="Folder in Files" value={folder} onChange={(e) => setFolder(e.target.value)} />
          <button className="btn-ghost px-3 py-1 text-xs" onClick={fromFiles}>
            From Files
          </button>
        </div>
        <p className="text-slate-500">
          Sharp pictures, one {what === 'person' ? 'person, different angles and light, face clearly visible' : 'style or thing, different scenes'}. The model learns from a 512 px square: check below that
          what matters is inside it. Tall pictures are cut from the top so the face stays in; tap a picture to move the square.
        </p>
        {pics.length > 0 && (
          <>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
              {pics.map((p) => (
                <div key={p.key} className="space-y-0.5">
                  <button
                    title="Tap to move the square: top → middle → bottom"
                    className="relative block aspect-square w-full overflow-hidden rounded border border-[#30363d]"
                    onClick={() => setPics((l) => l.map((x) => (x.key === p.key ? { ...x, anchor: x.anchor === 'top' ? 'center' : x.anchor === 'center' ? 'bottom' : 'top' } : x)))}
                  >
                    <img src={p.url} alt="" className="h-full w-full object-cover" style={{ objectPosition: objectPosition(p.anchor) }} />
                    <span className="absolute bottom-0 left-0 rounded-tr bg-black/60 px-1 text-[10px]">{p.anchor === 'center' ? 'middle' : p.anchor}</span>
                  </button>
                  <div className="flex items-center justify-between text-[10px] text-slate-500">
                    <span className={Math.min(p.w, p.h) < PX ? 'text-amber-300' : ''}>{Math.min(p.w, p.h) < PX ? `small (${p.w}×${p.h})` : `${p.w}×${p.h}`}</span>
                    <button className="hover:text-red-400" onClick={() => setPics((l) => l.filter((x) => x.key !== p.key))}>
                      ✕
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <button className="btn w-full text-sm" disabled={!!busy} onClick={upload}>
              {busy ?? `Add these ${pics.length} pictures`}
            </button>
          </>
        )}
        {datasets.length > 0 && (
          <label className="block space-y-1">
            <span className="text-slate-400">Picture set</span>
            <Select className="input py-1 text-xs" value={datasetId} onChange={(e) => setDatasetId(e.target.value)}>
              <option value="">A new one (made when you add pictures)</option>
              {datasets.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} · {d.items} pictures
                </option>
              ))}
            </Select>
          </label>
        )}
      </Step>

      <Step n={3} title="Captions: what is in each picture">
        {!dataset ? (
          <p className="text-slate-500">After you add pictures, a local model that can see writes a short caption for each. You can change them.</p>
        ) : (
          <>
            <p className="text-slate-500">
              Describe what changes between pictures (clothes, place, light), not the {what === 'person' ? 'face' : 'style'} itself: that is what the trigger word learns.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Select className="input w-56 py-1 text-xs" value={seerKey} onChange={(e) => setSeer(e.target.value)}>
                {seers.length === 0 && <option value="">No Ollama model</option>}
                {seers.map((m) => (
                  <option key={`${m.providerId}|${m.model}`} value={`${m.providerId}|${m.model}`}>
                    {m.name}
                  </option>
                ))}
              </Select>
              {busy?.startsWith('Captioning') ? (
                <button className="btn-ghost px-3 py-1 text-xs" onClick={() => (stop.current = true)}>
                  ■ Stop ({busy})
                </button>
              ) : (
                <button className="btn-ghost px-3 py-1 text-xs" disabled={!!busy || !uncaptioned} onClick={caption}>
                  ✎ Caption {uncaptioned || 'no'} picture{uncaptioned === 1 ? '' : 's'} with AI
                </button>
              )}
            </div>
            <div className="max-h-[26rem] space-y-1.5 overflow-auto">
              {sorted.map((it) => (
                <div key={it.id} className="flex gap-2 rounded-md border border-[#30363d] p-1.5">
                  <img className="h-16 w-16 shrink-0 rounded object-cover" loading="lazy" src={`/api/files/raw?inline=1&path=${encodeURIComponent(it.files![0])}`} alt="" />
                  <textarea
                    key={`${it.id}-${it.output}`}
                    className="input min-h-16 flex-1 text-xs"
                    placeholder="No caption yet"
                    defaultValue={it.output}
                    onBlur={(e) => saveCaption(it, e.target.value)}
                  />
                  <button className="self-start text-slate-500 hover:text-red-400" title="Leave this picture out" onClick={() => removeItem(it)}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </Step>

      <Step n={4} title="Train">
        <label className="block space-y-1">
          <span className="text-slate-400">Picture model it learns on (SDXL fits a 16 GB GPU at 512 px)</span>
          <Select className="input py-1 text-xs" value={ck ? `${ck.providerId}|${ck.model}` : ''} onChange={(e) => setCheckpoint(e.target.value)}>
            {checkpoints.length === 0 && <option value="">No ComfyUI checkpoints: add ComfyUI under Settings → Providers</option>}
            {checkpoints.map((c) => (
              <option key={`${c.providerId}|${c.model}`} value={`${c.providerId}|${c.model}`}>
                {c.name}
              </option>
            ))}
          </Select>
        </label>
        {!info?.images.ready && <p className="text-amber-300">ComfyUI&apos;s folder is not mounted in HiveMind yet: add a path to the container (the ComfyUI folder, mounted at /comfyui).</p>}
        {dataset && (
          <p className="text-slate-400">
            {ready.length} pictures · {steps} steps · about {dur(steps * (info?.images.secPerStep ?? 3.8) + 120)} on a Tesla T4 (~{info?.images.secPerStep ?? 3.8} s per step). It runs in ComfyUI&apos;s own queue,
            after the work already in it.{uncaptioned ? ` ${uncaptioned} picture${uncaptioned === 1 ? ' has' : 's have'} no caption yet (only the trigger word is used for those).` : ''}
          </p>
        )}
        <button className="btn w-full" disabled={!!busy || !!blocked} onClick={train}>
          {busy === 'Starting…' ? busy : (blocked ?? `Train the LoRA ${loraName}`)}
        </button>
        <p className="text-[11px] text-slate-500">
          When it is done: the LoRA is in ComfyUI (models/loras/hivemind). Pick it in an Image block, or ask for a picture in a chat with the trigger word &quot;{word || '…'}&quot; and that LoRA. To check
          it, make the same prompt once with and once without the LoRA.
        </p>
      </Step>
    </div>
  );
}
