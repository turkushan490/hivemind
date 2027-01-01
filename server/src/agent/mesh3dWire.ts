// R186: how the chat (normal chats and HiveBot chats alike) gets make_3d_from_picture. The dep runs the mesh on the
// owner's configured ComfyUI provider (Settings → Chat → Pictures) under the same GPU host lock and queue as pictures,
// after the chat models are unloaded; the tool is offered only when that ComfyUI has every node and file.
import type { Chat } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { gpuFreerFor, resolverFor } from '../api/providers.js';
import { withHostLock } from '../engine/run.js';
import { makeRoomForComfy, withComfyRoom } from '../services/comfyRoom.js';
import { talkActive } from '../services/gpuPriority.js';
import { mesh3dSupportAt, runMesh3d, type Mesh3dQuality, type Mesh3dRun, type Pic } from '../services/mesh3d.js';
import { baseUrlOf } from './chatImages.js';
import { getChatModelSettings } from './chatModelSettings.js';
import { mesh3dTool, type Mesh3dAgentTool } from './mesh3dTool.js';
import type { ChatAgentDeps } from './chatAgent.js';
import { judgeLocal } from './pictureVerdict.js';
import { printReadyAvailable, runPrintReady } from '../services/printReady.js';

export interface Mesh3dDep {
  /** Is picture → 3D there for this owner (their ComfyUI has the nodes and files)? */
  available(ownerId: string): Promise<boolean>;
  run(ownerId: string, o: { picture?: Pic; views?: { front: Pic; left?: Pic; back?: Pic; right?: Pic }; quality: Mesh3dQuality; seed?: number; signal: AbortSignal; onStatus: (t: string) => void; priority?: number }): Promise<Mesh3dRun>;
}

/** Graphics memory a mesh needs (measured on an RTX 3080: 55 s with 9.4 GB free, out of memory with 2 GB). */
const MESH_ROOM = 9 * 1024 ** 3;

export function mesh3dDep(need: (id: string) => User): Mesh3dDep {
  const comfyOf = (ownerId: string) => {
    const id = getChatModelSettings(ownerId).images.providerId;
    if (!id) throw new Error('No ComfyUI is set for pictures (Settings → Chat → Pictures)');
    return { id, base: baseUrlOf(id) };
  };
  return {
    available: async (ownerId) => {
      try {
        const { id, base } = comfyOf(ownerId);
        // The owner must be allowed to use that provider at all.
        await resolverFor(need(ownerId))(id);
        return (await mesh3dSupportAt(base)).ok;
      } catch {
        return false;
      }
    },
    run: async (ownerId, o) => {
      const { id, base } = comfyOf(ownerId);
      const user = need(ownerId);
      const provider = await resolverFor(user)(id);
      return runMesh3d({
        base,
        ...(o.picture && { picture: o.picture }),
        ...(o.views && { views: o.views }),
        quality: o.quality,
        ...(o.seed && { seed: o.seed }),
        signal: o.signal,
        onStatus: o.onStatus,
        withGpu: (fn) =>
          withHostLock(
            provider.hostKey,
            async () => {
              // Room on ComfyUI's own card: idle models go, others move to the second card, a conversation keeps its model.
              const room = () => makeRoomForComfy(ownerId, MESH_ROOM, 'background', { comfyProviderId: id, job: 'the 3D model', signal: o.signal });
              for (const n of await room().catch(() => [])) o.onStatus(n);
              if (!talkActive()) await gpuFreerFor(user)(provider.hostKey, id).catch(() => {});
              return withComfyRoom(fn, room, { signal: o.signal, onStatus: o.onStatus });
            },
            { signal: o.signal, label: 'Chat 3D model', model: 'comfyui', ...(o.priority && { priority: o.priority }) },
          ),
      });
    },
  };
}

/** The existing local picture check for one made picture (undefined: it is not installed, or the GPU stayed busy). */
export function pictureCheckFor(pc: ChatAgentDeps['pictureCheck'], ownerId: string, chat: Pick<Chat, 'lock'>, o: { pass?: number; doubt?: number } = {}) {
  if (!pc?.ready()) return undefined;
  return async (path: string, subject: string, signal: AbortSignal): Promise<{ ok: boolean; why: string } | undefined> => {
    const out = await pc.check(ownerId, { pictures: [path], refs: [], text: subject.slice(0, 300) }, { signal, waitMs: 10 * 60_000, note: () => {} });
    if ('busy' in out) return undefined;
    const lv = judgeLocal(out.results[0] ?? {}, { sfw: chat.lock !== 'unlocked', subject, ...o });
    if (lv.ok === undefined && !lv.real) return undefined;
    return { ok: lv.ok === true && !lv.real, why: lv.problems.slice(0, 3).join('; ') || `score ${Math.round(lv.score)}` };
  };
}

/** The tool for one turn, from what the chat agent already has (its picture tool, check and vision model). */
export function chatMesh3dTool(o: {
  dep: Mesh3dDep;
  ownerId: string;
  chat: Chat;
  chatPictures: () => readonly { n: number; path: string; prompt?: string }[];
  /** R199: found reference pictures: the given number(s), else what the user ticked; tickedOnly: nothing when they ticked none. */
  references?: (numbers?: unknown, tickedOnly?: boolean) => { subject: string; pics: { n: number; data: Buffer; ext: string }[] } | undefined;
  /** R295: the model this turn builds in Blender: never replaced by one from a picture in the same turn. */
  inBlender?: () => { name: string; version: number } | undefined;
  makeImages?: (o: { ownerId: string; chat: Chat; prompts: string[]; reference?: Pic; signal: AbortSignal; onStatus: (t: string) => void; onImage: (img: { path: string; name: string; prompt: string }) => void }) => Promise<unknown>;
  checkPicture?: (path: string, subject: string, signal: AbortSignal) => Promise<{ ok: boolean; why: string } | undefined>;
  lookAt?: (images: Pic[], question: string, signal: AbortSignal) => Promise<string>;
  onStatus?: (t: string) => void;
  onImage?: (img: { path: string; name: string; prompt: string }) => void;
}): Mesh3dAgentTool {
  const make = o.makeImages;
  return mesh3dTool({
    user: { id: o.ownerId },
    chat: o.chat,
    chatPictures: o.chatPictures,
    run: (r) => o.dep.run(o.ownerId, r),
    ...(make && {
      makePicture: async (p) => {
        let made: { path: string } | undefined;
        await make({
          ownerId: o.ownerId,
          chat: o.chat,
          prompts: [p.prompt],
          ...(p.reference && { reference: p.reference }),
          signal: p.signal,
          onStatus: p.onStatus,
          onImage: (img) => {
            made ??= { path: img.path };
            o.onImage?.(img);
          },
        });
        return made;
      },
    }),
    ...(o.checkPicture && { checkPicture: o.checkPicture }),
    ...(o.lookAt && { lookAt: o.lookAt }),
    // R195: every picture model is made print ready in Blender when Blender is in the image.
    ...(printReadyAvailable() && { printReady: (p) => runPrintReady({ model: p.model, heightMm: p.heightMm, signal: p.signal }) }),
    ...(o.onStatus && { onStatus: o.onStatus }),
  });
}
