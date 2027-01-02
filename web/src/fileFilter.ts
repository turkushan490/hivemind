export interface FileRow { path: string; size: number; modified: string /* ISO date */ }

export type FileType = 'picture' | 'model3d' | 'video' | 'audio' | 'document' | 'code' | 'other';
export type FileFrom = 'chat' | 'workflow' | 'program' | 'comfyui' | 'own';
export type FileSort = 'new' | 'old' | 'name' | 'big' | 'small' | 'type';

export const TYPES: { id: FileType; label: string; icon: string }[] = [
  { id: 'picture', label: 'Pictures', icon: '🖼️' },
  { id: 'model3d', label: '3D models', icon: '🧊' },
  { id: 'video', label: 'Videos', icon: '🎬' },
  { id: 'audio', label: 'Sound', icon: '🎵' },
  { id: 'document', label: 'Documents', icon: '📄' },
  { id: 'code', label: 'Code', icon: '💻' },
  { id: 'other', label: 'Other', icon: '📦' },
];

export const FROM: { id: FileFrom; label: string; icon: string }[] = [
  { id: 'chat', label: 'Chats', icon: '💬' },
  { id: 'workflow', label: 'Workflows', icon: '🧩' },
  { id: 'program', label: 'Other programs', icon: '🔌' },
  { id: 'comfyui', label: 'ComfyUI', icon: '🎨' },
  { id: 'own', label: 'Uploaded', icon: '⬆️' },
];

export const SORTS: { id: FileSort; label: string }[] = [
  { id: 'new', label: 'Newest first' },
  { id: 'old', label: 'Oldest first' },
  { id: 'name', label: 'Name A-Z' },
  { id: 'big', label: 'Biggest first' },
  { id: 'small', label: 'Smallest first' },
  { id: 'type', label: 'Type' },
];

const EXT_MAP: Record<string, FileType> = {
  png: 'picture', jpg: 'picture', jpeg: 'picture', webp: 'picture', gif: 'picture', svg: 'picture', bmp: 'picture', avif: 'picture', heic: 'picture', tif: 'picture', tiff: 'picture',
  glb: 'model3d', gltf: 'model3d', obj: 'model3d', stl: 'model3d', ply: 'model3d', fbx: 'model3d', usdz: 'model3d', blend: 'model3d', '3mf': 'model3d', step: 'model3d', stp: 'model3d', sculta: 'model3d',
  mp4: 'video', webm: 'video', mov: 'video', mkv: 'video', avi: 'video', m4v: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', flac: 'audio', m4a: 'audio', opus: 'audio', aac: 'audio',
  pdf: 'document', doc: 'document', docx: 'document', xls: 'document', xlsx: 'document', ppt: 'document', pptx: 'document', txt: 'document', md: 'document', csv: 'document', rtf: 'document', odt: 'document', ods: 'document', epub: 'document',
  py: 'code', js: 'code', ts: 'code', tsx: 'code', jsx: 'code', mjs: 'code', html: 'code', htm: 'code', css: 'code', json: 'code', xml: 'code', yaml: 'code', yml: 'code', sh: 'code', sql: 'code', go: 'code', java: 'code', c: 'code', cpp: 'code', h: 'code', rs: 'code', ps1: 'code', gd: 'code', toml: 'code',
};

export function typeOf(path: string): FileType {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MAP[ext] ?? 'other';
}

export function fromOf(path: string): FileFrom {
  const parts = path.split('/');
  if (parts.length < 2) return 'own';
  const first = parts[0].toLowerCase();
  if (first === 'chat' || first === 'chats') return 'chat';
  if (first === 'outputs') return 'workflow';
  if (first === 'outside-jobs') return 'program';
  if (first === 'comfyui') return 'comfyui';
  return 'own';
}

export function sortFiles<T extends FileRow>(files: T[], sort: FileSort): T[] {
  const sorted = [...files];
  const typeOrder = new Map(TYPES.map((t, i) => [t.id, i]));

  sorted.sort((a, b) => {
    if (sort === 'new') return b.modified.localeCompare(a.modified);
    if (sort === 'old') return a.modified.localeCompare(b.modified);
    if (sort === 'big') return b.size - a.size;
    if (sort === 'small') return a.size - b.size;
    if (sort === 'name') {
      const nameA = a.path.split('/').pop() ?? '';
      const nameB = b.path.split('/').pop() ?? '';
      return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sort === 'type') {
      const typeA = typeOf(a.path);
      const typeB = typeOf(b.path);
      const orderA = typeOrder.get(typeA) ?? 99;
      const orderB = typeOrder.get(typeB) ?? 99;
      if (orderA !== orderB) return orderA - orderB;
      return b.modified.localeCompare(a.modified);
    }
    return 0;
  });
  return sorted;
}

export function filterFiles<T extends FileRow>(files: T[], f: { q?: string; type?: FileType | ''; from?: FileFrom | '' }): T[] {
  return files.filter(file => {
    if (f.type && typeOf(file.path) !== f.type) return false;
    if (f.from && fromOf(file.path) !== f.from) return false;
    if (f.q) {
      const words = f.q.toLowerCase().trim().split(/\s+/);
      const pathLower = file.path.toLowerCase();
      if (!words.every(w => pathLower.includes(w))) return false;
    }
    return true;
  });
}

export function countBy<T extends FileRow, K extends string>(files: T[], key: (path: string) => K): Map<K, number> {
  const map = new Map<K, number>();
  for (const file of files) {
    const k = key(file.path);
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return map;
}
