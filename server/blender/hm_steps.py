# R292: tells what the kit does while it does it, one JSON line per step in steps.jsonl next to the job: which helper, on
# which line, and the parts that came, changed, moved or went, with a light copy of their shape for the chat's live view.
# One wrapper around the helpers (hm_blender.py calls start / tick / end). Nothing in here may ever stop a build: every
# call swallows its own errors, and it leaves steps out when it would take more than a tenth of the time.
import base64
import functools
import json
import os
import sys
import time

import bpy
import numpy as np

SCRIPT = 'model.py'
# These build a whole thing out of smaller helpers: their inner steps are shown too, not one step with all of it.
WHOLE = {'creature', 'mascot', 'hat', 'cape', 'staff', 'claws', 'spikes', 'plates', 'eye', 'hair', 'star', 'ring_of', 'row_of', 'on_figure'}
QUIET = {'on', 'point', 'keep_solid'}  # these only answer
TRIS = 5000  # of one part in one step
SKIN_TRIS = 14000  # of a skin melted from many parts: its colours need finer borders
LAST_TRIS = 50000  # of the finished model
MAX_STEPS = 600
MAX_BYTES = 24 * 1024 * 1024

S = {'f': None, 'known': {}, 'n': 0, 'bytes': 0, 'spent': 0.0, 't0': 0.0, 'stack': [], 'ids': 0}


def quiet(f):
    @functools.wraps(f)
    def run(*a, **k):
        if S['f'] is None:
            return None
        t = time.time()
        try:
            return f(*a, **k)
        except Exception:  # noqa: BLE001 - the live view is extra, the model goes on
            return None
        finally:
            S['spent'] += time.time() - t
    return run


def write(d):
    s = json.dumps(d, separators=(',', ':')) + '\n'
    if S['bytes'] + len(s) > MAX_BYTES and not d.get('last') and not d.get('end'):
        return False
    S['f'].write(s)
    S['f'].flush()
    S['bytes'] += len(s)
    return True


def seen():
    """The meshes that show now."""
    out = []
    for o in bpy.context.scene.objects:
        # A held or worn thing is put aside until the figure stands: it is shown where it was made, and moves later.
        if getattr(o, 'type', '') == 'MESH' and (o.get('hm_held') or not o.hide_render) and not o.hide_get() and len(o.data.vertices):
            out.append(o)
    return out


def coords(o):
    co = np.empty(len(o.data.vertices) * 3, 'f')
    o.data.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3)
    m = np.array([list(r) for r in o.matrix_world], 'f')
    if not np.allclose(m, np.eye(4), atol=1e-6):
        co = co @ m[:3, :3].T + m[:3, 3]
    return co


def colours(o):
    out = []
    for m in o.data.materials:
        c = getattr(m, 'diffuse_color', None) if m else None
        out.append([round(float(x), 3) for x in c[:3]] if c is not None else [0.5, 0.56, 0.64])
    return out or [[0.5, 0.56, 0.64]]


def sample(co):
    return co[::max(1, len(co) // 160)][:200].astype('d')


def moved(a, b):
    """The 3x4 matrix that brings points a to b, when there is one."""
    if a.shape != b.shape or len(a) < 4:
        return None
    size = max(float(np.ptp(b, axis=0).max()), 1e-6)
    d = b - a
    if np.abs(d - d.mean(0)).max() < size * 1e-3:
        return [[1, 0, 0, d.mean(0)[0]], [0, 1, 0, d.mean(0)[1]], [0, 0, 1, d.mean(0)[2]]]
    mid = a.mean(0)
    m, _, rank, _ = np.linalg.lstsq(np.c_[a - mid, np.ones(len(a))], b, rcond=None)
    if rank < 4 or np.abs(np.c_[a - mid, np.ones(len(a))] @ m - b).max() > size * 2e-3:
        return None
    m = m.T
    m[:, 3] -= m[:, :3] @ mid
    return m.tolist()


def light(co, ix, mi, most):
    """At most about `most` triangles: near points become one."""
    lo = co.min(0)
    whole = max(float((co.max(0) - lo).max()), 1e-6)
    grid = 90
    while len(ix) > most and grid > 8:
        key = np.floor((co - lo) / (whole / grid)).astype('i8')
        _, inv = np.unique(key[:, 0] * 1000003 + key[:, 1] * 1009 + key[:, 2], return_inverse=True)
        inv = inv.reshape(-1)
        t = inv[ix]
        ok = (t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])
        if ok.sum() <= most * 1.15 or grid <= 14:
            n = np.maximum(np.bincount(inv), 1)
            co = np.stack([np.bincount(inv, co[:, i]) / n for i in range(3)], 1)
            return co, t[ok], mi[ok]
        grid = int(grid * min(0.9, max(0.5, (most / ok.sum()) ** 0.5)))
    return co, ix, mi


def shape(o, co, most):
    me = o.data
    me.calc_loop_triangles()
    lt = me.loop_triangles
    ix = np.empty(len(lt) * 3, 'i')
    lt.foreach_get('vertices', ix)
    ix = ix.reshape(-1, 3)
    mats = colours(o)
    mi = np.zeros(len(ix), 'i')
    if len(mats) > 1:
        try:
            lt.foreach_get('material_index', mi)
        except Exception:  # noqa: BLE001 - then it has one colour
            mi[:] = 0
    co, ix, mi = light(co, ix, mi, most)
    order = np.argsort(mi, kind='stable')
    ix, mi = ix[order], mi[order]
    lo, hi = co.min(0), co.max(0)
    q = np.round((co - lo) / np.maximum(hi - lo, 1e-9) * 65535).astype('<u2')
    big = len(co) > 65535
    return {
        'lo': [round(float(x), 4) for x in lo],
        'hi': [round(float(x), 4) for x in hi],
        'p': base64.b64encode(q.tobytes()).decode(),
        'i': base64.b64encode(ix.astype('<u4' if big else '<u2').tobytes()).decode(),
        **({'big': 1} if big else {}),
        'c': [[*mats[min(int(k), len(mats) - 1)], int((mi == k).sum())] for k in np.unique(mi)],
    }


def line_now():
    f = sys._getframe(1)
    while f:
        if f.f_code.co_filename == SCRIPT:
            return f.f_lineno
        f = f.f_back
    return 0


@quiet
def tick(op, line=0, using=(), only=None, last=False, most=None):
    """What changed since the step before becomes one step."""
    if not last and (S['n'] >= MAX_STEPS or S['spent'] > 1.5 + (time.time() - S['t0']) * 0.1):
        return
    objs = list(only) if only is not None else seen()
    now, new, change, move = {}, [], [], []
    most = most or (max(1500, LAST_TRIS // max(1, len(objs))) if last else (SKIN_TRIS if op in ("blend", "equip", "mascot") else TRIS) if S["bytes"] < MAX_BYTES / 2 else 1200)
    old = S['known']
    for o in objs:
        key = getattr(o, 'session_uid', None) or id(o)
        co = coords(o)
        pts = sample(co)
        look = (len(co), len(o.data.polygons), str(colours(o)))
        was = old.get(key)
        rec = {'id': was['id'] if was else S['ids'] + 1, 'pts': pts, 'look': look, 'name': o.name}
        S['ids'] = max(S['ids'], rec['id'])
        now[key] = rec
        if was and not last and was['look'] == look and was['pts'].shape == pts.shape:
            if np.abs(was['pts'] - pts).max() <= 1e-4:
                continue
            m = moved(was['pts'], pts)
            if m:
                move.append({'id': rec['id'], 'name': o.name, 'm': [[round(float(x), 6) for x in r] for r in m]})
                continue
        (change if was else new).append({'id': rec['id'], 'name': o.name, **shape(o, co, most)})
    gone = [{'id': r['id'], 'name': r['name']} for k, r in old.items() if k not in now]
    if not (new or change or move or gone or last):
        return
    d = {'n': S['n'] + 1, 'op': op, 'line': line, 't': round(time.time() - S['t0'], 2)}
    for k, v in (('new', new), ('change', change), ('move', move), ('gone', gone), ('using', list(using)[:12])):
        if v:
            d[k] = v
    if last:
        d['last'] = 1
    if write(d):
        S['known'] = now
        S['n'] += 1


def names(xs, deep=0):
    out = []
    for x in xs:
        if isinstance(x, bpy.types.Object):
            out.append(x.name)
        elif isinstance(x, (list, tuple)) and deep < 3:
            out.extend(names(x, deep + 1))
    return out[:12]


def wrap(name, f):
    @functools.wraps(f)
    def run(*a, **k):
        # A helper that another helper calls is part of that step, unless the outer one builds a whole thing.
        show = S['f'] is not None and all(x in WHOLE for x in S['stack'])
        using = ()
        if show:
            try:
                using = names([*a, *k.values()])
            except Exception:  # noqa: BLE001
                using = ()
        S['stack'].append(name)
        try:
            r = f(*a, **k)
        finally:
            S['stack'].pop()
        if show:
            tick(name, line_now(), using)
        return r
    return run


def start(here, kit, helpers):
    """Wrap the helpers, in the kit itself (what they call of each other) and for the script."""
    try:
        S['f'] = open(os.path.join(here, 'steps.jsonl'), 'w', encoding='utf-8')
        S['t0'] = time.time()
        for name, f in list(helpers.items()):
            if name not in QUIET:
                helpers[name] = kit[name] = wrap(name, f)
    except Exception:  # noqa: BLE001
        S['f'] = None


@quiet
def end(error=None, line=None):
    write({'end': 1, 't': round(time.time() - S['t0'], 2), 'spent': round(S['spent'], 2), **({'error': str(error)[:400]} if error else {}), **({'line': line} if line else {})})
    S['f'].close()
    S['f'] = None
